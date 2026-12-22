// @ts-check
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import {
  StewardStore,
  captureCodeAnchors,
  contentSha256,
  redactSecrets,
  resolveWorkspaceScope,
  verifyEntryAnchors,
} from './store.js'
import { MAX_PROPOSAL_CONTENT_CHARS, MAX_PROPOSAL_TITLE_CHARS } from './types.js'
import { recallMemories, formatStableSkeleton, formatRecallResults, formatVerifiedRecall } from './retrieval.js'
import {
  MAX_VERIFY_CANDIDATES,
  applyCurationPlan,
  buildCurationPacket,
  createMemorySubagentRunner,
  runMemoryCurator,
  runMemoryVerifier,
} from './memory-agents.js'
import {
  admitExtractedItems,
  createLlmOneShotRunner,
  extractConversationSlice,
  runMemoryExtractor,
  shouldExtractSlice,
} from './memory-extractor.js'
import {
  stripAuthorBias,
  runBlindReview,
  createDshSubagentRunner,
  inferModelFamily,
} from './blind-review.js'

export const name = 'steward-core'
export const inject = ['agents', 'systemPrompt', 'tools']

const RECALL_SOURCE_KIND = 'steward-core:recall'
const DEFAULT_REVIEWER_PRESET = 'steward-blind-reviewer'
const DEFAULT_MEMORY_AGENT_PRESET = 'steward-memory-agent'
const VERIFY_MODES = new Set(['off', 'on-drift', 'always'])

export function resolveDefaultDbPath() {
  if (process.env.DSH_STEWARD_DB) return process.env.DSH_STEWARD_DB
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'steward', 'memory.db')
}

/** @param {Record<string, unknown>} raw */
function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const clamp = (v, min, max, fb) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(min, Math.min(max, Math.trunc(v))) : fb)
  const str = (v, fb) => (typeof v === 'string' && v.trim() ? v.trim() : fb)
  const rawMemModel = cfg.memoryAgentModel
  const memoryAgentModel = (typeof rawMemModel === 'string' && rawMemModel.trim())
    ? rawMemModel.trim()
    : (rawMemModel && typeof rawMemModel === 'object' && !Array.isArray(rawMemModel) ? rawMemModel : null)
  return {
    dbPath: str(cfg.dbPath, resolveDefaultDbPath()),
    skeletonMaxTokens: clamp(cfg.skeletonMaxTokens, 128, 4000, 800),
    recallTopK: clamp(cfg.recallTopK, 1, 10, 3),
    recallMaxChars: clamp(cfg.recallMaxChars, 500, 8000, 1800),
    enablePreStepRecall: cfg.enablePreStepRecall !== false,
    allowGlobalRead: cfg.allowGlobalRead !== false,
    allowSameFamilyAdvisory: cfg.allowSameFamilyAdvisory === true,
    reviewFinders: clamp(cfg.reviewFinders, 1, 3, 1),
    reviewerPreset: str(cfg.reviewerPreset, DEFAULT_REVIEWER_PRESET),
    memoryAgentPreset: str(cfg.memoryAgentPreset, DEFAULT_MEMORY_AGENT_PRESET),
    memoryAgentModel,
    verifyMode: VERIFY_MODES.has(String(cfg.verifyMode)) ? String(cfg.verifyMode) : 'on-drift',
    verifyTimeoutMs: clamp(cfg.verifyTimeoutMs, 1000, 60_000, 15_000),
    curateAutoApply: cfg.curateAutoApply === true,
    enableAutoExtract: cfg.enableAutoExtract !== false,
    autoExtractAdmission: cfg.autoExtractAdmission === 'tiered-auto' ? 'tiered-auto' : 'candidate-only',
    extractIdleDebounceMs: clamp(cfg.extractIdleDebounceMs, 500, 300_000, 45_000),
    extractCooldownMs: clamp(cfg.extractCooldownMs, 0, 300_000, 30_000),
    extractBatchTurns: clamp(cfg.extractBatchTurns, 1, 20, 6),
    extractBatchChars: clamp(cfg.extractBatchChars, 1000, 30_000, 8000),
    extractTimeoutMs: clamp(cfg.extractTimeoutMs, 1000, 120_000, 45_000),
    extractMaxTokens: cfg.extractMaxTokens !== undefined ? clamp(cfg.extractMaxTokens, 512, 65_536, 4096) : undefined,
    reviewerModels: Array.isArray(cfg.reviewerModels) ? cfg.reviewerModels : [],
    allowedModelsInvalid: cfg.allowedModels !== undefined && !Array.isArray(cfg.allowedModels),
    allowedModels: Array.isArray(cfg.allowedModels) ? cfg.allowedModels : [],
  }
}

/** @param {string | string[] | Set<string> | undefined} presets @returns {Set<string>} */
function toPresetSet(presets) {
  if (!presets) return new Set()
  if (presets instanceof Set) return presets
  if (Array.isArray(presets)) return new Set(presets.map((p) => String(p ?? '').trim()).filter(Boolean))
  const s = String(presets).trim()
  return s ? new Set([s]) : new Set()
}

/**
 * Resolve isolated workspace/session scope and canonical workspace root for an agent.
 * Returns `{ scope: null, workspaceRoot: null }` for internal subagents (reviewer / memory agent) or unidentifiable callers.
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} internalSessions
 * @param {string | string[] | Set<string>} [internalPresets]
 * @returns {{ scope: string | null, workspaceRoot: string | null }}
 */
export function resolveAgentContext(ctx, agent, internalSessions, internalPresets = DEFAULT_REVIEWER_PRESET) {
  const agentId = typeof agent?.id === 'string' ? agent.id.trim() : ''
  if (agentId && internalSessions?.has(agentId)) return { scope: null, workspaceRoot: null }
  const presetSet = toPresetSet(internalPresets)
  if (presetSet.size > 0) {
    const directPreset = agent?.agentPreset ?? agent?.preset
    if (typeof directPreset === 'string' && presetSet.has(directPreset)) return { scope: null, workspaceRoot: null }
    const sessionPreset = agent?.session ? ctx?.get?.('agentPresets')?.presetForSession?.(agent.session) : null
    if (typeof sessionPreset === 'string' && presetSet.has(sessionPreset)) return { scope: null, workspaceRoot: null }
  }
  const wd = ctx?.get?.('workingDirectory')
  const remoteHost = agent?.session ? wd?.host?.(agent.session) : undefined
  if (remoteHost) {
    if (typeof remoteHost.cwd === 'string' && remoteHost.cwd.trim() && typeof remoteHost.id === 'string' && remoteHost.id.trim()) {
      const safeHostId = remoteHost.id.trim().replace(/[^a-zA-Z0-9._-]+/g, '-')
      const cwdHash = contentSha256(remoteHost.cwd.trim().replace(/\\/g, '/').replace(/\/+$/, '')).slice(0, 8)
      return { scope: `remote:${safeHostId}-${cwdHash}`, workspaceRoot: null }
    }
    return { scope: null, workspaceRoot: null }
  }
  const cwdRaw = agent?.session ? wd?.get?.(agent.session) : undefined
  const cwd = typeof cwdRaw === 'string' && cwdRaw.trim() ? cwdRaw.trim() : ''
  if (cwd) {
    const { scope, root } = resolveWorkspaceScope(cwd)
    return { scope, workspaceRoot: root }
  }
  if (agentId) return { scope: `session:${agentId}`, workspaceRoot: null }
  return { scope: null, workspaceRoot: null }
}

