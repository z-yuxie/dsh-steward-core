// @ts-check
import { randomUUID } from 'node:crypto'

/** @typedef {'critical'|'major'|'minor'|'nit'} FindingSeverity */
/** @typedef {'BLOCK'|'REVISE'|'PASS'|'INCONCLUSIVE'|'ERROR'} GateVerdict */
/** @typedef {{ goal: string, rubric: string[], artifactsOrDiff: string, deterministicChecks: string[] }} ReviewPacket */
/** @typedef {{ severity: FindingSeverity, claim: string, evidence: string, file?: string, line?: number }} Finding */
/** @typedef {Finding & { reason: string }} ClassifiedFinding */
/** @typedef {{ index: number, id: number, grounded: boolean, reason: string, evidence: string }} VerifierVerdict */
/** @typedef {{ ok: true, findings: Finding[] } | { ok: false, error: string }} ParseFindingsResult */
/** @typedef {{ ok: true, verdicts: VerifierVerdict[] } | { ok: false, error: string }} ParseVerdictsResult */
/**
 * @typedef {Object} GateCounts
 * @property {number} critical
 * @property {number} major
 * @property {number} minor
 * @property {number} nit
 * @property {number} total
 * @property {number} rejected
 * @property {number} unverified
 * @property {number} ungrounded
 * @property {number} finderErrors
 * @property {number} verifierErrors
 */
/**
 * @typedef {Object} GateResult
 * @property {GateVerdict} verdict
 * @property {GateCounts} counts
 * @property {Finding[]} verified
 * @property {ClassifiedFinding[]} rejected
 * @property {ClassifiedFinding[]} unverified
 * @property {ClassifiedFinding[]} ungrounded
 * @property {string[]} finderErrors
 * @property {string[]} verifierErrors
 */
/** @typedef {{ role: 'finder'|'verifier', index?: number, prompt: string, modelHint?: string | Record<string, unknown>, outputSchema: Record<string, unknown> }} RunnerRequest */

