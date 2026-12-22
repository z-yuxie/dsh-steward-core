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
import { recallMemories, formatStableSkeleton, formatTurnRecall } from './retrieval.js'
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
    skeletonMaxTokens: clamp(cfg.skeletonMaxTokens, 128, 4000, 800),
    recallTopK: clamp(cfg.recallTopK, 1, 10, 3),
    recallMaxChars: clamp(cfg.recallMaxChars, 200, 8000, 1800),
    enablePreStepRecall: cfg.enablePreStepRecall !== false,
    allowGlobalRead: cfg.allowGlobalRead !== false,
    allowSameFamilyAdvisory: cfg.allowSameFamilyAdvisory === true,
    reviewFinders: clamp(cfg.reviewFinders, 1, 3, 1),
    reviewerPreset: str(cfg.reviewerPreset, DEFAULT_REVIEWER_PRESET),
    reviewerModels: Array.isArray(cfg.reviewerModels) ? cfg.reviewerModels : [],
    allowedModels: Array.isArray(cfg.allowedModels) ? cfg.allowedModels : [],
  }
}

/**
 * Resolve isolated workspace/session scope and canonical workspace root for an agent.
 * Returns `{ scope: null, workspaceRoot: null }` for blind-review subagents or unidentifiable callers.
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} blindReviewSessions
 * @param {string} [reviewerPreset]
 * @returns {{ scope: string | null, workspaceRoot: string | null }}
 */
export function resolveAgentContext(ctx, agent, blindReviewSessions, reviewerPreset = DEFAULT_REVIEWER_PRESET) {
  const agentId = typeof agent?.id === 'string' ? agent.id.trim() : ''
  if (agentId && blindReviewSessions?.has(agentId)) return { scope: null, workspaceRoot: null }
  if (reviewerPreset) {
    const directPreset = agent?.agentPreset ?? agent?.preset
    if (directPreset === reviewerPreset) return { scope: null, workspaceRoot: null }
    const sessionPreset = agent?.session ? ctx?.get?.('agentPresets')?.presetForSession?.(agent.session) : null
    if (sessionPreset === reviewerPreset) return { scope: null, workspaceRoot: null }
  }
  const wd = ctx?.get?.('workingDirectory')
  const cwdRaw = agent?.session
    ? (wd?.host?.(agent.session)?.cwd ?? wd?.get?.(agent.session))
    : undefined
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
 * Returns `null` for blind-review subagents or unidentifiable callers (never falls back to `'global'`).
 * @param {any} ctx
 * @param {any} agent
 * @param {Set<string>} blindReviewSessions
 * @param {string} [reviewerPreset]
 * @returns {string | null}
 */
export function resolveAgentScope(ctx, agent, blindReviewSessions, reviewerPreset = DEFAULT_REVIEWER_PRESET) {
  return resolveAgentContext(ctx, agent, blindReviewSessions, reviewerPreset).scope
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

    const disposeSection = ctx.systemPrompt.section({
      name: 'steward-core:skeleton',
      order: 40,
      interpolate: false,
      text: (context) => {
        try {
          const scope = resolveAgentScope(ctx, context?.agent, blindReviewSessions, config.reviewerPreset)
          if (!scope) return ''
          return formatStableSkeleton(store, allowedScopesFor(scope, config), config.skeletonMaxTokens)
        } catch (err) {
          ctx.logger?.warn?.('[steward-core] skeleton format failed:', err)
          return ''
        }
      },
    })
    yield () => safeDispose(ctx, 'systemPrompt.section', disposeSection)

    // Stateless single-turn recall: no WeakMap cache, no forged runtime-context, zero stickiness.
    const disposePreStep = ctx.on('agent/pre-step', async (payload, next) => {
      const pMsgs = Array.isArray(payload?.messages) ? payload.messages : []
      const query = latestHumanUserQuery(pMsgs)
      const decision = await next()
      if (!config.enablePreStepRecall || decision?.kind !== 'enter' || payload?.signal?.aborted || !query) {
        return decision
      }
      try {
        const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, payload?.agent, blindReviewSessions, config.reviewerPreset)
        if (!callerScope) return decision
        const dMsgs = Array.isArray(decision.messages) ? decision.messages : []
        if (dMsgs.some((m) => m?.source?.kind === RECALL_SOURCE_KIND)) return decision

        const recalled = formatTurnRecall(store, query, {
          scope: callerScope,
          scopes: allowedScopesFor(callerScope, config),
          topK: config.recallTopK,
          maxChars: config.recallMaxChars,
          recordHits: false,
          workspaceRoot,
          persistStaleOnDrift: true,
        })
        if (!recalled.text) return decision

        const freshIds = recalled.items.filter((r) => r.anchorStatus !== 'drifted').map((r) => r.entry.id)
        if (freshIds.length) store.recordHit(freshIds)
        const recallMsg = {
          id: randomUUID(),
          role: 'user',
          source: { kind: RECALL_SOURCE_KIND, form: 'recall' },
          content: [{ type: 'text', text: recalled.text }],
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
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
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
        deferLoading: true,
        description: 'Load one full steward memory or skill entry by id.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['id'],
          properties: { id: { type: 'string' } },
        },
        output: { schema: { type: 'object' }, render: renderJson },
        async execute(args, exec) {
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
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
        deferLoading: true,
        description: 'Propose a workspace-scoped memory candidate for offline review. Store only non-discoverable pitfalls, non-obvious "why" constraints, preferences, and future plans — never copy directory trees or implementation details readable directly from code. Attach repo-relative citedFiles for claims/pitfalls tied to current codebase behavior; omit citedFiles for user preferences, personal context, or future plans/goals. Rejects direct active/global writes and raw secrets.',
        parameters: {
          type: 'object', additionalProperties: false, required: ['kind', 'title', 'content'],
          properties: {
            kind: { type: 'string', enum: ['fact', 'rule', 'skill', 'pitfall', 'event'] },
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
          const { scope: callerScope, workspaceRoot } = resolveAgentContext(ctx, exec?.agent, blindReviewSessions, config.reviewerPreset)
          if (!callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'unable to resolve caller scope' }
          }
          const requestedScope = typeof args?.scope === 'string' && args.scope.trim() ? args.scope.trim() : ''
          if (requestedScope && requestedScope !== callerScope) {
            return { entry: null, deduplicated: false, denied: true, reason: 'cross-scope write denied' }
          }
          const title = String(args.title).trim()
          const content = String(args.content).trim()
          if (!title || title.length > MAX_PROPOSAL_TITLE_CHARS) {
            return { entry: null, deduplicated: false, denied: true, reason: `title must be 1..${MAX_PROPOSAL_TITLE_CHARS} characters` }
          }
          if (!content || content.length > MAX_PROPOSAL_CONTENT_CHARS) {
            return { entry: null, deduplicated: false, denied: true, reason: `content must be 1..${MAX_PROPOSAL_CONTENT_CHARS} characters` }
          }
          if (redactSecrets(title) !== title || redactSecrets(content) !== content) {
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
            onActivationStart: (childId) => blindReviewSessions.add(childId),
            onActivationEnd: (childId) => blindReviewSessions.delete(childId),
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
    ]

    for (const tool of tools) {
      const disposeTool = ctx.tools.register(tool)
      yield () => safeDispose(ctx, `tools.register:${tool.name}`, disposeTool)
    }
  })
}