/**
 * Resolve isolated workspace/session scope for an agent.
 * Returns `null` for internal subagents or unidentifiable callers (never falls back to `'global'`).
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} internalSessions
 * @param {string | string[] | Set<string>} [internalPresets]
 * @returns {string | null}
 */
export function resolveAgentScope(ctx, agent, internalSessions, internalPresets = DEFAULT_REVIEWER_PRESET) {
  return resolveAgentContext(ctx, agent, internalSessions, internalPresets).scope
}

/** @param {any} entry @param {string | null} callerScope */
function canAutoStale(entry, callerScope) {
  return Boolean(
    entry
    && callerScope
    && callerScope !== 'global'
    && entry.scope === callerScope
    && entry.status === 'active'
    && !entry.locked,
  )
}

/** @param {ReturnType<typeof normalizeConfig>} config @param {unknown} [parentModel] */
function resolveMemoryAgentModel(config, parentModel) {
  if (config.allowedModelsInvalid) {
    return { ok: false, modelHint: null, reason: 'allowedModels must be an array' }
  }
  const parsedAllow = config.allowedModels.map((m) => modelParts(m)).filter((p) => p.key)
  if (config.allowedModels.length > 0 && parsedAllow.length === 0) {
    return { ok: false, modelHint: null, reason: 'allowedModels contains no valid model identifiers' }
  }
  const isAllowed = (spec) => {
    const p = modelParts(spec)
    if (!p.key) return false
    return parsedAllow.some((a) => (a.provider ? a.key === p.key : (!p.provider && a.model.toLowerCase() === p.model.toLowerCase())))
  }
  if (!config.memoryAgentModel) {
    if (parsedAllow.length > 0 && !isAllowed(parentModel)) {
      return { ok: false, modelHint: null, reason: 'parent model is not in allowedModels and memoryAgentModel is unset' }
    }
    return { ok: true, modelHint: null }
  }
  if (parsedAllow.length > 0 && !isAllowed(config.memoryAgentModel)) {
    return { ok: false, modelHint: null, reason: 'memoryAgentModel is not in allowedModels' }
  }
  return { ok: true, modelHint: config.memoryAgentModel }
}

/** @param {ReturnType<typeof normalizeConfig>} config @param {any} parentModel */
function resolveExtractLlmRoute(config, parentModel) {
  const check = resolveMemoryAgentModel(config, parentModel)
  if (!check.ok) return { ok: false, provider: '', model: '', reason: check.reason }
  const target = check.modelHint ? modelParts(check.modelHint) : modelParts(parentModel)
  const provider = target.provider || (typeof parentModel?.provider === 'string' ? parentModel.provider.trim() : '')
  const model = target.model
  if (!provider || !model) {
    return { ok: false, provider: '', model: '', reason: 'missing provider or model route for one-shot extraction' }
  }
  // Re-validate final resolved provider/model against allowedModels when inheriting provider
  const resolvedCheck = resolveMemoryAgentModel({ ...config, memoryAgentModel: `${provider}/${model}` }, parentModel)
  if (!resolvedCheck.ok) return { ok: false, provider: '', model: '', reason: resolvedCheck.reason }
  return { ok: true, provider, model, reason: '' }
}

/**
 * Two-tier scope access: workspace read/write is strictly isolated to `callerScope`,
 * while curated `global` skills/digests are read-only visible when `allowGlobalRead` is enabled.
 * @param {string | null} callerScope
 * @param {{ allowGlobalRead: boolean }} config
 */
function allowedScopesFor(callerScope, config) {
  if (!callerScope) return []
  return [callerScope, ...(config.allowGlobalRead && callerScope !== 'global' ? ['global'] : [])]
}

/** @param {unknown} content */
function extractText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
}

/**
 * Extract the newest genuine human user message text strictly requiring `source.kind === 'user'`.
 * Ignores `runtime-context`, `agent-instructions`, `repeat-tool-reminder`, and recall messages.
 * @param {any[]} messages
 */
function latestHumanUserQuery(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    if (m.source?.kind !== 'user') continue
    if (m.role && m.role !== 'user') continue
    const text = extractText(m.content)
    if (text) return text
  }
  return ''
}

/** @param {unknown} spec */
function modelParts(spec) {
  if (!spec) return { provider: '', model: '', key: '' }
  if (typeof spec === 'string') {
    const t = spec.trim()
    const slash = t.indexOf('/')
    if (slash > 0 && slash < t.length - 1) {
      return { provider: t.slice(0, slash), model: t.slice(slash + 1), key: t.toLowerCase() }
    }
    return { provider: '', model: t, key: t.toLowerCase() }
  }
  if (typeof spec === 'object') {
    const rec = /** @type {Record<string, unknown>} */ (spec)
    const provider = typeof rec.provider === 'string' ? rec.provider.trim() : ''
    const model = typeof rec.model === 'string' ? rec.model.trim() : ''
    const key = provider && model ? `${provider}/${model}`.toLowerCase() : (model || provider).toLowerCase()
    return { provider, model, key }
  }
  return { provider: '', model: '', key: '' }
}

/** @param {any} agentPresets @param {string} presetId */
async function isPresetRegistered(agentPresets, presetId) {
  if (!agentPresets) return false
  if (typeof agentPresets.has === 'function') return Boolean(await agentPresets.has(presetId))
  if (typeof agentPresets.get === 'function') {
    const entry = await agentPresets.get(presetId)
    return Boolean(entry && (typeof entry !== 'object' || !entry.broken))
  }
  if (typeof agentPresets.list === 'function') {
    const list = await agentPresets.list()
    if (!Array.isArray(list)) return false
    return list.some((p) => (typeof p === 'string' ? p === presetId : Boolean(p && p.id === presetId && !p.broken)))
  }
  return false
}

const renderJson = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }]

/**
 * Strip non-plain-JSON Float32Array embeddings so tool outputs pass DSH lossless JSON validation.
 * @param {any} entry
 */
function toJsonEntry(entry) {
  if (!entry || typeof entry !== 'object') return null
  return { ...entry, embedding: null }
}

/** @param {any} ctx @param {string} label @param {(() => unknown) | undefined} fn */
function safeDispose(ctx, label, fn) {
  if (typeof fn !== 'function') return
  try {
    const out = fn()
    if (out && typeof /** @type {any} */ (out).then === 'function') {
      return /** @type {Promise<unknown>} */ (out).catch((err) => ctx.logger?.warn?.(`[steward-core] cleanup ${label} failed:`, err))
    }
  } catch (err) {
    ctx.logger?.warn?.(`[steward-core] cleanup ${label} failed:`, err)
  }
}

/**
 * Cordis Host Bundle entry for DSH 0.3.0-rc.4 (single generator effect for strict LIFO teardown).
 * @param {any} ctx
 * @param {Record<string, unknown>} [rawConfig]
 */
