// @ts-check
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { StewardStore, contentSha256 } from './store.js'
import { recallMemories, formatStableSkeleton, formatTurnRecall } from './retrieval.js'
import {
  stripAuthorBias,
  runBlindReview,
  createDshSubagentRunner,
  inferModelFamily,
} from './blind-review.js'

export const name = 'steward-core'
export const inject = ['agents', 'systemPrompt', 'tools']

const RECALL_SECTION_NAME = 'steward-core:recall'
const DEFAULT_REVIEWER_PRESET = 'steward-blind-reviewer'
const INTRO_INITIAL = 'The following information describes your current session:'
const INTRO_REPLACE = 'The following information describes your current session. It replaces earlier versions of this context, including any retained in conversation summaries.'

export function resolveDefaultDbPath() {
  if (process.env.DSH_STEWARD_DB) return process.env.DSH_STEWARD_DB
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'steward', 'memory.db')
}

/** @param {Record<string, unknown>} raw */
function normalizeConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const clamp = (v, min, max, fb) => (Number.isFinite(Number(v)) ? Math.max(min, Math.min(max, Math.trunc(Number(v)))) : fb)
  const str = (v, fb) => (typeof v === 'string' && v.trim() ? v.trim() : fb)
  return {
    dbPath: str(cfg.dbPath, resolveDefaultDbPath()),
    defaultScope: str(cfg.defaultScope, 'global'),
    skeletonMaxTokens: clamp(cfg.skeletonMaxTokens, 128, 4000, 800),
    recallTopK: clamp(cfg.recallTopK, 1, 10, 3),
    recallMaxChars: clamp(cfg.recallMaxChars, 200, 8000, 1800),
    enablePreStepRecall: cfg.enablePreStepRecall !== false,
    capturePitfalls: cfg.capturePitfalls === true,
    allowGlobalRead: cfg.allowGlobalRead === true,
    reviewFinders: clamp(cfg.reviewFinders, 1, 3, 1),
    reviewerPreset: str(cfg.reviewerPreset, DEFAULT_REVIEWER_PRESET),
    reviewerModels: Array.isArray(cfg.reviewerModels) ? cfg.reviewerModels : [],
    allowedModels: Array.isArray(cfg.allowedModels) ? cfg.allowedModels : [],
  }
}

/** @param {string} cwd */
function findGitRoot(cwd) {
  let current = path.resolve(cwd)
  while (true) {
    if (fs.existsSync(path.join(current, '.git'))) return current
    const parent = path.dirname(current)
    if (parent === current) return path.resolve(cwd)
    current = parent
  }
}

/**
 * Resolve isolated workspace/session scope for an agent.
 * Returns `null` for blind-review subagents or unidentifiable callers (never falls back to `'global'`).
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} blindReviewSessions
 * @param {string} [reviewerPreset]
 * @returns {string | null}
 */