const VALID_SEVERITIES = new Set(['critical', 'major', 'minor', 'nit'])
const STRIP_TAG_RE = /<(think|thinking|reasoning|thought|analysis)(?:\s[^>]*)?>(?:(?!<(?:think|thinking|reasoning|thought|analysis)(?:\s|>))[\s\S])*?<\/\1\s*>/gi
const STRIP_UNCLOSED_TAG_RE = /<(think|thinking|reasoning|thought|analysis)(?:\s[^>]*)?>[\s\S]*$/gi
const STRIP_ESCAPED_TAG_RE = /&lt;(think|thinking|reasoning|thought|analysis)(?:\s[^&]*)?&gt;(?:(?!&lt;(?:think|thinking|reasoning|thought|analysis)(?:\s|&gt;))[\s\S])*?&lt;\/\1\s*&gt;/gi
const STRIP_UNCLOSED_ESCAPED_TAG_RE = /&lt;(think|thinking|reasoning|thought|analysis)(?:\s[^&]*)?&gt;[\s\S]*$/gi
const STRIP_FENCE_RE = /^ {0,3}([`~]{3,})[ \t]*(?:thinking|reasoning|think|cot|scratchpad)\b[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*(?:\n|$)|(?![\s\S]))/gim
const FORBIDDEN_JSON_KEYS = new Set([
  'authorcot', 'rawtranscript', 'selfdefense', 'messages', 'reasoning',
  'thinking', 'chainofthought', 'cot', 'scratchpad', 'internalmonologue', 'transcript',
])
const TRIVIAL_TOKENS = new Set([
  'true', 'false', 'null', 'undefined', 'const', 'let', 'var', 'return', 'function',
  'async', 'await', 'export', 'import', 'from', 'class', 'new', 'this', 'that',
  'file', 'line', 'code', 'with', 'into', 'have', 'does', 'missing', 'error',
  'issue', 'value', 'name', 'type', 'data', 'item', 'string', 'number', 'boolean', 'object', 'array',
])

export const FINDER_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['findings'],
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'claim', 'evidence'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'major', 'minor', 'nit'] },
          claim: { type: 'string' },
          evidence: { type: 'string' },
          file: { type: 'string' },
          line: { type: 'integer' },
        },
      },
    },
  },
})

export const VERIFIER_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['verdicts'],
  properties: {
    verdicts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'grounded', 'reason'],
        properties: {
          id: { type: 'integer' },
          index: { type: 'integer' },
          grounded: { type: 'boolean' },
          reason: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
  },
})

/** @param {string} s */
const normalizeWs = (s) => s.replace(/\s+/g, ' ').trim()

/** @param {unknown} val */
function sanitizeJsonDeep(val) {
  if (typeof val === 'string') return stripBiasText(val)
  if (Array.isArray(val)) return val.map(sanitizeJsonDeep)
  if (!val || typeof val !== 'object') return val
  /** @type {Record<string, unknown>} */
  const out = {}
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_JSON_KEYS.has(k.toLowerCase())) continue
    out[k] = sanitizeJsonDeep(v)
  }
  return out
}

/** @param {unknown} value */
function stripBiasText(value) {
  if (typeof value !== 'string') return ''
  let out = value.replace(/\r\n/g, '\n').replace(STRIP_FENCE_RE, '\n')
  // Loop until fixed point so nested <think><think>...</think></think> cannot escape.
  for (let i = 0; i < 6; i += 1) {
    const next = out.replace(STRIP_TAG_RE, '').replace(STRIP_ESCAPED_TAG_RE, '')
    if (next === out) break
    out = next
  }
  out = out
    .replace(STRIP_UNCLOSED_TAG_RE, '')
    .replace(STRIP_UNCLOSED_ESCAPED_TAG_RE, '')
    .replace(/<\/?(?:think|thinking|reasoning|thought|analysis)(?:\s[^>]*)?>/gi, '')
    .replace(/&lt;\/?(?:think|thinking|reasoning|thought|analysis)(?:\s[^&]*)?&gt;/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if ((out.startsWith('{') && out.endsWith('}')) || (out.startsWith('[') && out.endsWith(']'))) {
    try {
      return JSON.stringify(sanitizeJsonDeep(JSON.parse(out)), null, 2)
    } catch { /* treat as plain text */ }
  }
  return out
}

/**
 * Strip all author CoT, transcripts, self-defense, and non-whitelisted fields.
 * @param {unknown} payload
 * @returns {ReviewPacket}
 */
export function stripAuthorBias(payload) {
  const src = payload && typeof payload === 'object' ? /** @type {Record<string, unknown>} */ (payload) : {}
  const list = (v) => (Array.isArray(v) ? v.map(stripBiasText).filter(Boolean) : [])
  return {
    goal: stripBiasText(src.goal),
    rubric: list(src.rubric),
    artifactsOrDiff: stripBiasText(src.artifactsOrDiff ?? src.diff ?? ''),
    deterministicChecks: list(src.deterministicChecks),
  }
}

/**
 * Infer canonical model family from provider and model strings for cross-family gating.
 * @param {unknown} provider
 * @param {unknown} model
 * @returns {string}
 */
export function inferModelFamily(provider, model) {
  let p = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  let m = typeof model === 'string' ? model.trim().toLowerCase() : ''
  if (!p && m.includes('/')) {
    const slash = m.indexOf('/')
    p = m.slice(0, slash).trim()
    m = m.slice(slash + 1).trim()
  }
  const matchToken = (s) => {
    if (!s) return ''
    if (s.includes('anthropic') || s.includes('claude')) return 'anthropic'
    if (s.includes('openai') || /(?:^|[^a-z0-9])(gpt|o1|o3|o4)(?:[^a-z0-9]|$)/.test(s)) return 'openai'
    if (s.includes('google') || s.includes('gemini')) return 'google'
    if (s.includes('deepseek')) return 'deepseek'
    if (s.includes('qwen') || s.includes('alibaba')) return 'qwen'
    if (s.includes('zhipu') || /(?:^|[^a-z0-9])glm(?:[^a-z0-9]|$)/.test(s)) return 'zhipu'
    if (s.includes('moonshot') || s.includes('kimi')) return 'moonshot'
    if (s.includes('xai') || /(?:^|[^a-z0-9])x-ai(?:[^a-z0-9]|$)/.test(s) || s.includes('grok')) return 'xai'
    if (s.includes('meta') || s.includes('llama')) return 'meta'
    return ''
  }
  return matchToken(m) || matchToken(p) || p
}

/** @param {unknown} raw */
function extractJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return /** @type {Record<string, unknown>} */ (raw)
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  if (!text) return null
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidates = fence ? [fence[1].trim(), text] : [text]
  for (const c of candidates) {
    for (const [open, close] of [['', ''], ['{', '}']]) {
      const slice = open ? (() => {
        const s = c.indexOf(open)
        const e = c.lastIndexOf(close)
        return s !== -1 && e > s ? c.slice(s, e + 1) : ''
      })() : c
      if (!slice) continue
      try {
        const parsed = JSON.parse(slice)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return /** @type {Record<string, unknown>} */ (parsed)
        }
      } catch { /* next */ }
    }
  }
  return null
}

/**
 * Strictly parse and validate findings JSON object containing `findings: Finding[]`.
 * Fails closed (`ok: false`) on unparseable output or missing `findings` array.
 * @param {unknown} rawText
 * @returns {ParseFindingsResult}
 */
export function parseFindingsJson(rawText) {
  const parsed = extractJsonObject(rawText)
  if (!parsed) return { ok: false, error: 'Unable to parse findings JSON object' }
  if (!Array.isArray(parsed.findings)) {
    return { ok: false, error: 'Findings JSON object must contain a findings array' }
  }
  /** @type {Finding[]} */
  const findings = []
  for (const item of parsed.findings) {
    if (!item || typeof item !== 'object') {
      return { ok: false, error: 'Finder findings array contains non-object entry' }
    }
    const rec = /** @type {Record<string, unknown>} */ (item)
    const severity = typeof rec.severity === 'string' ? rec.severity.trim().toLowerCase() : ''
    const claim = typeof rec.claim === 'string' ? rec.claim.trim() : ''
    if (!VALID_SEVERITIES.has(severity) || !claim) {
      return { ok: false, error: `Invalid finder entry: severity='${severity}', claimPresent=${Boolean(claim)}` }
    }
    /** @type {Finding} */
    const finding = {
      severity: /** @type {FindingSeverity} */ (severity),
      claim,
      evidence: typeof rec.evidence === 'string' ? rec.evidence.trim() : '',
    }
    if (typeof rec.file === 'string' && rec.file.trim()) finding.file = rec.file.trim()
    if (typeof rec.line === 'number' && Number.isInteger(rec.line) && rec.line > 0) finding.line = rec.line
    findings.push(finding)
  }
  return { ok: true, findings }
}

/**
 * Strictly parse and validate verifier JSON object containing `verdicts: VerifierVerdict[]`.
 * Fails closed (`ok: false`) on unparseable output or missing `verdicts` array.
 * @param {unknown} rawText
 * @returns {ParseVerdictsResult}
 */
export function parseVerifierVerdicts(rawText) {
  const parsed = extractJsonObject(rawText)
  if (!parsed) return { ok: false, error: 'Unable to parse verifier verdicts JSON object' }
  if (!Array.isArray(parsed.verdicts)) {
    return { ok: false, error: 'Verifier JSON object must contain a verdicts array' }
  }
  /** @type {VerifierVerdict[]} */
  const verdicts = []
  for (const item of parsed.verdicts) {
    if (!item || typeof item !== 'object') continue
    const rec = /** @type {Record<string, unknown>} */ (item)
    const idx = Number.isInteger(rec.index)
      ? /** @type {number} */ (rec.index)
      : Number.isInteger(rec.id) ? /** @type {number} */ (rec.id) : null
    if (idx === null || typeof rec.grounded !== 'boolean') continue
    verdicts.push({
      index: idx,
      id: idx,
      grounded: rec.grounded,
      reason: typeof rec.reason === 'string' ? rec.reason.trim() : '',
      evidence: typeof rec.evidence === 'string' ? rec.evidence.trim() : '',
    })
  }
  return { ok: true, verdicts }
}

/**
 * Deterministic fail-closed gate verdict.
 * @param {{ verified?: Finding[], rejected?: ClassifiedFinding[], unverified?: ClassifiedFinding[], finderErrors?: string[], verifierErrors?: string[] }} input
 * @returns {GateResult}
 */
export function computeGateVerdict(input) {
  const verified = Array.isArray(input?.verified) ? input.verified : []
  const rejected = Array.isArray(input?.rejected) ? input.rejected : []
  const unverified = Array.isArray(input?.unverified) ? input.unverified : []
  const finderErrors = Array.isArray(input?.finderErrors) ? input.finderErrors : []
  const verifierErrors = Array.isArray(input?.verifierErrors) ? input.verifierErrors : []

  /** @type {GateCounts} */
  const counts = {
    critical: 0,
    major: 0,
    minor: 0,
    nit: 0,
    total: 0,
    rejected: rejected.length,
    unverified: unverified.length,
    ungrounded: unverified.length,
    finderErrors: finderErrors.length,
    verifierErrors: verifierErrors.length,
  }
  for (const f of verified) {
    if (VALID_SEVERITIES.has(f.severity)) {
      counts[f.severity] += 1
      counts.total += 1
    }
  }
  /** @type {GateVerdict} */
  let verdict = 'PASS'
  if (finderErrors.length > 0 || verifierErrors.length > 0) verdict = 'ERROR'
  else if (counts.critical > 0) verdict = 'BLOCK'
  else if (counts.major > 0) verdict = 'REVISE'
  else if (unverified.length > 0) verdict = 'INCONCLUSIVE'

  return {
    verdict,
    counts,
    verified,
    rejected,
    unverified,
    ungrounded: unverified,
    finderErrors,
    verifierErrors,
  }
}

/** @param {string} s */
function isSubstantiveSnippet(s) {
  const norm = normalizeWs(s)
  if (norm.length < 8) return false
  const tokens = [...new Set(norm.match(/[A-Za-z_][A-Za-z0-9_]{1,}/g) || [])]
  const nonTrivial = tokens.filter((t) => t.length >= 3 && !TRIVIAL_TOKENS.has(t.toLowerCase()))
  const hasCodePunct = /[=()[\]{}.:+\-*/<>]/.test(norm)
  return (hasCodePunct && tokens.length >= 2) || nonTrivial.length >= 2
}

/**
 * Ensure evidence anchors to substantive verbatim content or file + >=2 non-trivial tokens inside `artifactsOrDiff`.
 * @param {string} evidence
 * @param {string} artifactsOrDiff
 * @param {string} [file]
 */
function hasEvidenceAnchor(evidence, artifactsOrDiff, file) {
  const ev = evidence.trim()
  const art = artifactsOrDiff.trim()
  if (!ev || !art) return false
  const normArt = normalizeWs(art)
  const normEv = normalizeWs(ev)
  if (isSubstantiveSnippet(normEv) && normArt.includes(normEv)) return true
  const snippets = [...ev.matchAll(/`([^`]{8,})`|"([^"]{8,})"|'([^']{8,})'/g)]
    .map((m) => normalizeWs(m[1] ?? m[2] ?? m[3] ?? ''))
    .filter(isSubstantiveSnippet)
  if (snippets.some((snip) => normArt.includes(snip))) return true
  const lines = ev.split(/\r?\n/).map(normalizeWs).filter(isSubstantiveSnippet)
  if (lines.some((line) => normArt.includes(line))) return true
  // File anchor alone is insufficient: require file match AND >=2 distinct non-trivial code tokens in artifact.
  const files = new Set()
  if (file) files.add(file.replace(/\\/g, '/'))
  for (const m of ev.matchAll(/(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?js|tsx?|py|json|ya?ml|md|rs|go|sql)\b/g)) files.add(m[0])
  const fileMatched = [...files].some((fp) => {
    const base = fp.split('/').pop() || fp
    return normArt.includes(fp) || (base.length >= 5 && normArt.includes(base))
  })
  if (!fileMatched) return false
  const stems = new Set([...files].map((fp) => (fp.split('/').pop() || fp).replace(/\.[^.]+$/, '')))
  const matchedTokens = [...new Set(ev.match(/[A-Za-z_][A-Za-z0-9_]{3,}/g) || [])]
    .filter((tok) => !TRIVIAL_TOKENS.has(tok.toLowerCase()) && !stems.has(tok) && normArt.includes(tok))
  return matchedTokens.length >= 2
}

/** @param {ReviewPacket} p */
const buildFinderPrompt = (p) => [
  'You are an independent read-only reviewer. Judge strictly from the sanitized artifact below.',
  'Every finding MUST include exact verbatim evidence from the artifact.',
  'Return your result by calling the `structured_output` tool with arguments matching `{ "findings": [{ "severity": "critical|major|minor|nit", "claim": "...", "evidence": "...", "file"?: "...", "line"?: 1 }] }`. Do NOT finish with a plain text answer.',
  `## Goal\n${p.goal || '(not provided)'}`,
  `## Rubric\n${p.rubric.length ? p.rubric.map((r, i) => `${i + 1}. ${r}`).join('\n') : '(none)'}`,
  `## Deterministic Checks\n${p.deterministicChecks.length ? p.deterministicChecks.map((c) => `- ${c}`).join('\n') : '(none)'}`,
  `## Artifacts / Diff\n${p.artifactsOrDiff || '(empty)'}`,
].join('\n\n')

/** @param {ReviewPacket} p @param {Finding[]} candidates */
const buildVerifierPrompt = (p, candidates) => [
  'You are a skeptical verifier. Attempt to FALSIFY each candidate finding against the exact artifact.',
  'Mark `grounded: true` ONLY if supported by verbatim evidence present in the artifact. Always provide a non-empty `reason`.',
  'Return your result by calling the `structured_output` tool with arguments matching `{ "verdicts": [{ "id": 0, "index": 0, "grounded": true, "reason": "...", "evidence": "..." }] }`. Do NOT finish with a plain text answer.',
  `## Artifacts / Diff\n${p.artifactsOrDiff || '(empty)'}`,
  `## Candidate Findings\n${JSON.stringify(candidates.map((f, id) => ({ id, index: id, ...f })), null, 2)}`,
].join('\n\n')

/**
 * Two-stage bias-stripped fail-closed blind review:
 * parallel finders -> falsifying verifier -> deterministic gate.
 * @param {unknown} payload
 * @param {(req: RunnerRequest) => Promise<unknown>} runner
 * @param {{ finders?: number, modelChoices?: Array<string | Record<string, unknown>> }} [options]
 */
export async function runBlindReview(payload, runner, { finders = 1, modelChoices = [] } = {}) {
  const packet = stripAuthorBias(payload)
  const finderCount = Math.max(1, Math.min(3, Math.trunc(Number(finders) || 1)))
  const choices = Array.isArray(modelChoices) ? modelChoices : []
  const finderPrompt = buildFinderPrompt(packet)
  const settled = await Promise.allSettled(
    Array.from({ length: finderCount }, (_, index) =>
      runner({
        role: 'finder',
        index,
        prompt: finderPrompt,
        modelHint: choices.length ? choices[index % choices.length] : undefined,
        outputSchema: FINDER_OUTPUT_SCHEMA,
      }),
    ),
  )

  /** @type {string[]} */
  const finderErrors = []
  /** @type {string[]} */
  const verifierErrors = []
  const seen = new Set()
  /** @type {Finding[]} */
  const candidates = []
  /** @type {ClassifiedFinding[]} */
  const rejected = []
  /** @type {ClassifiedFinding[]} */
  const unverified = []

  for (let i = 0; i < settled.length; i += 1) {
    const s = settled[i]
    if (s.status === 'rejected') {
      finderErrors.push(`finder[${i}]: ${s.reason instanceof Error ? s.reason.message : String(s.reason)}`)
      continue
    }
    const parsed = parseFindingsJson(s.value)
    if (!parsed.ok) {
      finderErrors.push(`finder[${i}]: ${parsed.error}`)
      continue
    }
    for (const f of parsed.findings) {
      const key = `${f.severity}|${f.file ?? ''}|${f.line ?? ''}|${normalizeWs(f.claim).toLowerCase()}`
      if (seen.has(key)) continue
      seen.add(key)
      if (!f.evidence) unverified.push({ ...f, reason: 'missing_evidence' })
      else candidates.push(f)
    }
  }

  /** @type {Finding[]} */
  const verified = []
  if (candidates.length > 0) {
    let rawVerdicts
    try {
      rawVerdicts = await runner({
        role: 'verifier',
        prompt: buildVerifierPrompt(packet, candidates),
        modelHint: choices.length > 1 ? choices[finderCount % choices.length] : choices[0],
        outputSchema: VERIFIER_OUTPUT_SCHEMA,
      })
    } catch (err) {
      verifierErrors.push(`verifier: ${err instanceof Error ? err.message : String(err)}`)
      for (const f of candidates) unverified.push({ ...f, reason: 'verifier_error' })
      rawVerdicts = undefined
    }

    if (rawVerdicts !== undefined) {
      const parsedVerdicts = parseVerifierVerdicts(rawVerdicts)
      if (!parsedVerdicts.ok) {
        verifierErrors.push(`verifier: ${parsedVerdicts.error}`)
        for (const f of candidates) unverified.push({ ...f, reason: 'verifier_parse_error' })
      } else {
        /** @type {Map<number, VerifierVerdict>} */
        const verdictMap = new Map()
        for (const v of parsedVerdicts.verdicts) verdictMap.set(v.index, v)
        for (let i = 0; i < candidates.length; i += 1) {
          const f = candidates[i]
          const v = verdictMap.get(i)
          if (!v) {
            unverified.push({ ...f, reason: 'verifier_omitted' })
          } else if (v.grounded === false) {
            if (v.reason) rejected.push({ ...f, reason: v.reason })
            else unverified.push({ ...f, reason: 'rejected_without_reason' })
          } else {
            const ev = v.evidence || f.evidence
            if (!ev) unverified.push({ ...f, reason: 'missing_evidence' })
            else if (!hasEvidenceAnchor(ev, packet.artifactsOrDiff, f.file)) {
              unverified.push({ ...f, evidence: ev, reason: 'evidence_not_in_artifact' })
            } else verified.push({ ...f, evidence: ev })
          }
        }
      }
    }
  }

  return {
    ...computeGateVerdict({ verified, rejected, unverified, finderErrors, verifierErrors }),
    packet,
    finderCount,
  }
}

/** @param {RunnerRequest['modelHint']} modelHint */
function toAgentOptions(modelHint) {
  if (!modelHint) return undefined
  if (typeof modelHint === 'object') return { ...modelHint }
  const t = String(modelHint).trim()
  if (!t) return undefined
  const slash = t.indexOf('/')
  return slash > 0 && slash < t.length - 1 ? { provider: t.slice(0, slash), model: t.slice(slash + 1) } : { model: t }
}

/** @template T @param {Promise<T>} promise @param {AbortSignal} signal @returns {Promise<T>} */
function raceWithSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(signal.reason ?? new Error('aborted')); return }
    const onAbort = () => reject(signal.reason ?? new Error('aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
    Promise.resolve(promise).then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

/**
 * Create a blind-review runner backed by DSH 0.3.0-rc.4 `ctx.subagents.startActivation`.
 * MUST use `provider: 'spawn'` (never `'acp'`) and a non-empty read-only `agentPreset`.
 * Races both startup and result against abort signal/timeout, pre-registers `childId`,
 * and guards `dispose()` with a bounded timeout.
 * @param {{ startActivation: (spec: Record<string, unknown>) => Promise<{ result: Promise<any>, childId?: string, agent?: { id?: string }, agentId?: string, dispose?: () => Promise<void> }> }} subagents
 * @param {unknown} parentAgent
 * @param {{
 *   provider?: string,
 *   agentPreset?: string,
 *   signal?: AbortSignal,
 *   reviewerModels?: Array<string | Record<string, unknown>>,
 *   timeoutMs?: number,
 *   onActivationStart?: (agentId: string) => void,
 *   onActivationEnd?: (agentId: string) => void,
 * }} [options]
 */
export function createDshSubagentRunner(
  subagents,
  parentAgent,
  { provider = 'spawn', agentPreset = '', signal, reviewerModels = [], timeoutMs = 60_000, onActivationStart, onActivationEnd } = {},
) {
  if (provider === 'acp') {
    throw new Error("Blind review requires provider 'spawn'; 'acp' rejects agentOptions/agentPreset/outputSchema/maxDepth")
  }
  const preset = typeof agentPreset === 'string' ? agentPreset.trim() : ''
  if (!preset) {
    throw new Error('Blind review requires a non-empty read-only agentPreset')
  }
  const clampedTimeout = Number.isFinite(Number(timeoutMs))
    ? Math.max(1000, Math.min(300_000, Math.trunc(Number(timeoutMs))))
    : 60_000
  let callIndex = 0
  /** @param {RunnerRequest} req */
  return async function dshSubagentRunner(req) {
    const idx = callIndex++
    const agentOptions = toAgentOptions(req.modelHint ?? (reviewerModels.length ? reviewerModels[idx % reviewerModels.length] : undefined))
    const ac = new AbortController()
    let timedOut = false
    const onParentAbort = () => {
      ac.abort(signal?.reason ?? new Error('parent signal aborted'))
    }
    if (signal) {
      if (signal.aborted) onParentAbort()
      else signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => {
      timedOut = true
      const err = new Error(`Blind review subagent timed out after ${clampedTimeout}ms`)
      err.name = 'TimeoutError'
      ac.abort(err)
    }, clampedTimeout)
    timer.unref?.()

    const preChildId = randomUUID()
    const trackedIds = new Set([preChildId])
    let activation = null
    try {
      if (ac.signal.aborted) {
        throw ac.signal.reason ?? new Error('aborted')
      }
      onActivationStart?.(preChildId)
      /** @type {Record<string, unknown>} */
      const spec = {
        provider,
        childId: preChildId,
        label: `steward-blind-review:${req.role}`,
        signal: ac.signal,
        delivery: 'caller',
        prompt: [{ type: 'text', text: req.prompt }],
        parent: parentAgent,
        maxDepth: 1,
        outputSchema: req.outputSchema,
        agentPreset: preset,
        ...(agentOptions ? { agentOptions } : {}),
      }
      const activationPromise = Promise.resolve().then(() => subagents.startActivation(spec))
      activationPromise.then(
        (late) => {
          if (ac.signal.aborted && late?.dispose) {
            Promise.resolve().then(() => late.dispose()).catch(() => {})
          }
        },
        () => {},
      )
      activation = await raceWithSignal(activationPromise, ac.signal)
      const returnedId = typeof activation?.childId === 'string' && activation.childId
        ? activation.childId
        : typeof activation?.agentId === 'string' && activation.agentId
          ? activation.agentId
          : typeof activation?.agent?.id === 'string' ? activation.agent.id : ''
      if (returnedId && !trackedIds.has(returnedId)) {
        trackedIds.add(returnedId)
        onActivationStart?.(returnedId)
      }
      const res = await raceWithSignal(Promise.resolve(activation.result), ac.signal)
      if (res?.stopReason !== 'completed') {
        throw new Error(`Blind review subagent stopped with '${String(res?.stopReason ?? 'unknown')}'${res?.diagnostic ? `: ${res.diagnostic}` : ''}`)
      }
      if (res?.structured !== undefined) return res.structured
      if (Array.isArray(res?.output)) {
        return res.output.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
      }
      return ''
    } catch (err) {
      if (timedOut && !(err && typeof err === 'object' && /** @type {any} */ (err).name === 'TimeoutError')) {
        const te = new Error(`Blind review subagent timed out after ${clampedTimeout}ms`)
        te.name = 'TimeoutError'
        throw te
      }
      throw err
    } finally {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onParentAbort)
      for (const id of trackedIds) onActivationEnd?.(id)
      if (activation?.dispose) {
        const disposeLimit = Math.min(2000, clampedTimeout)
        let dt = null
        try {
          await Promise.race([
            Promise.resolve().then(() => activation.dispose()),
            new Promise((resolve) => {
              dt = setTimeout(resolve, disposeLimit)
              dt.unref?.()
            }),
          ])
        } catch { /* ignore cleanup error */ } finally {
          if (dt) clearTimeout(dt)
        }
      }
    }
  }
}