export function apply(ctx, rawConfig = {}) {
  const config = normalizeConfig(rawConfig)

  ctx.effect(function* () {
    const store = new StewardStore(config.dbPath)
    yield () => safeDispose(ctx, 'store.close', () => store.close())

    /** @type {Set<string>} */
    const internalSubagentSessions = new Set()
    const internalPresets = new Set([config.reviewerPreset, config.memoryAgentPreset].filter(Boolean))

    const disposeSection = ctx.systemPrompt.section({
      name: 'steward-core:skeleton',
      order: 40,
      interpolate: false,
      text: (context) => {
        try {
          const scope = resolveAgentScope(ctx, context?.agent, internalSubagentSessions, internalPresets)
          if (!scope) return ''
          return formatStableSkeleton(store, allowedScopesFor(scope, config), config.skeletonMaxTokens)
        } catch (err) {
          ctx.logger?.warn?.('[steward-core] skeleton format failed:', err)
          return ''
        }
      },
    })
    yield () => safeDispose(ctx, 'systemPrompt.section', disposeSection)

    // Stateless single-turn recall with optional JIT read-only memory-verifier subagent.
    const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (!config.enablePreStepRecall || decision?.kind !== 'enter' || payload?.signal?.aborted) {
        return decision
      }
      const dMsgs = Array.isArray(decision.messages) ? decision.messages : []
      if (!dMsgs.length || dMsgs.some((m) => m?.source?.kind === RECALL_SOURCE_KIND)) return decision
      const query = latestHumanUserQuery(dMsgs)
      if (!query) return decision
      const pMsgs = Array.isArray(payload?.messages) ? payload.messages : []
      try {
        const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, payload?.agent, internalSubagentSessions, internalPresets)
        if (!callerScope) return decision

        const recalledRaw = recallMemories(store, query, {
          scope: callerScope,
          scopes: allowedScopesFor(callerScope, config),
          topK: config.recallTopK,
          recordHits: false,
          workspaceRoot,
          persistStaleOnDrift: false,
        })
        if (!recalledRaw.results.length) return decision

        const subagents = ctx.get?.('subagents')
        const agentPresets = ctx.get?.('agentPresets')
        const parentModel = payload?.agent?.model?.current?.()
        const modelCheck = resolveMemoryAgentModel(config, parentModel)
        const needsVerifyAll = config.verifyMode === 'off'
          ? []
          : recalledRaw.results.filter((r) => (config.verifyMode === 'always'
            ? (r.entry.scope === callerScope && callerScope !== 'global')
            : r.anchorStatus === 'drifted'))
        const needsVerify = needsVerifyAll.slice(0, MAX_VERIFY_CANDIDATES)
        const canRunVerifier = Boolean(
          needsVerify.length > 0
          && subagents
          && typeof subagents.startActivation === 'function'
          && payload?.agent
          && config.memoryAgentPreset
          && modelCheck.ok
          && (await isPresetRegistered(agentPresets, config.memoryAgentPreset)),
        )

        let recallText = ''
        let hitIds = []
        if (!canRunVerifier) {
          if (needsVerify.length > 0 && !modelCheck.ok) {
            ctx.logger?.warn?.(`[steward-core] memory verifier skipped: ${modelCheck.reason}`)
          }
          // Single-pass deterministic fallback: preserves Turn-1 STALE:code-changed warning even when pre-existing stale entries exist
          if (config.verifyMode !== 'off') {
            for (const r of recalledRaw.results) {
              if (r.anchorStatus === 'drifted' && canAutoStale(r.entry, callerScope)) {
                store.setStatus(r.entry.id, 'stale')
              }
            }
          }
          const formatted = formatRecallResults(recalledRaw.results, { maxChars: config.recallMaxChars })
          recallText = formatted.text
          hitIds = formatted.items.filter((r) => r.anchorStatus !== 'drifted').map((r) => r.entry.id)
        } else {
          const verifyIds = new Set(needsVerify.map((r) => r.entry.id))
          const runner = createMemorySubagentRunner(subagents, payload.agent, {
            provider: 'spawn',
            agentPreset: config.memoryAgentPreset,
            signal: payload.signal,
            modelHint: modelCheck.modelHint,
            timeoutMs: config.verifyTimeoutMs,
            onActivationStart: (childId) => internalSubagentSessions.add(childId),
            onActivationEnd: (childId) => internalSubagentSessions.delete(childId),
          })
          const vRes = await runMemoryVerifier(query, needsVerify, runner, { workspaceRoot })
          if (disposed || payload?.signal?.aborted) return decision
          for (const s of vRes.staled) {
            if (canAutoStale(s.result.entry, callerScope)) store.setStatus(s.result.entry.id, 'stale')
          }
          /** @type {import('./types.js').MemoryEntry[]} */ const suspectPointers = []
          for (const o of vRes.omitted) {
            if (o.anchorStatus === 'drifted') {
              if (canAutoStale(o.entry, callerScope)) store.setStatus(o.entry.id, 'stale')
              suspectPointers.push(o.entry)
            }
          }
          const keptById = new Map(vRes.kept.map((k) => [k.result.entry.id, k]))
          /** @type {Array<{ entry: import('./types.js').MemoryEntry, brief?: string, verified?: boolean }>} */
          const finalItems = []
          for (const r of recalledRaw.results) {
            if (!verifyIds.has(r.entry.id)) {
              if (r.anchorStatus === 'drifted') {
                if (canAutoStale(r.entry, callerScope)) store.setStatus(r.entry.id, 'stale')
                suspectPointers.push(r.entry)
              } else {
                finalItems.push({ entry: r.entry, verified: false })
              }
            } else {
              const k = keptById.get(r.entry.id)
              if (k) finalItems.push({ entry: r.entry, brief: k.brief, verified: true })
            }
          }
          const formatted = formatVerifiedRecall(finalItems, {
            maxChars: config.recallMaxChars,
            suspectPointers,
          })
          recallText = formatted.text
          hitIds = formatted.items.map((e) => e.id)
        }

        if (disposed || !recallText || payload?.signal?.aborted) return decision
        if (hitIds.length) store.recordHit(hitIds)
        const recallMsg = {
          id: randomUUID(),
          role: 'user',
          source: { kind: RECALL_SOURCE_KIND, form: 'recall' },
          content: [{ type: 'text', text: recallText }],
        }
        const lastClaimedIdx = dMsgs.findLastIndex((m) => pMsgs.includes(m))
        const messages = lastClaimedIdx >= 0
          ? dMsgs.toSpliced(lastClaimedIdx + 1, 0, recallMsg)
          : [...dMsgs, recallMsg]
        return { ...decision, messages }
      } catch (err) {
        ctx.logger?.warn?.('[steward-core] pre-step recall skipped:', err)
        return decision
      }
    })
    yield () => safeDispose(ctx, 'agent/pre-step', disposePreStep)

    // Out-of-band Write-Behind background memory extractor (zero foreground prompt burden).
    let disposed = false
    const normSessionId = (session) => (typeof session?.id === 'string' ? session.id.trim() : '')
    /** @typedef {{ scope: string, workspaceRoot: string | null, snapshot: readonly any[], trigger: string }} PinnedExtractJob */
    /** @type {Map<string, { timer: ReturnType<typeof setTimeout> | null, isReflushTimer: boolean, scheduledJob: PinnedExtractJob | null, running: boolean, pendingQueue: PinnedExtractJob[], abortController: AbortController | null, lastFailureAt: number }>} */
    const extractStates = new Map()
    const getExtractState = (sessionId) => {
      let s = extractStates.get(sessionId)
      if (!s) {
        s = { timer: null, isReflushTimer: false, scheduledJob: null, running: false, pendingQueue: [], abortController: null, lastFailureAt: 0 }
        extractStates.set(sessionId, s)
      }
      return s
    }
    const enqueuePendingJob = (state, job) => {
      if (!job) return
      const last = state.pendingQueue[state.pendingQueue.length - 1]
      if (last && last.scope === job.scope) {
        if (job.snapshot.length >= last.snapshot.length) {
          state.pendingQueue[state.pendingQueue.length - 1] = job
        }
        return
      }
      if (state.pendingQueue.length >= 2) state.pendingQueue.shift()
      state.pendingQueue.push(job)
    }
    const clearSessionExtractState = (sessionId, remove = false) => {
      const s = extractStates.get(sessionId)
      if (!s) return
      if (s.timer && (remove || !s.isReflushTimer)) {
        clearTimeout(s.timer)
        s.timer = null
        s.isReflushTimer = false
        s.scheduledJob = null
      }
      if (remove) {
        s.pendingQueue.length = 0
        s.scheduledJob = null
        if (s.abortController) {
          try { s.abortController.abort(new Error('session disposed')) } catch { /* noop */ }
        }
        extractStates.delete(sessionId)
      }
    }
    const scheduleDetached = (fn, ms) => {
      const agentsSvc = ctx.get?.('agents') ?? ctx.agents
      const timer = agentsSvc && typeof agentsSvc.withoutInitiator === 'function'
        ? agentsSvc.withoutInitiator(() => setTimeout(fn, ms))
        : setTimeout(fn, ms)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return timer
    }
    const runDetached = (fn) => {
      const agentsSvc = ctx.get?.('agents') ?? ctx.agents
      if (agentsSvc && typeof agentsSvc.withoutInitiator === 'function') {
        agentsSvc.withoutInitiator(fn)
      } else {
        fn()
      }
    }
    const getAfterSeq = (session, watermark) => {
      if (watermark) return watermark.lastSeq
      const inherited = Number(session?.inheritedEventCount ?? 0)
      return Number.isSafeInteger(inherited) && inherited > 0 ? inherited - 1 : -1
    }
    const getPriorTaint = (session, watermark) => {
      if (watermark?.tainted) return true
      if (!watermark && session?.header?.parentSession) {
        try {
          const parentWm = store.getExtractWatermark(String(session.header.parentSession))
          if (parentWm?.tainted) return true
        } catch { /* ignore */ }
      }
      return false
    }
    const isEligibleExtractAgent = (agent) => {
      if (disposed || !config.enableAutoExtract || !agent?.session) return null
      if (typeof agent.session.snapshotEvents !== 'function') return null
      if (agent.session?.header?.origin === 'subagent') return null
      const sessionId = normSessionId(agent.session)
      if (!sessionId) return null
      const agentsSvc = ctx.get?.('agents') ?? ctx.agents
      if (agentsSvc && typeof agentsSvc.get === 'function' && agentsSvc.get(agent.id) !== agent) return null
      const { scope, workspaceRoot } = resolveAgentContext(ctx, agent, internalSubagentSessions, internalPresets)
      if (!scope || scope === 'global') return null
      return { sessionId, scope, workspaceRoot }
    }
    /** @param {any} agent @param {any} session @param {string} trigger @returns {PinnedExtractJob | null} */
    const capturePinnedJob = (agent, session, trigger) => {
      const eligible = isEligibleExtractAgent(agent)
      if (!eligible) return null
      try {
        const snapshot = session.snapshotEvents()
        return { scope: eligible.scope, workspaceRoot: eligible.workspaceRoot, snapshot, trigger }
      } catch (err) {
        ctx.logger?.warn?.('[steward-core] auto-extract snapshot failed:', err)
        return null
      }
    }
    /** @param {any} agent @param {PinnedExtractJob | null} pinnedJob @param {string} trigger */
    const runBackgroundExtract = async (agent, pinnedJob, trigger) => {
      if (disposed || !config.enableAutoExtract || !agent?.session) return
      if (agent.session?.header?.origin === 'subagent') return
      const sessionId = normSessionId(agent.session)
      if (!sessionId) return
      const agentsSvc = ctx.get?.('agents') ?? ctx.agents
      if (agentsSvc && typeof agentsSvc.get === 'function' && agentsSvc.get(agent.id) !== agent) return

      const job = pinnedJob ?? capturePinnedJob(agent, agent.session, trigger)
      if (!job || !job.scope || job.scope === 'global') return
      const { scope, workspaceRoot, snapshot } = job
      const state = getExtractState(sessionId)

      if (state.running) {
        enqueuePendingJob(state, job)
        return
      }
      if (state.lastFailureAt > 0 && config.extractCooldownMs > 0) {
        const elapsed = Date.now() - state.lastFailureAt
        if (elapsed < config.extractCooldownMs) {
          // Reschedule pending job after cooldown for ALL triggers (never silently drop)
          enqueuePendingJob(state, job)
          if (!state.timer) {
            state.isReflushTimer = true
            state.scheduledJob = job
            state.timer = scheduleDetached(() => {
              state.timer = null
              state.isReflushTimer = false
              state.scheduledJob = null
              const next = state.pendingQueue.shift() ?? job
              if (!disposed) void runBackgroundExtract(agent, next, 'cooldown-retry')
            }, config.extractCooldownMs - elapsed)
          }
          return
        }
      }

      let watermark
      try {
        watermark = store.getExtractWatermark(sessionId)
      } catch {
        return
      }
      const afterSeq = getAfterSeq(agent.session, watermark)
      const priorTaint = getPriorTaint(agent.session, watermark)
      const slice = extractConversationSlice(snapshot, afterSeq, { priorTaint })
      if (slice.toSeq <= slice.fromSeq) return

      const gate = shouldExtractSlice(slice)
      if (!gate.extract) {
        // Advance watermark on low-signal complete turns (never on incomplete_turn or mid-turn compaction prelude)
        const skipAdvance = gate.reason === 'incomplete_turn' || job.trigger === 'compaction'
        if (!disposed && !skipAdvance) {
          try { store.setExtractWatermark(sessionId, slice.toSeq, Date.now(), { tainted: slice.hasExternalTaint }) } catch { /* store closing */ }
          if (slice.hasMore) enqueuePendingJob(state, { ...job, trigger: 'chunk-continue' })
        }
        if (!disposed && state.pendingQueue.length > 0 && !state.timer) {
          const next = state.pendingQueue.shift()
          if (next) {
            state.isReflushTimer = true
            state.scheduledJob = next
            state.timer = scheduleDetached(() => {
              state.timer = null
              state.isReflushTimer = false
              state.scheduledJob = null
              if (!disposed) void runBackgroundExtract(agent, next, next.trigger)
            }, 0)
          }
        }
        return
      }

      // Acquire in-flight guard synchronously BEFORE any await to eliminate TOCTOU duplicate requests
      state.running = true
      const ac = new AbortController()
      state.abortController = ac
      try {
        const llm = typeof ctx.get === 'function' ? ctx.get('llm') : ctx.llm
        const routeCheck = resolveExtractLlmRoute(config, agent?.model?.current?.())
        if (!llm || typeof llm.stream !== 'function' || !routeCheck.ok) {
          if (!routeCheck.ok) {
            ctx.logger?.warn?.(`[steward-core] auto-extract skipped (${trigger}): ${routeCheck.reason}`)
          }
          return
        }
        if (disposed || ac.signal.aborted) return

        const existingEntries = store.listEntries({ scope, limit: 20 })
        const runner = createLlmOneShotRunner(llm, {
          provider: routeCheck.provider,
          model: routeCheck.model,
          sessionId,
          signal: ac.signal,
          timeoutMs: config.extractTimeoutMs,
          maxTokens: config.extractMaxTokens,
        })
        const res = await runMemoryExtractor(slice, existingEntries, runner)
        if (disposed || ac.signal.aborted) return
        if (res.status === 'ok') {
          admitExtractedItems(store, res.items, {
            scope,
            workspaceRoot,
            sessionId,
            fromSeq: slice.fromSeq,
            toSeq: slice.toSeq,
            hasExternalTaint: slice.hasExternalTaint,
            admissionMode: config.autoExtractAdmission,
            userTexts: slice.userTexts,
          })
          store.setExtractWatermark(sessionId, slice.toSeq, Date.now(), { tainted: slice.hasExternalTaint })
          state.lastFailureAt = 0
          if (slice.hasMore) {
            // Prioritize same-scope chunk continuation ahead of any queued different-scope job
            const cont = { ...job, trigger: 'chunk-continue' }
            if (state.pendingQueue.length > 0 && state.pendingQueue[0].scope !== job.scope) {
              state.pendingQueue.unshift(cont)
            } else {
              enqueuePendingJob(state, cont)
            }
          }
        } else {
          state.lastFailureAt = Date.now()
          ctx.logger?.warn?.(`[steward-core] auto-extract (${trigger}) failed: ${res.error || res.status}`)
        }
      } catch (err) {
        if (!disposed && !ac.signal.aborted) {
          state.lastFailureAt = Date.now()
          ctx.logger?.warn?.(`[steward-core] auto-extract (${trigger}) error:`, err)
        }
      } finally {
        state.running = false
        if (state.abortController === ac) state.abortController = null
        if (!disposed && state.pendingQueue.length > 0 && !state.timer) {
          const next = state.pendingQueue.shift()
          if (next) {
            state.isReflushTimer = true
            state.scheduledJob = next
            const cooldownLeft = state.lastFailureAt > 0 && config.extractCooldownMs > 0
              ? Math.max(0, config.extractCooldownMs - (Date.now() - state.lastFailureAt))
              : 0
            state.timer = scheduleDetached(() => {
              state.timer = null
              state.isReflushTimer = false
              state.scheduledJob = null
              if (!disposed) void runBackgroundExtract(agent, next, next.trigger)
            }, cooldownLeft)
          }
        }
      }
    }

    const scheduleIdleOrBatch = (agent, trigger) => {
      const pinned = capturePinnedJob(agent, agent?.session, trigger)
      if (!pinned) return
      const sessionId = normSessionId(agent.session)
      if (!sessionId) return
      const state = getExtractState(sessionId)

      // If cwd/scope switched while a previous scope's job was waiting, flush old job first and serialize new job behind it!
      if (state.scheduledJob && state.scheduledJob.scope !== pinned.scope) {
        const oldJob = state.scheduledJob
        if (state.timer) { clearTimeout(state.timer); state.timer = null }
        state.isReflushTimer = false
        state.scheduledJob = null
        enqueuePendingJob(state, pinned)
        runDetached(() => { void runBackgroundExtract(agent, oldJob, 'scope-switch-flush') })
        return
      } else if (state.timer && !state.isReflushTimer) {
        clearTimeout(state.timer)
        state.timer = null
        state.scheduledJob = null
      }
      if (state.isReflushTimer) {
        enqueuePendingJob(state, pinned)
        return
      }
      let delayMs = config.extractIdleDebounceMs
      try {
        const wm = store.getExtractWatermark(sessionId)
        const slice = extractConversationSlice(pinned.snapshot, getAfterSeq(agent.session, wm), { priorTaint: getPriorTaint(agent.session, wm) })
        if (slice.toSeq <= slice.fromSeq) return
        if (slice.userTurnCount >= config.extractBatchTurns || slice.totalChars >= config.extractBatchChars) {
          delayMs = 0
        }
      } catch {
        return
      }
      state.isReflushTimer = false
      state.scheduledJob = pinned
      state.timer = scheduleDetached(() => {
        const jobToRun = state.scheduledJob ?? pinned
        state.timer = null
        state.scheduledJob = null
        if (!disposed) void runBackgroundExtract(agent, jobToRun, trigger)
      }, delayMs)
    }

    const disposeStatus = ctx.on('agent/status', (payload) => {
      const agent = payload?.agent
      const status = payload?.status
      const sid = normSessionId(agent?.session)
      if (!sid) return
      if (status === 'running') {
        const state = extractStates.get(sid)
        if (state?.scheduledJob && !state.isReflushTimer) {
          const cur = resolveAgentContext(ctx, agent, internalSubagentSessions, internalPresets)
          if (cur.scope && cur.scope !== 'global' && cur.scope !== state.scheduledJob.scope) {
            const oldJob = state.scheduledJob
            if (state.timer) { clearTimeout(state.timer); state.timer = null }
            state.scheduledJob = null
            runDetached(() => { void runBackgroundExtract(agent, oldJob, 'scope-switch-flush') })
            return
          }
        }
        clearSessionExtractState(sid, false)
        return
      }
      if (status === 'idle') {
        scheduleIdleOrBatch(agent, 'idle')
      }
    })
    const disposeSessionEvent = ctx.on('session/event', (session, event) => {
      const sid = normSessionId(session)
      if (disposed || !config.enableAutoExtract || !sid || !event) return
      const agentsSvc = ctx.get?.('agents') ?? ctx.agents
      const agent = agentsSvc?.get?.(sid)
      if (!agent || !isEligibleExtractAgent(agent)) return
      if (event.type === 'compaction/start') {
        const pinned = capturePinnedJob(agent, session, 'compaction')
        if (!pinned) return
        clearSessionExtractState(sid, false)
        runDetached(() => { void runBackgroundExtract(agent, pinned, 'compaction') })
        return
      }
      if (event.type === 'turn/end') {
        const reasonKind = event.data?.reason?.kind
        if (reasonKind !== 'completed' && reasonKind !== 'max-tokens') return
        const pinned = capturePinnedJob(agent, session, 'batch')
        if (!pinned) return
        try {
          const wm = store.getExtractWatermark(sid)
          const slice = extractConversationSlice(pinned.snapshot, getAfterSeq(session, wm), { priorTaint: getPriorTaint(session, wm) })
          if (slice.userTurnCount >= config.extractBatchTurns || slice.totalChars >= config.extractBatchChars) {
            clearSessionExtractState(sid, false)
            runDetached(() => { void runBackgroundExtract(agent, pinned, 'batch') })
          }
        } catch { /* ignore */ }
      }
    })
    const disposeAgentDisposed = ctx.on('agent/disposed', (payload) => {
      const sid = normSessionId(payload?.agent?.session)
      if (sid) clearSessionExtractState(sid, true)
    })
    yield () => {
      disposed = true
      safeDispose(ctx, 'agent/status', disposeStatus)
      safeDispose(ctx, 'session/event', disposeSessionEvent)
      safeDispose(ctx, 'agent/disposed', disposeAgentDisposed)
      for (const sid of Array.from(extractStates.keys())) {
        clearSessionExtractState(sid, true)
      }
    }

    const tools = [
      {
        name: 'steward_search',
        host: 'independent',
        deferLoading: true,
        description: 'Search local steward memory and skills via hybrid FTS5, bigram, and tag-graph recall.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['query'],
          properties: {
            query: { type: 'string' },
            scope: { type: 'string' },
            topK: { type: 'integer' },
            includeStale: { type: 'boolean' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (typeof args?.query !== 'string' || !args.query.trim()) {
            return { results: [], degradedLevel: 'none', tagEnergies: 0, denied: true, reason: 'query must be a non-empty string' }
          }
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, internalSubagentSessions, internalPresets)
          if (!callerScope) {
            return { results: [], degradedLevel: 'none', tagEnergies: 0, denied: true, reason: 'unable to resolve caller scope' }
          }
          const allowed = allowedScopesFor(callerScope, config)
          const requestedScope = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requestedScope && !allowed.includes(requestedScope)) {
            return { results: [], degradedLevel: 'none', tagEnergies: 0, denied: true, reason: 'cross-scope access denied' }
          }
          const topK = Number.isFinite(Number(args?.topK)) ? Math.max(1, Math.min(20, Math.trunc(Number(args.topK)))) : 5
          const out = recallMemories(store, String(args.query), {
            scope: requestedScope || callerScope,
            scopes: requestedScope ? [requestedScope] : allowed,
            topK,
            includeStale: Boolean(args.includeStale),
            recordHits: true,
            workspaceRoot,
            persistStaleOnDrift: true,
          })
          return { ...out, results: out.results.map((r) => ({ ...r, entry: toJsonEntry(r.entry) })) }
        },
      },
      {
        name: 'steward_load',
        host: 'independent',
        deferLoading: true,
        description: 'Load one full steward memory or skill entry by id.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string' } },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (typeof args?.id !== 'string' || !args.id.trim()) {
            return { found: false, entry: null, denied: true, reason: 'id must be a non-empty string' }
          }
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, internalSubagentSessions, internalPresets)
          if (!callerScope) {
            return { found: false, entry: null, denied: true, reason: 'unable to resolve caller scope' }
          }
          const entry = store.getEntry(String(args.id))
          if (!entry) return { found: false, entry: null }
          const allowed = allowedScopesFor(callerScope, config)
          if (!allowed.includes(entry.scope)) {
            return { found: false, entry: null, denied: true, reason: 'cross-scope access denied' }
          }
          const anchorVerification = verifyEntryAnchors(entry, workspaceRoot)
          return { found: true, entry: toJsonEntry(entry), anchorVerification }
        },
      },
      {
        name: 'steward_propose',
        host: 'independent',
        deferLoading: true,
        description: 'Explicit user-requested entry point to propose a workspace-scoped memory candidate ("remember this"). Do NOT call unsolicited during normal tasks — background extraction handles routine learning out-of-band. Attach repo-relative citedFiles for claims/pitfalls tied to current codebase behavior; omit citedFiles for user preferences, personal context, or future plans/goals. Rejects direct active/global writes and raw secrets.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['kind', 'title', 'content'],
          properties: {
            kind: { type: 'string', enum: ['fact', 'rule', 'skill', 'pitfall', 'preference', 'event'] },
            title: { type: 'string' },
            content: { type: 'string' },
            scope: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            citedFiles: { type: 'array', items: { type: 'string' } },
            sourceRef: { type: 'string' },
            status: { type: 'string' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (args?.status !== undefined && args.status !== 'candidate') {
            throw new Error(`steward_propose only accepts status 'candidate' (received '${String(args.status)}')`)
          }
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, internalSubagentSessions, internalPresets)
          if (!callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'unable to resolve caller scope' }
          }
          const requestedScope = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requestedScope && requestedScope !== callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'cross-scope write denied' }
          }
          if (typeof args?.title !== 'string' || typeof args?.content !== 'string') {
            return { entry: null, deduplicated: false, denied: true, reason: 'title and content must be strings' }
          }
          const title = args.title.trim()
          const content = args.content.trim()
          if (!title || title.length > MAX_PROPOSAL_TITLE_CHARS) {
            return { entry: null, deduplicated: false, denied: true, reason: `title must be 1..${MAX_PROPOSAL_TITLE_CHARS} characters` }
          }
          if (!content || content.length > MAX_PROPOSAL_CONTENT_CHARS) {
            return { entry: null, deduplicated: false, denied: true, reason: `content must be 1..${MAX_PROPOSAL_CONTENT_CHARS} characters` }
          }
          const sourceRef = typeof args.sourceRef === 'string' ? args.sourceRef : 'agent:steward_propose'
          const rawTags = Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : []
          if (
            redactSecrets(title) !== title
            || redactSecrets(content) !== content
            || redactSecrets(sourceRef) !== sourceRef
            || rawTags.some((t) => redactSecrets(t) !== t)
          ) {
            return { entry: null, deduplicated: false, denied: true, reason: 'secret material detected in proposal; redact before proposing' }
          }

          let codeAnchors
          let gitRev = null
          const rawCited = Array.isArray(args?.citedFiles) ? args.citedFiles : []
          if (rawCited.length > 0) {
            if (!workspaceRoot) {
              return { entry: null, deduplicated: false, denied: true, reason: 'citedFiles requires a workspace directory' }
            }
            const captured = captureCodeAnchors(workspaceRoot, rawCited)
            if (captured.rejected.length > 0) {
              return { entry: null, deduplicated: false, denied: true, reason: 'invalid citedFiles', rejected: captured.rejected }
            }
            codeAnchors = captured.anchors
            gitRev = captured.gitRev
          }

          const sha256 = contentSha256(`${title}\n${content}`)
          const existing = store.getEntryBySha(callerScope, sha256)
          if (existing && existing.status !== 'candidate') {
            return { entry: toJsonEntry(existing), deduplicated: true, skippedMutation: true, rejectedDowngrade: true }
          }
          const res = store.upsertEntry(/** @type {any} */ ({
            kind: args.kind,
            status: 'candidate',
            trustLevel: 'auto',
            preserveExistingStatus: true,
            scope: callerScope,
            title,
            content,
            tags: Array.isArray(args.tags) ? args.tags : [],
            sourceRef: typeof args.sourceRef === 'string' ? args.sourceRef : 'agent:steward_propose',
            locked: false,
            ...(codeAnchors !== undefined ? { codeAnchors, gitRev } : {}),
          }))
          const warnings = []
          if (callerScope.startsWith('ws:') && ['fact', 'rule', 'pitfall'].includes(args.kind) && !rawCited.length) {
            warnings.push('proposed without citedFiles; if this describes current codebase behavior or pitfalls, attach repo-relative citedFiles for drift detection (omit citedFiles for user preferences, personal context, or future plans)')
          }
          return { ...res, entry: toJsonEntry(res.entry), ...(warnings.length ? { warnings } : {}) }
        },
      },
      {
        name: 'steward_blind_review',
        host: 'independent',
        deferLoading: true,
        description: 'Run isolated bias-stripped advisory blind review via read-only spawn subagents, or return sanitized packet.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['goal', 'artifactsOrDiff'],
          properties: {
            goal: { type: 'string' },
            artifactsOrDiff: { type: 'string' },
            rubric: { type: 'array', items: { type: 'string' } },
            deterministicChecks: { type: 'array', items: { type: 'string' } },
            finders: { type: 'integer' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (exec?.agent) {
            const { scope: callerScope } = resolveAgentContext(ctx, exec.agent, internalSubagentSessions, internalPresets)
            if (!callerScope) {
              return { verdict: 'ERROR', error: 'internal subagent or unidentifiable caller denied' }
            }
          }
          const packet = stripAuthorBias(args)
          const subagents = ctx.get?.('subagents')
          if (!subagents || typeof subagents.startActivation !== 'function' || !exec?.agent) {
            return {
              mode: 'packet_only',
              verdict: 'UNREVIEWED',
              packet,
              message: 'subagents service unavailable; sanitized review packet returned for external cross-family review.',
            }
          }
          if (!config.reviewerPreset) {
            return { verdict: 'ERROR', error: 'read-only reviewerPreset not configured' }
          }
          const agentPresets = ctx.get?.('agentPresets')
          if (!(await isPresetRegistered(agentPresets, config.reviewerPreset))) {
            return {
              verdict: 'ERROR',
              error: 'read-only reviewerPreset not registered',
              reviewerPreset: config.reviewerPreset,
            }
          }

          if (config.allowedModelsInvalid) {
            return { verdict: 'ERROR', error: 'allowedModels must be an array' }
          }
          const parentModel = exec.agent?.model?.current?.()
          const parentFamily = inferModelFamily(parentModel?.provider, parentModel?.model)
          const allowSet = new Set(config.allowedModels.map((m) => modelParts(m).key).filter(Boolean))
          const allowedPool = allowSet.size > 0
            ? config.reviewerModels.filter((m) => {
              const p = modelParts(m)
              return allowSet.has(p.key) || allowSet.has(p.model.toLowerCase())
            })
            : config.reviewerModels
          const crossFamilyPool = allowedPool.filter((m) => {
            const p = modelParts(m)
            const fam = inferModelFamily(p.provider, p.model)
            return Boolean(parentFamily) && Boolean(fam) && fam !== parentFamily
          })

          let chosenModels = crossFamilyPool
          let crossFamily = crossFamilyPool.length > 0
          let advisoryOnly = false
          if (crossFamilyPool.length === 0) {
            if (!config.allowSameFamilyAdvisory) {
              return {
                verdict: 'INCONCLUSIVE',
                crossFamily: false,
                parentFamily,
                reason: 'no cross-family reviewerModel configured; configure reviewerModels or enable host config allowSameFamilyAdvisory: true for ADVISORY_PASS',
              }
            }
            if (allowSet.size > 0 && allowedPool.length === 0) {
              return {
                verdict: 'ERROR',
                crossFamily: false,
                parentFamily,
                reason: 'allowedModels filtered out all configured reviewerModels; refusing to fall back to parent model',
              }
            }
            chosenModels = allowedPool
            crossFamily = false
            advisoryOnly = true
          }

          const runner = createDshSubagentRunner(subagents, exec.agent, {
            provider: 'spawn',
            agentPreset: config.reviewerPreset,
            signal: exec.signal,
            reviewerModels: chosenModels,
            onActivationStart: (childId) => internalSubagentSessions.add(childId),
            onActivationEnd: (childId) => internalSubagentSessions.delete(childId),
          })
          const result = await runBlindReview(packet, runner, {
            finders: args?.finders ?? config.reviewFinders,
            modelChoices: chosenModels,
          })
          const verdict = advisoryOnly && result.verdict === 'PASS' ? 'ADVISORY_PASS' : result.verdict
          return {
            ...result,
            verdict,
            crossFamily,
            advisoryOnly,
            parentFamily,
          }
        },
      },
      {
        name: 'steward_verify_recall',
        host: 'independent',
        deferLoading: true,
        description: 'Run deterministic recall followed by the stateless read-only memory-verifier subagent to filter stale entries and return verified briefs (never leaks unverified drifted body text).',
        parameters: {
          type: 'object', additionalProperties: false, required: ['query'],
          properties: {
            query: { type: 'string' },
            scope: { type: 'string' },
            topK: { type: 'integer' },
            includeStale: { type: 'boolean' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (typeof args?.query !== 'string' || !args.query.trim()) {
            return { mode: 'denied', verifierStatus: 'error', verified: [], staled: [], dropped: [], suspectPointers: [], text: '', reason: 'query must be a non-empty string' }
          }
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, internalSubagentSessions, internalPresets)
          if (!callerScope) {
            return { mode: 'denied', verifierStatus: 'error', verified: [], staled: [], dropped: [], suspectPointers: [], text: '', reason: 'unable to resolve caller scope' }
          }
          const allowed = allowedScopesFor(callerScope, config)
          const requestedScope = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requestedScope && !allowed.includes(requestedScope)) {
            return { mode: 'denied', verifierStatus: 'error', verified: [], staled: [], dropped: [], suspectPointers: [], text: '', reason: 'cross-scope access denied' }
          }
          const query = args.query
          const topK = Number.isFinite(Number(args?.topK)) ? Math.max(1, Math.min(10, Math.trunc(Number(args.topK)))) : config.recallTopK
          const recalled = recallMemories(store, query, {
            scope: requestedScope || callerScope,
            scopes: requestedScope ? [requestedScope] : allowed,
            topK,
            includeStale: Boolean(args.includeStale),
            recordHits: false,
            workspaceRoot,
            persistStaleOnDrift: false,
          })
          if (!recalled.results.length) {
            return { mode: 'empty', verifierStatus: 'ok', verified: [], staled: [], dropped: [], suspectPointers: [], text: '' }
          }
          const subagents = ctx.get?.('subagents')
          const agentPresets = ctx.get?.('agentPresets')
          const modelCheck = resolveMemoryAgentModel(config, exec?.agent?.model?.current?.())
          if (!subagents || typeof subagents.startActivation !== 'function' || !exec?.agent || !agentPresets) {
            const nonDrifted = recalled.results.filter((r) => r.anchorStatus !== 'drifted')
            const drifted = recalled.results.filter((r) => r.anchorStatus === 'drifted')
            const fallback = formatVerifiedRecall(
              nonDrifted.map((r) => ({ entry: r.entry, verified: false })),
              { maxChars: config.recallMaxChars, suspectPointers: drifted.map((r) => r.entry) },
            )
            return {
              mode: 'deterministic_fallback',
              verifierStatus: 'unavailable',
              verified: nonDrifted.map((r) => ({ entry: toJsonEntry(r.entry), anchorStatus: r.anchorStatus, verified: false })),
              staled: [],
              dropped: [],
              suspectPointers: drifted.map((r) => ({ id: r.entry.id, title: r.entry.title, driftedAnchors: r.driftedAnchors })),
              text: fallback.text,
            }
          }
          if (!config.memoryAgentPreset || !(await isPresetRegistered(agentPresets, config.memoryAgentPreset))) {
            return { mode: 'error', verifierStatus: 'error', verified: [], staled: [], dropped: [], suspectPointers: [], text: '', reason: 'memoryAgentPreset not registered', memoryAgentPreset: config.memoryAgentPreset }
          }
          if (!modelCheck.ok) {
            return { mode: 'error', verifierStatus: 'error', verified: [], staled: [], dropped: [], suspectPointers: [], text: '', reason: modelCheck.reason }
          }
          const runner = createMemorySubagentRunner(subagents, exec.agent, {
            provider: 'spawn',
            agentPreset: config.memoryAgentPreset,
            signal: exec.signal,
            modelHint: modelCheck.modelHint,
            timeoutMs: config.verifyTimeoutMs,
            onActivationStart: (childId) => internalSubagentSessions.add(childId),
            onActivationEnd: (childId) => internalSubagentSessions.delete(childId),
          })
          const vRes = await runMemoryVerifier(query, recalled.results, runner, { workspaceRoot })
          if (disposed || exec?.signal?.aborted) {
            return { mode: 'aborted', verifierStatus: 'error', verified: [], staled: [], dropped: [], omitted: [], suspectPointers: [], text: '' }
          }
          const staledOut = []
          for (const s of vRes.staled) {
            const persisted = canAutoStale(s.result.entry, callerScope)
            if (persisted) store.setStatus(s.result.entry.id, 'stale')
            staledOut.push({ id: s.result.entry.id, title: s.result.entry.title, reason: s.reason, persisted })
          }
          const suspectPointers = []
          for (const o of vRes.omitted) {
            if (o.anchorStatus === 'drifted') {
              if (canAutoStale(o.entry, callerScope)) store.setStatus(o.entry.id, 'stale')
              suspectPointers.push(o.entry)
            }
          }
          const formatted = formatVerifiedRecall(
            [
              ...vRes.kept.map((k) => ({ entry: k.result.entry, brief: k.brief, verified: true })),
              ...vRes.omitted.filter((o) => o.anchorStatus !== 'drifted').map((o) => ({ entry: o.entry, verified: false })),
            ],
            { maxChars: config.recallMaxChars, suspectPointers },
          )
          if (formatted.items.length) store.recordHit(formatted.items.map((e) => e.id))
          return {
            mode: 'verified',
            verifierStatus: vRes.status,
            ...(vRes.error ? { error: vRes.error } : {}),
            verified: vRes.kept.map((k) => ({ entry: toJsonEntry(k.result.entry), brief: k.brief, reason: k.reason, verified: true })),
            staled: staledOut,
            dropped: vRes.dropped.map((d) => ({ id: d.result.entry.id, title: d.result.entry.title, reason: d.reason })),
            omitted: vRes.omitted.filter((o) => o.anchorStatus !== 'drifted').map((o) => ({ id: o.entry.id, title: o.entry.title })),
            suspectPointers: suspectPointers.map((e) => ({ id: e.id, title: e.title })),
            text: formatted.text,
          }
        },
      },
      {
        name: 'steward_curate',
        host: 'independent',
        deferLoading: true,
        description: 'Run the stateless read-only memory-curator subagent to review workspace candidates or consolidate active/stale entries. Produces a validated plan; applies DB changes ONLY when host config curateAutoApply is true and apply=true.',
        parameters: {
          type: 'object', additionalProperties: false,
          properties: {
            mode: { type: 'string', enum: ['candidates', 'consolidate'] },
            limit: { type: 'integer' },
            apply: { type: 'boolean' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, internalSubagentSessions, internalPresets)
          if (!callerScope || callerScope === 'global') {
            return { mode: 'denied', status: 'error', actions: [], applied: [], skipped: [], reason: 'curate requires a workspace/session scope (global denied)' }
          }
          const mode = args?.mode === 'consolidate' ? 'consolidate' : 'candidates'
          const limit = Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(50, Math.trunc(Number(args.limit)))) : 20
          const packet = buildCurationPacket(store, callerScope, { mode, limit, workspaceRoot })
          const subagents = ctx.get?.('subagents')
          const agentPresets = ctx.get?.('agentPresets')
          const modelCheck = resolveMemoryAgentModel(config, exec?.agent?.model?.current?.())
          if (!subagents || typeof subagents.startActivation !== 'function' || !exec?.agent) {
            return { mode: 'packet_only', status: 'unavailable', packet, applied: [], skipped: [] }
          }
          if (!config.memoryAgentPreset || !(await isPresetRegistered(agentPresets, config.memoryAgentPreset))) {
            return { mode: 'error', status: 'error', actions: [], applied: [], skipped: [], reason: 'memoryAgentPreset not registered', memoryAgentPreset: config.memoryAgentPreset }
          }
          if (!modelCheck.ok) {
            return { mode: 'error', status: 'error', actions: [], applied: [], skipped: [], reason: modelCheck.reason }
          }
          const runner = createMemorySubagentRunner(subagents, exec.agent, {
            provider: 'spawn',
            agentPreset: config.memoryAgentPreset,
            signal: exec.signal,
            modelHint: modelCheck.modelHint,
            timeoutMs: config.verifyTimeoutMs,
            onActivationStart: (childId) => internalSubagentSessions.add(childId),
            onActivationEnd: (childId) => internalSubagentSessions.delete(childId),
          })
          const plan = await runMemoryCurator(packet, runner)
          if (disposed || exec?.signal?.aborted) {
            return { mode: 'aborted', status: 'error', actions: [], applied: [], skipped: [], advisoryOnly: true, reason: 'disposed or aborted' }
          }
          if (plan.status !== 'ok') {
            return { ...plan, applied: [], skipped: [], advisoryOnly: true }
          }
          if (args?.apply === true && !config.curateAutoApply) {
            return {
              ...plan,
              advisoryOnly: true,
              applied: [],
              skipped: [],
              reason: 'host config curateAutoApply is false; plan returned without mutating database',
            }
          }
          if (args?.apply === true && config.curateAutoApply) {
            const res = applyCurationPlan(store, plan, { scope: callerScope, workspaceRoot, allowGlobal: false })
            return { ...plan, advisoryOnly: false, ...res }
          }
          return { ...plan, advisoryOnly: true, applied: [], skipped: [] }
        },
      },
    ]

    for (const tool of tools) {
      const disposeTool = ctx.tools.register(tool)
      yield () => safeDispose(ctx, `tools.register:${tool.name}`, disposeTool)
    }
  })
}