export function resolveAgentScope(ctx, agent, blindReviewSessions, reviewerPreset = DEFAULT_REVIEWER_PRESET) {
  const agentId = typeof agent?.id === 'string' ? agent.id.trim() : ''
  if (agentId && blindReviewSessions?.has(agentId)) return null
  if (reviewerPreset) {
    const directPreset = agent?.agentPreset ?? agent?.preset
    if (directPreset === reviewerPreset) return null
    const sessionPreset = agent?.session ? ctx?.get?.('agentPresets')?.presetForSession?.(agent.session) : null
    if (sessionPreset === reviewerPreset) return null
  }
  const wd = ctx?.get?.('workingDirectory')
  const cwdRaw = agent?.session
    ? (wd?.host?.(agent.session)?.cwd ?? wd?.get?.(agent.session))
    : undefined
  const cwd = typeof cwdRaw === 'string' && cwdRaw.trim() ? cwdRaw.trim() : ''
  if (cwd) {
    let root = cwd
    try {
      root = findGitRoot(cwd)
    } catch {
      root = path.resolve(cwd)
    }
    const slashes = root.replace(/\\/g, '/').replace(/\/+$/, '')
    const canonical = (process.platform === 'win32' || /^[A-Za-z]:\//.test(slashes))
      ? slashes.toLowerCase()
      : slashes
    const base = path.posix.basename(canonical).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'root'
    const hash = contentSha256(canonical).slice(0, 8)
    return `ws:${base}-${hash}`
  }
  if (agentId) return `session:${agentId}`
  return null
}

/** @param {string | null} callerScope @param {{ allowGlobalRead: boolean }} config */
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
 * Blocks `runtime-context`, `agent-instructions`, `repeat-tool-reminder`, and untagged messages.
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

/** @param {Array<{ name: string, text: string }>} sections @param {string} [prevText] */
function formatRuntimeContextSnapshot(sections, prevText) {
  const intro = typeof prevText === 'string' && prevText.includes('It replaces earlier versions of this context')
    ? INTRO_REPLACE
    : INTRO_INITIAL
  const body = sections.map((s) => s.text).join('\n\n')
    .replace(/<\/system-reminder\s*>/gi, (tag) => `<\\${tag.slice(1)}`)
  return `<system-reminder>\n${intro}\n\n${body}\n</system-reminder>`
}

/** @param {any} session */
function persistedRecallText(session) {
  const events = typeof session?.snapshotEvents === 'function'
    ? session.snapshotEvents()
    : Array.isArray(session?.events) ? session.events : []
  if (!Array.isArray(events)) return ''
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    const msg = ev?.type === 'user/message' ? ev.data : ev
    if (msg?.source?.kind !== 'runtime-context' || msg?.source?.form !== 'snapshot') continue
    const sections = Array.isArray(msg.source.sections) ? msg.source.sections : []
    const found = sections.find((s) => s?.name === RECALL_SECTION_NAME)
    if (found && typeof found.text === 'string') return found.text
  }
  return ''
}

/** @param {any[]} messages */
function decisionRecallText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.source?.kind !== 'runtime-context' || m?.source?.form !== 'snapshot') continue
    const sections = Array.isArray(m.source.sections) ? m.source.sections : []
    const found = sections.find((s) => s?.name === RECALL_SECTION_NAME)
    if (found && typeof found.text === 'string') return found.text
  }
  return ''
}

/** @param {any[]} messages @param {string} recallText */
function mergeRecallIntoDecisionMessages(messages, recallText) {
  const section = { name: RECALL_SECTION_NAME, text: recallText }
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.source?.kind !== 'runtime-context' || m?.source?.form !== 'snapshot' || !Array.isArray(m.source.sections)) continue
    const nextSections = [...m.source.sections]
    const idx = nextSections.findIndex((s) => s?.name === RECALL_SECTION_NAME)
    if (idx >= 0) nextSections[idx] = section
    else nextSections.push(section)
    const updated = {
      ...m,
      role: 'user',
      source: { ...m.source, kind: 'runtime-context', form: 'snapshot', sections: nextSections },
      content: [{ type: 'text', text: formatRuntimeContextSnapshot(nextSections, extractText(m.content)) }],
    }
    const copy = messages.slice()
    copy[i] = updated
    return copy
  }
  return [...messages, {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'runtime-context', form: 'snapshot', sections: [section] },
    content: [{ type: 'text', text: formatRuntimeContextSnapshot([section]) }],
  }]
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
  if (!agentPresets) return true
  if (typeof agentPresets.has === 'function') return Boolean(await agentPresets.has(presetId))
  if (typeof agentPresets.get === 'function') return Boolean(await agentPresets.get(presetId))
  if (typeof agentPresets.list === 'function') {
    const list = await agentPresets.list()
    if (!Array.isArray(list)) return false
    return list.some((p) => (typeof p === 'string' ? p === presetId : p?.id === presetId))
  }
  return true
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
    const blindReviewSessions = new Set()
    /** @type {WeakMap<object, string>} */
    const lastRecallBySession = new WeakMap()

    const sessionKeyOf = (agent) => (agent?.session && typeof agent.session === 'object'
      ? agent.session
      : (agent && typeof agent === 'object' ? agent : null))

    const disposeSection = ctx.systemPrompt.section({
      name: 'steward-core:skeleton',
      order: 40,
      interpolate: false,
      text: (context) => {
        try {
          const scope = resolveAgentScope(ctx, context?.agent, blindReviewSessions, config.reviewerPreset)
          if (!scope) return ''
          return formatStableSkeleton(store, scope, config.skeletonMaxTokens)
        } catch (err) {
          ctx.logger?.warn?.('[steward-core] skeleton format failed:', err)
          return ''
        }
      },
    })
    yield () => safeDispose(ctx, 'systemPrompt.section', disposeSection)

    if (typeof ctx.systemPrompt?.context === 'function') {
      const disposeContext = ctx.systemPrompt.context({
        name: RECALL_SECTION_NAME,
        order: 90,
        interpolate: false,
        text: (context) => {
          const agent = context?.agent
          const scope = resolveAgentScope(ctx, agent, blindReviewSessions, config.reviewerPreset)
          if (!scope) return ''
          const key = sessionKeyOf(agent)
          return (key && lastRecallBySession.get(key)) || persistedRecallText(agent?.session) || ''
        },
      })
      yield () => safeDispose(ctx, 'systemPrompt.context', disposeContext)
    }

    const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
      // Strictly read genuine human user query from claimed payload.messages BEFORE next()
      const pMsgs = Array.isArray(payload?.messages) ? payload.messages : []
      const query = latestHumanUserQuery(pMsgs)
      const decision = await next()
      if (!config.enablePreStepRecall || decision?.kind !== 'enter' || payload?.signal?.aborted) return decision
      try {
        const agent = payload?.agent
        const callerScope = resolveAgentScope(ctx, agent, blindReviewSessions, config.reviewerPreset)
        if (!callerScope || !query) return decision

        const recalled = formatTurnRecall(store, query, {
          scope: callerScope,
          scopes: allowedScopesFor(callerScope, config),
          topK: config.recallTopK,
          maxChars: config.recallMaxChars,
          recordHits: false,
        })
        if (!recalled.text) return decision

        const dMsgs = Array.isArray(decision.messages) ? decision.messages : []
        const key = sessionKeyOf(agent)
        const prev = decisionRecallText(dMsgs) || persistedRecallText(agent?.session) || (key ? lastRecallBySession.get(key) : '') || ''
        if (prev === recalled.text) return decision

        if (key) lastRecallBySession.set(key, recalled.text)
        if (recalled.items.length) store.recordHit(recalled.items.map((r) => r.entry.id))
        return {
          ...decision,
          messages: mergeRecallIntoDecisionMessages(dMsgs, recalled.text),
        }
      } catch (err) {
        ctx.logger?.warn?.('[steward-core] pre-step recall skipped:', err)
        return decision
      }
    })
    yield () => safeDispose(ctx, 'agent/pre-step', disposePreStep)

    const disposeToolResult = ctx.on('tools/result', (exec, result) => {
      if (!config.capturePitfalls || !result || result.isError !== true) return
      const toolName = typeof exec?.name === 'string' ? exec.name : 'unknown'
      if (toolName.startsWith('steward_')) return
      const callerScope = resolveAgentScope(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
      if (!callerScope) return
      try {
        const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
        const hint = typeof args.command === 'string' ? args.command : typeof args.path === 'string' ? args.path : ''
        store.recordToolPitfall({
          command: hint ? `${toolName}: ${hint}`.slice(0, 240) : toolName,
          errorText: String(result.error?.message || result.error?.info?.code || result.error?.code || extractText(result.content) || 'tool execution failed'),
          scope: callerScope,
          sourceRef: exec?.callId ? `tool:${exec.callId}` : `tool:${toolName}`,
        })
      } catch (err) {
        ctx.logger?.warn?.('[steward-core] pitfall capture skipped:', err)
      }
    })
    yield () => safeDispose(ctx, 'tools/result', disposeToolResult)

    const tools = [
      {
        name: 'steward_search',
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
          const callerScope = resolveAgentScope(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
          if (!callerScope) {
            return { results: [], degradedLevel: 'L0', tagEnergies: 0, denied: true, reason: 'unable to resolve caller scope' }
          }
          const allowed = allowedScopesFor(callerScope, config)
          const requested = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requested && !allowed.includes(requested)) {
            return { results: [], degradedLevel: 'L0', tagEnergies: 0, denied: true, reason: 'cross-scope access denied' }
          }
          const queryScopes = requested ? [requested] : allowed
          const out = recallMemories(store, String(args?.query ?? ''), {
            scope: queryScopes[0],
            scopes: queryScopes,
            topK: Number.isInteger(args?.topK) ? Math.max(1, Math.min(20, args.topK)) : 5,
            includeStale: args?.includeStale === true,
            recordHits: true,
          })
          return { ...out, results: out.results.map((r) => ({ ...r, entry: toJsonEntry(r.entry) })) }
        },
      },
      {
        name: 'steward_load',
        deferLoading: true,
        description: 'Load a single full memory or skill entry by id.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string' } },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          const callerScope = resolveAgentScope(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
          if (!callerScope) return { found: false, entry: null, denied: true, reason: 'unable to resolve caller scope' }
          const entry = store.getEntry(String(args?.id ?? ''))
          if (!entry) return { found: false, entry: null }
          const allowed = allowedScopesFor(callerScope, config)
          if (!allowed.includes(entry.scope)) return { found: false, entry: null, denied: true, reason: 'cross-scope access denied' }
          return { found: true, entry: toJsonEntry(entry) }
        },
      },
      {
        name: 'steward_propose',
        deferLoading: true,
        description: 'Propose a memory candidate for offline review. Rejects direct active writes.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['kind', 'title', 'content'],
          properties: {
            kind: { type: 'string', enum: ['fact', 'rule', 'skill', 'pitfall', 'event'] },
            title: { type: 'string' },
            content: { type: 'string' },
            scope: { type: 'string' },
            tags: { type: 'array', items: { type: 'string' } },
            sourceRef: { type: 'string' },
            status: { type: 'string' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          if (args?.status !== undefined && args.status !== 'candidate') {
            throw new Error(`steward_propose only accepts status 'candidate' (received '${String(args.status)}')`)
          }
          const callerScope = resolveAgentScope(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
          if (!callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'unable to resolve caller scope' }
          }
          const requestedScope = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requestedScope && requestedScope !== callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'cross-scope write denied' }
          }
          const title = String(args.title).trim()
          const content = String(args.content).trim()
          const sha256 = contentSha256(`${title}\n${content}`)
          const existing = store.getEntryBySha(callerScope, sha256)
          if (existing && existing.status !== 'candidate') {
            return { entry: toJsonEntry(existing), deduplicated: true, skippedMutation: true, rejectedDowngrade: true }
          }
          const res = store.upsertEntry(/** @type {any} */ ({
            kind: args.kind,
            status: 'candidate',
            preserveExistingStatus: true,
            scope: callerScope,
            title,
            content,
            tags: Array.isArray(args.tags) ? args.tags : [],
            sourceRef: typeof args.sourceRef === 'string' ? args.sourceRef : 'agent:steward_propose',
            locked: false,
          }))
          return { ...res, entry: toJsonEntry(res.entry) }
        },
      },
      {
        name: 'steward_blind_review',
        deferLoading: true,
        description: 'Run isolated bias-stripped blind review via read-only spawn subagents, or return sanitized packet.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['goal', 'artifactsOrDiff'],
          properties: {
            goal: { type: 'string' },
            artifactsOrDiff: { type: 'string' },
            rubric: { type: 'array', items: { type: 'string' } },
            deterministicChecks: { type: 'array', items: { type: 'string' } },
            finders: { type: 'integer' },
            allowSameFamily: { type: 'boolean' },
          },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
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
            return Boolean(fam) && (!parentFamily || fam !== parentFamily)
          })

          let chosenModels = crossFamilyPool
          let crossFamily = crossFamilyPool.length > 0
          let advisoryOnly = false
          if (crossFamilyPool.length === 0) {
            if (args?.allowSameFamily !== true) {
              return {
                verdict: 'INCONCLUSIVE',
                crossFamily: false,
                parentFamily,
                reason: 'no cross-family reviewerModel configured; configure reviewerModels or pass allowSameFamily: true for advisory-only review',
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
            onActivationStart: (childId) => blindReviewSessions.add(childId),
            onActivationEnd: (childId) => blindReviewSessions.delete(childId),
          })
          const result = await runBlindReview(packet, runner, {
            finders: args?.finders ?? config.reviewFinders,
            modelChoices: chosenModels,
          })
          return {
            ...result,
            crossFamily,
            advisoryOnly,
            parentFamily,
          }
        },
      },
    ]

    for (const tool of tools) {
      const disposeTool = ctx.tools.register(tool)
      yield () => safeDispose(ctx, `tools.register:${tool.name}`, disposeTool)
    }
  })
}
