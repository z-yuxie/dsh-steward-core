import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  stripAuthorBias,
  inferModelFamily,
  parseFindingsJson,
  parseVerifierVerdicts,
  computeGateVerdict,
  runBlindReview,
  createDshSubagentRunner,
} from '../src/blind-review.js'
import { StewardStore } from '../src/store.js'
import * as plugin from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const CLI_PATH = path.resolve(__dirname, '../src/cli.js')

function makeTempDir(prefix = 'steward-plugin-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createMockCordisCtx() {
  const events = new Map()
  const sections = new Map()
  const contexts = new Map()
  const tools = new Map()
  const services = new Map()
  const effects = []
  const logs = []
  const disposeOrder = []

  const ctx = {
    logger: {
      warn: (...args) => logs.push(args.join(' ')),
      info: (...args) => logs.push(args.join(' ')),
    },
    get: (key) => services.get(key),
    effect(fn) {
      const gen = fn()
      const cleanups = []
      let step = gen.next()
      while (!step.done) {
        if (typeof step.value === 'function') cleanups.push(step.value)
        step = gen.next()
      }
      effects.push(cleanups)
    },
    systemPrompt: {
      section(def) {
        sections.set(def.name, def)
        return () => {
          disposeOrder.push(`section:${def.name}`)
          sections.delete(def.name)
        }
      },
      context(def) {
        contexts.set(def.name, def)
        return () => {
          disposeOrder.push(`context:${def.name}`)
          contexts.delete(def.name)
        }
      },
    },
    on(eventName, handler) {
      if (!events.has(eventName)) events.set(eventName, [])
      events.get(eventName).push(handler)
      return () => {
        disposeOrder.push(`event:${eventName}`)
        const list = events.get(eventName)
        if (!list) return
        const idx = list.indexOf(handler)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => {
          disposeOrder.push(`tool:${def.name}`)
          tools.delete(def.name)
        }
      },
    },
    setService: (k, v) => services.set(k, v),
    getSections: () => sections,
    getContexts: () => contexts,
    getTools: () => tools,
    getEvents: () => events,
    getLogs: () => logs,
    getDisposeOrder: () => disposeOrder,
    async runWaterfall(eventName, payload, baseDecision) {
      const handlers = [...(events.get(eventName) || [])]
      let idx = 0
      const next = async () => {
        if (idx >= handlers.length) return baseDecision
        const fn = handlers[idx++]
        return fn(payload, next)
      }
      return next()
    },
    emit(eventName, ...args) {
      for (const fn of [...(events.get(eventName) || [])]) fn(...args)
    },
    async dispose() {
      for (const cleanups of effects.splice(0).reverse()) {
        for (const fn of cleanups.reverse()) await fn()
      }
    },
  }
  return ctx
}

test('stripAuthorBias physically removes CoT, think/reasoning tags, fences, escaped unclosed, indented fences, and JSON CoT keys', () => {
  const dirty = {
    goal: 'Fix bug <THINK mode="deep">secret reasoning\nline2</THINK> cleanly',
    rubric: [
      'Security <thinking><thinking>nested</thinking>outer</thinking>',
      '```reasoning\nauthor internal monologue\n```\nCheck bounds',
      '  ```reasoning\n  SECRET_INDENTED\n  ```\nKeep line',
    ],
    artifactsOrDiff: [
      '+++ b/src/app.js',
      '+const ok = true',
      '~~~THINKING\nhidden chain of thought\n~~~',
      '&lt;reasoning&gt;escaped cot&lt;/reasoning&gt;',
      '&lt;think&gt;SECRET_UNCLOSED_ESCAPED',
    ].join('\n'),
    deterministicChecks: ['npm test <reasoning>easy pass</reasoning>'],
    rawTranscript: 'SHOULD BE DROPPED',
    authorCoT: 'SHOULD BE DROPPED',
    selfDefense: 'I am definitely right',
    messages: [{ role: 'assistant', content: 'hidden' }],
    reasoning: 'hidden reasoning field',
    extraUnknown: 'nope',
  }

  const clean = stripAuthorBias(dirty)
  assert.deepEqual(Object.keys(clean).sort(), ['artifactsOrDiff', 'deterministicChecks', 'goal', 'rubric'])
  assert.equal(clean.goal, 'Fix bug  cleanly')
  assert.deepEqual(clean.rubric, ['Security', 'Check bounds', 'Keep line'])
  assert.ok(clean.artifactsOrDiff.includes('const ok = true'))
  assert.ok(!clean.artifactsOrDiff.includes('hidden chain of thought'))
  assert.ok(!clean.artifactsOrDiff.includes('escaped cot'))
  assert.ok(!clean.artifactsOrDiff.includes('SECRET_UNCLOSED_ESCAPED'))
  assert.deepEqual(clean.deterministicChecks, ['npm test'])
  const dumped = JSON.stringify(clean)
  assert.ok(!dumped.includes('SHOULD BE DROPPED'))
  assert.ok(!dumped.includes('definitely right'))
  assert.ok(!dumped.includes('SECRET_INDENTED'))

  const jsonArtifact = stripAuthorBias({
    goal: 'Check JSON',
    artifactsOrDiff: JSON.stringify({
      patch: '+const ok = true',
      authorCoT: 'SECRET_JSON_COT',
      rawTranscript: 'SECRET_JSON_TRANSCRIPT',
      nested: { messages: ['SECRET_NESTED_MSG'], keep: 'visible' },
    }),
  })
  assert.ok(jsonArtifact.artifactsOrDiff.includes('+const ok = true'))
  assert.ok(jsonArtifact.artifactsOrDiff.includes('visible'))
  assert.ok(!jsonArtifact.artifactsOrDiff.includes('SECRET_JSON_COT'))
  assert.ok(!jsonArtifact.artifactsOrDiff.includes('SECRET_JSON_TRANSCRIPT'))
  assert.ok(!jsonArtifact.artifactsOrDiff.includes('SECRET_NESTED_MSG'))
})

test('inferModelFamily classifies major model families and falls back to lowercase provider', () => {
  assert.equal(inferModelFamily('anthropic', 'claude-sonnet-4'), 'anthropic')
  assert.equal(inferModelFamily('openrouter', 'anthropic/claude-3.5-sonnet'), 'anthropic')
  assert.equal(inferModelFamily('openai', 'gpt-5'), 'openai')
  assert.equal(inferModelFamily('openai', 'o3-mini'), 'openai')
  assert.equal(inferModelFamily('openai', 'o1-preview'), 'openai')
  assert.equal(inferModelFamily('openai', 'o4-mini'), 'openai')
  assert.equal(inferModelFamily('google', 'gemini-2.5-pro'), 'google')
  assert.equal(inferModelFamily('deepseek', 'deepseek-reasoner'), 'deepseek')
  assert.equal(inferModelFamily('alibaba', 'qwen2.5-coder'), 'qwen')
  assert.equal(inferModelFamily('zhipu', 'glm-4.5'), 'zhipu')
  assert.equal(inferModelFamily('moonshot', 'kimi-k2'), 'moonshot')
  assert.equal(inferModelFamily('xai', 'grok-3'), 'xai')
  assert.equal(inferModelFamily('meta', 'llama-4'), 'meta')
  assert.equal(inferModelFamily('CustomHost', 'mystery-v1'), 'customhost')
})

test('parseFindingsJson and parseVerifierVerdicts fail closed on invalid JSON or missing arrays', () => {
  const raw = 'Review output:\n```json\n' + JSON.stringify({
    findings: [
      { severity: 'CRITICAL', claim: 'SQL injection', evidence: 'SELECT * FROM users WHERE id= + id', file: 'src/db.js', line: 12 },
      { severity: 'major', claim: 'Missing evidence preserved as unverified' },
    ],
  }) + '\n```'
  const parsed = parseFindingsJson(raw)
  assert.equal(parsed.ok, true)
  assert.equal(parsed.findings.length, 2)
  assert.equal(parsed.findings[0].severity, 'critical')
  assert.equal(parsed.findings[0].file, 'src/db.js')
  assert.equal(parsed.findings[0].line, 12)
  assert.equal(parsed.findings[1].severity, 'major')
  assert.equal(parsed.findings[1].evidence, '')

  assert.equal(parseFindingsJson({ findings: [{ severity: 'bogus', claim: 'Invalid severity', evidence: 'x' }] }).ok, false)
  assert.equal(parseFindingsJson({ findings: [{ severity: 'minor', claim: '', evidence: 'empty claim' }] }).ok, false)
  assert.equal(parseFindingsJson({ findings: ['not-an-object'] }).ok, false)
  assert.equal(parseFindingsJson('not json at all').ok, false)
  assert.equal(parseFindingsJson('[]').ok, false)
  assert.equal(parseFindingsJson('{"other":[]}').ok, false)

  const vp = parseVerifierVerdicts({
    verdicts: [
      { id: 0, grounded: true, reason: 'Exact match' },
      { index: 1, grounded: false, reason: 'Not in diff' },
      { id: 2, grounded: 'yes', reason: 'invalid bool skipped' },
    ],
  })
  assert.equal(vp.ok, true)
  assert.equal(vp.verdicts.length, 2)
  assert.equal(vp.verdicts[0].index, 0)
  assert.equal(vp.verdicts[1].index, 1)
  assert.equal(vp.verdicts[1].grounded, false)

  assert.equal(parseVerifierVerdicts('garbage').ok, false)
  assert.equal(parseVerifierVerdicts('{}').ok, false)
})

test('computeGateVerdict enforces fail-closed ERROR / BLOCK / REVISE / INCONCLUSIVE / PASS precedence', () => {
  assert.equal(computeGateVerdict({
    verified: [{ severity: 'critical', claim: 'c', evidence: 'e' }],
    finderErrors: ['finder[0]: timeout'],
  }).verdict, 'ERROR')

  assert.equal(computeGateVerdict({
    verifierErrors: ['verifier: parse failed'],
  }).verdict, 'ERROR')

  const block = computeGateVerdict({
    verified: [{ severity: 'critical', claim: 'c', evidence: 'e' }, { severity: 'nit', claim: 'n', evidence: 'e' }],
  })
  assert.equal(block.verdict, 'BLOCK')
  assert.equal(block.counts.critical, 1)

  const revise = computeGateVerdict({
    verified: [{ severity: 'major', claim: 'm', evidence: 'e' }],
    unverified: [{ severity: 'critical', claim: 'u', evidence: '', reason: 'missing_evidence' }],
  })
  assert.equal(revise.verdict, 'REVISE')
  assert.equal(revise.counts.unverified, 1)

  const inconclusive = computeGateVerdict({
    verified: [{ severity: 'minor', claim: 'm', evidence: 'e' }],
    unverified: [{ severity: 'critical', claim: 'u', evidence: 'x', reason: 'evidence_not_in_artifact' }],
  })
  assert.equal(inconclusive.verdict, 'INCONCLUSIVE')

  const pass = computeGateVerdict({
    verified: [{ severity: 'minor', claim: 'm', evidence: 'e' }],
    rejected: [{ severity: 'critical', claim: 'r', evidence: 'e', reason: 'explicitly refuted' }],
    unverified: [],
    finderErrors: [],
    verifierErrors: [],
  })
  assert.equal(pass.verdict, 'PASS')
  assert.equal(pass.counts.rejected, 1)
})

test('runBlindReview fails closed to INCONCLUSIVE for unanchored pseudo-evidence (never PASS!)', async () => {
  const res = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+++ b/src/app.js\n+const value = true' },
    async (req) => {
      if (req.role === 'finder') {
        return {
          findings: [
            { severity: 'critical', claim: 'Fake 1', evidence: 'true', file: 'src/app.js' },
            { severity: 'critical', claim: 'Fake 2', evidence: '`const`', file: 'src/app.js' },
            { severity: 'critical', claim: 'Fake 3', evidence: 'src/app.js value', file: 'src/app.js' },
          ],
        }
      }
      return {
        verdicts: [
          { id: 0, grounded: true, reason: 'claimed match' },
          { id: 1, grounded: true, reason: 'claimed match' },
          { id: 2, grounded: true, reason: 'claimed match' },
        ],
      }
    },
  )
  assert.equal(res.verdict, 'INCONCLUSIVE')
  assert.equal(res.verified.length, 0)
  assert.equal(res.rejected.length, 0)
  assert.equal(res.unverified.length, 3)
  assert.equal(res.ungrounded.length, 3)
  assert.ok(res.unverified.every((u) => u.reason === 'evidence_not_in_artifact'))
})

test('runBlindReview returns PASS only when verifier explicitly falsifies findings with non-empty reasons', async () => {
  const res = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+++ b/src/app.js\n+const value = true' },
    async (req) => {
      if (req.role === 'finder') {
        return {
          findings: [{ severity: 'critical', claim: 'False alarm', evidence: 'const value = true', file: 'src/app.js' }],
        }
      }
      return { verdicts: [{ id: 0, grounded: false, reason: 'Safe constant declaration' }] }
    },
  )
  assert.equal(res.verdict, 'PASS')
  assert.equal(res.rejected.length, 1)
  assert.equal(res.unverified.length, 0)
  assert.equal(res.verified.length, 0)

  // Missing reason on grounded:false MUST become unverified -> INCONCLUSIVE
  const noReason = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+++ b/src/app.js\n+const value = true' },
    async (req) => req.role === 'finder'
      ? { findings: [{ severity: 'critical', claim: 'Alarm', evidence: 'const value = true' }] }
      : { verdicts: [{ id: 0, grounded: false, reason: '' }] },
  )
  assert.equal(noReason.verdict, 'INCONCLUSIVE')
  assert.equal(noReason.unverified[0].reason, 'rejected_without_reason')

  // Omitted finding index MUST become unverified -> INCONCLUSIVE
  const omitted = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+++ b/src/app.js\n+const value = true' },
    async (req) => req.role === 'finder'
      ? { findings: [{ severity: 'critical', claim: 'Alarm', evidence: 'const value = true' }] }
      : { verdicts: [] },
  )
  assert.equal(omitted.verdict, 'INCONCLUSIVE')
  assert.equal(omitted.unverified[0].reason, 'verifier_omitted')
})

test('runBlindReview returns ERROR on partial finder failure, unparseable finder, or verifier failure', async () => {
  const partialFail = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+const a = 1' },
    async (req) => {
      if (req.role === 'finder' && req.index === 0) return { findings: [] }
      throw new Error('finder 1 crashed')
    },
    { finders: 2 },
  )
  assert.equal(partialFail.verdict, 'ERROR')
  assert.equal(partialFail.finderErrors.length, 1)

  const badFinderJson = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+const a = 1' },
    async () => 'not valid json',
  )
  assert.equal(badFinderJson.verdict, 'ERROR')
  assert.equal(badFinderJson.finderErrors.length, 1)

  const badVerifier = await runBlindReview(
    { goal: 'Audit', artifactsOrDiff: '+const dbQuery = runSql(input)' },
    async (req) => req.role === 'finder'
      ? { findings: [{ severity: 'critical', claim: 'Check SQL', evidence: 'const dbQuery = runSql(input)' }] }
      : 'broken verifier output',
  )
  assert.equal(badVerifier.verdict, 'ERROR')
  assert.equal(badVerifier.verifierErrors.length, 1)
  assert.equal(badVerifier.unverified.length, 1)
})

test('runBlindReview classifies verified, rejected, and unverified findings with parallel finders', async () => {
  const seenPrompts = []
  const diff = [
    '+++ b/src/auth.js',
    '+const query = "SELECT * FROM users WHERE name = " + userInput',
    '+return db.exec(query)',
  ].join('\n')

  const result = await runBlindReview(
    {
      goal: 'Audit auth patch',
      authorCoT: 'SUPER_SECRET_COT_MARKER',
      artifactsOrDiff: diff,
      rubric: ['Injection safety'],
      deterministicChecks: ['node --test'],
    },
    async (req) => {
      seenPrompts.push(req)
      if (req.role === 'finder' && req.index === 0) {
        return {
          findings: [
            { severity: 'critical', claim: 'SQL injection via concatenation', evidence: 'SELECT * FROM users WHERE name = " + userInput', file: 'src/auth.js', line: 2 },
            { severity: 'critical', claim: 'Hallucinated secret leak', evidence: 'hardcoded AWS_SECRET_KEY in config', file: 'src/auth.js', line: 99 },
            { severity: 'major', claim: 'Evidence-free claim', evidence: '' },
          ],
        }
      }
      if (req.role === 'finder' && req.index === 1) {
        return JSON.stringify({
          findings: [
            { severity: 'minor', claim: 'Verifier will reject', evidence: 'return db.exec(query)' },
            { severity: 'critical', claim: 'SQL injection via concatenation', evidence: 'SELECT * FROM users WHERE name = " + userInput', file: 'src/auth.js', line: 2 },
          ],
        })
      }
      if (req.role === 'verifier') {
        return {
          verdicts: [
            { id: 0, grounded: true, reason: 'Matches diff line 2' },
            { id: 1, grounded: true, reason: 'False positive' },
            { id: 2, grounded: false, reason: 'Refuted by context' },
          ],
        }
      }
      throw new Error(`Unexpected role: ${req.role}`)
    },
    { finders: 2, modelChoices: ['anthropic/claude', 'openai/gpt-5'] },
  )

  assert.ok(seenPrompts.every((r) => !r.prompt.includes('SUPER_SECRET_COT_MARKER')))
  assert.equal(result.verdict, 'BLOCK')
  assert.equal(result.verified.length, 1)
  assert.equal(result.verified[0].claim, 'SQL injection via concatenation')
  assert.equal(result.rejected.length, 1)
  assert.equal(result.rejected[0].reason, 'Refuted by context')
  assert.equal(result.unverified.length, 2)
  assert.deepEqual(result.unverified.map((u) => u.reason).sort(), ['evidence_not_in_artifact', 'missing_evidence'])
})

test('createDshSubagentRunner enforces provider=spawn, non-empty agentPreset, stopReason===completed, and disposes activations', async () => {
  assert.throws(
    () => createDshSubagentRunner({ startActivation: async () => { throw new Error('unused') } }, {}, { provider: 'acp', agentPreset: 'ro' }),
    /acp/,
  )
  assert.throws(
    () => createDshSubagentRunner({ startActivation: async () => { throw new Error('unused') } }, {}, { provider: 'spawn' }),
    /agentPreset/,
  )

  const specs = []
  let disposed = 0
  const events = []
  const runner = createDshSubagentRunner(
    {
      async startActivation(spec) {
        specs.push(spec)
        return {
          childId: 'child-1',
          name: 'steward-blind-review:finder',
          result: Promise.resolve({ structured: { findings: [] }, output: [], stopReason: 'completed' }),
          async dispose() { disposed += 1 },
        }
      },
    },
    { id: 'parent-1' },
    {
      agentPreset: 'steward-blind-reviewer',
      reviewerModels: ['google/gemini-2.5-pro'],
      onActivationStart: (id) => events.push(`start:${id}`),
      onActivationEnd: (id) => events.push(`end:${id}`),
    },
  )

  const out = await runner({ role: 'finder', prompt: 'check diff', outputSchema: { type: 'object' } })
  assert.deepEqual(out, { findings: [] })
  assert.equal(disposed, 1)
  assert.ok(events.includes('start:child-1'))
  assert.ok(events.includes('end:child-1'))
  assert.ok(events.includes(`start:${specs[0].childId}`))
  assert.ok(events.includes(`end:${specs[0].childId}`))
  assert.equal(specs[0].provider, 'spawn')
  assert.equal(specs[0].delivery, 'caller')
  assert.equal(specs[0].maxDepth, 1)
  assert.equal(specs[0].agentPreset, 'steward-blind-reviewer')
  assert.deepEqual(specs[0].agentOptions, { provider: 'google', model: 'gemini-2.5-pro' })

  let errDisposed = 0
  const failingRunner = createDshSubagentRunner(
    {
      async startActivation() {
        return {
          result: Promise.resolve({ output: [], stopReason: 'error', diagnostic: 'upstream timeout' }),
          async dispose() { errDisposed += 1 },
        }
      },
    },
    { id: 'parent-2' },
    { agentPreset: 'steward-blind-reviewer' },
  )
  await assert.rejects(() => failingRunner({ role: 'finder', prompt: 'check', outputSchema: { type: 'object' } }), /error.*upstream timeout/)
  assert.equal(errDisposed, 1)
})

test('Host plugin entry: safe defaults, scope boundary, cross-family gating, preset check, LIFO dispose', async () => {
  assert.equal(plugin.name, 'steward-core')
  assert.deepEqual(plugin.inject, ['agents', 'systemPrompt', 'tools'])
  assert.equal('default' in plugin, false)

  const tmp = makeTempDir()
  const dbPath = path.join(tmp, 'memory.db')
  const ctx = createMockCordisCtx()
  const agentA = { id: 'agent-a', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }
  plugin.apply(ctx, { dbPath })

  try {
    assert.equal(ctx.getSections().has('steward-core:skeleton'), true)
    assert.equal(ctx.getContexts().has('steward-core:recall'), false)
    assert.equal(ctx.getTools().size, 6)
    for (const tool of ctx.getTools().values()) assert.equal(tool.deferLoading, true)

    assert.equal(ctx.getSections().get('steward-core:skeleton').text({ agent: agentA }), '')

    // Foreground tools/result pitfall capture was intentionally removed in v0.2.1
    ctx.emit('tools/result', { name: 'bash', callId: 'c1', agent: agentA, arguments: { command: 'node bad.js' } }, { isError: true, error: { message: 'boom' }, content: [] })
    const pendingDefault = JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'pending'], { encoding: 'utf8' }))
    assert.equal(pendingDefault.count, 0)

    // Tool schemas omit unsupported minimum/maximum AND disallow model self-waiver allowSameFamily
    assert.equal('minimum' in ctx.getTools().get('steward_search').parameters.properties.topK, false)
    assert.equal('maximum' in ctx.getTools().get('steward_search').parameters.properties.topK, false)
    assert.equal('minimum' in ctx.getTools().get('steward_blind_review').parameters.properties.finders, false)
    assert.equal('maximum' in ctx.getTools().get('steward_blind_review').parameters.properties.finders, false)
    assert.equal('allowSameFamily' in ctx.getTools().get('steward_blind_review').parameters.properties, false)

    // steward_propose rejects status:'active', 'global', and cross-scope writes
    const propose = ctx.getTools().get('steward_propose')
    await assert.rejects(() => propose.execute({ kind: 'rule', title: 'Bad', content: 'No', status: 'active' }, { agent: agentA }), /candidate/)
    const crossWrite = await propose.execute({ kind: 'rule', title: 'X', content: 'Y', scope: 'other-project' }, { agent: agentA })
    assert.equal(crossWrite.denied, true)
    const globalWrite = await propose.execute({ kind: 'rule', title: 'G', content: 'No global write', scope: 'global' }, { agent: agentA })
    assert.equal(globalWrite.denied, true)

    const proposed = await propose.execute({ kind: 'rule', title: 'Use WAL mode', content: 'Always enable SQLite WAL journal mode', tags: ['sqlite', 'wal'] }, { agent: agentA })
    assert.equal(proposed.entry.status, 'candidate')
    assert.equal(proposed.entry.scope, 'session:agent-a')

    execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', proposed.entry.id], { encoding: 'utf8' })

    // Re-proposing identical active entry MUST NOT downgrade status or mutate metadata
    const reProposed = await propose.execute({
      kind: 'fact',
      title: 'Use WAL mode',
      content: 'Always enable SQLite WAL journal mode',
      tags: ['tampered'],
    }, { agent: agentA })
    assert.equal(reProposed.deduplicated, true)
    assert.equal(reProposed.skippedMutation, true)
    assert.equal(reProposed.rejectedDowngrade, true)
    assert.equal(reProposed.entry.status, 'active')
    assert.equal(reProposed.entry.kind, 'rule')
    assert.equal(reProposed.entry.embedding, null)

    // steward_load and steward_search return plain JSON and enforce scope boundaries
    const loaded = await ctx.getTools().get('steward_load').execute({ id: proposed.entry.id }, { agent: agentA })
    assert.equal(loaded.found, true)
    assert.equal(loaded.entry.embedding, null)
    const searched = await ctx.getTools().get('steward_search').execute({ query: 'SQLite WAL mode' }, { agent: agentA })
    assert.ok(searched.results.length >= 1)
    assert.ok(searched.results.every((r) => !(r.entry.embedding instanceof Float32Array)))

    // packet_only when subagents unavailable
    const br = await ctx.getTools().get('steward_blind_review').execute({
      goal: 'Check diff <think>secret</think>',
      artifactsOrDiff: '+const x = 1',
      authorCoT: 'LEAK',
    })
    assert.equal(br.mode, 'packet_only')
    assert.equal(br.verdict, 'UNREVIEWED')

    // Missing registered read-only preset fails closed with ERROR
    ctx.setService('subagents', {
      async startActivation() {
        return {
          childId: 'child-noop',
          name: 'steward-blind-review:finder',
          result: Promise.resolve({ structured: { findings: [] }, output: [], stopReason: 'completed' }),
          async dispose() {},
        }
      },
    })
    ctx.setService('agentPresets', { has: async () => false })
    const brNoPreset = await ctx.getTools().get('steward_blind_review').execute(
      { goal: 'Check diff', artifactsOrDiff: '+const x = 1' },
      { agent: agentA },
    )
    assert.equal(brNoPreset.verdict, 'ERROR')

    // Registered preset, NO cross-family model configured -> INCONCLUSIVE EVEN IF caller passes allowSameFamily: true
    ctx.setService('agentPresets', { has: async (id) => id === 'steward-blind-reviewer' })
    const brNoCross = await ctx.getTools().get('steward_blind_review').execute(
      { goal: 'Check diff', artifactsOrDiff: '+const x = 1', allowSameFamily: true },
      { agent: agentA },
    )
    assert.equal(brNoCross.verdict, 'INCONCLUSIVE')
    assert.equal(brNoCross.crossFamily, false)

    await ctx.dispose()
    const order = ctx.getDisposeOrder()
    assert.equal(order[0], 'tool:steward_curate')
    assert.equal(order[1], 'tool:steward_verify_recall')
    assert.equal(order[2], 'tool:steward_blind_review')
    assert.ok(order.includes('section:steward-core:skeleton'))
    assert.equal(ctx.getTools().size, 0)
    assert.equal(ctx.getSections().size, 0)
    await ctx.dispose()
  } finally {
    await ctx.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Host plugin entry: host-configured allowSameFamilyAdvisory returns ADVISORY_PASS (never PASS)', async () => {
  const tmp = makeTempDir()
  const dbPath = path.join(tmp, 'adv.db')
  const ctx = createMockCordisCtx()
  const agentA = { id: 'agent-adv', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }
  ctx.setService('agentPresets', { has: async (id) => id === 'steward-blind-reviewer' })
  ctx.setService('subagents', {
    async startActivation() {
      return {
        childId: 'child-adv',
        name: 'steward-blind-review:finder',
        result: Promise.resolve({ structured: { findings: [] }, output: [], stopReason: 'completed' }),
        async dispose() {},
      }
    },
  })
  plugin.apply(ctx, { dbPath, allowSameFamilyAdvisory: true })
  try {
    const res = await ctx.getTools().get('steward_blind_review').execute(
      { goal: 'Check diff', artifactsOrDiff: '+const x = 1' },
      { agent: agentA },
    )
    assert.equal(res.verdict, 'ADVISORY_PASS')
    assert.equal(res.crossFamily, false)
    assert.equal(res.advisoryOnly, true)
  } finally {
    await ctx.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Host plugin entry: cross-family reviewerModels + allowedModels allowlist', async () => {
  const tmp = makeTempDir()
  const dbPath = path.join(tmp, 'cf.db')
  const ctx = createMockCordisCtx()
  const seenSpecs = []
  ctx.setService('agentPresets', { list: async () => [{ id: 'steward-blind-reviewer' }] })
  ctx.setService('subagents', {
    async startActivation(spec) {
      seenSpecs.push(spec)
      return {
        childId: 'child-cf',
        name: 'steward-blind-review:finder',
        result: Promise.resolve({ structured: { findings: [] }, output: [], stopReason: 'completed' }),
        async dispose() {},
      }
    },
  })
  plugin.apply(ctx, {
    dbPath,
    reviewerModels: ['deepseek/deepseek-reasoner', 'anthropic/claude-sonnet-4', 'openai/gpt-5'],
    allowedModels: ['deepseek/deepseek-reasoner', 'anthropic/claude-sonnet-4'],
  })
  try {
    const parent = { id: 'p-cf', model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) } }
    const res = await ctx.getTools().get('steward_blind_review').execute(
      { goal: 'Audit', artifactsOrDiff: '+export const ok = 1' },
      { agent: parent },
    )
    assert.equal(res.verdict, 'PASS')
    assert.equal(res.crossFamily, true)
    assert.equal(res.advisoryOnly, false)
    assert.equal(res.parentFamily, 'deepseek')
    assert.deepEqual(seenSpecs[0].agentOptions, { provider: 'anthropic', model: 'claude-sonnet-4' })
    assert.equal(seenSpecs[0].agentPreset, 'steward-blind-reviewer')
  } finally {
    await ctx.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI end-to-end: approve enforces --require-eval binding and forbids resurrecting archived/superseded', () => {
  const tmp = makeTempDir('steward-cli-test-')
  const dbPath = path.join(tmp, 'cli.db')
  const skillDir = path.join(tmp, 'skills', 'demo-skill')
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: demo-skill\ndescription: Demo skill for CLI testing\ntags: [demo, sqlite]\n---\n# Demo Skill\nAlways run WAL checkpoint before backup.\n',
  )
  const rawReviewPath = path.join(tmp, 'raw-review.json')
  fs.writeFileSync(rawReviewPath, JSON.stringify({
    goal: 'Verify CLI <think>hidden</think>',
    artifactsOrDiff: '+export const ok = true\n```thinking\nsecret\n```',
    authorCoT: 'MUST_DROP',
    rawTranscript: 'MUST_DROP',
  }))

  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }))

  try {
    runCli('import-skills', path.join(tmp, 'skills'), '--scope', 'global', '--status', 'candidate')
    const digest = runCli('add-digest', '--scope', 'global', '--period', '2026-W51', '--summary', 'Adopted steward-core v0.2')
    assert.equal(digest.period, '2026-W51')

    const pending = runCli('pending')
    assert.ok(pending.count >= 1)
    const entry = pending.entries[0]

    const unboundEval = path.join(tmp, 'eval-unbound.json')
    fs.writeFileSync(unboundEval, JSON.stringify({ passed: true, candidateScore: 0.9, baselineScore: 0.8 }))
    const wrongIdEval = path.join(tmp, 'eval-wrong-id.json')
    fs.writeFileSync(wrongIdEval, JSON.stringify({ entryId: 'wrong-id', passed: true }))
    const failEval = path.join(tmp, 'eval-fail.json')
    fs.writeFileSync(failEval, JSON.stringify({ entryId: entry.id, passed: false, candidateScore: 0.4, baselineScore: 0.8 }))
    const boundPassEval = path.join(tmp, 'eval-pass.json')
    fs.writeFileSync(boundPassEval, JSON.stringify({ entryId: entry.id, sha256: entry.sha256, passed: true, candidateScore: 0.9, baselineScore: 0.8 }))

    // --require-eval without --eval fails
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', entry.id, '--require-eval'], { stdio: 'pipe' }))
    // --require-eval with unbound eval fails
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', entry.id, '--eval', unboundEval, '--require-eval'], { stdio: 'pipe' }))
    // mismatched entryId fails
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', entry.id, '--eval', wrongIdEval], { stdio: 'pipe' }))
    // passed: false fails
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', entry.id, '--eval', failEval], { stdio: 'pipe' }))

    // Bound passing eval approves
    const approved = runCli('approve', entry.id, '--eval', boundPassEval, '--require-eval')
    assert.equal(approved.status, 'active')

    // Supersede old entry; trying to resurrect superseded MUST fail even with --force
    const sup = runCli('supersede', entry.id, '--kind', 'rule', '--title', 'Updated WAL rule', '--content', 'Run checkpoint and verify quick_check')
    assert.equal(sup.newEntry.status, 'active')
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', entry.id, '--force'], { stdio: 'pipe' }))

    // Reject archives candidate; trying to resurrect archived MUST fail even with --force
    const extraDir = path.join(tmp, 'skills', 'reject-skill')
    fs.mkdirSync(extraDir, { recursive: true })
    fs.writeFileSync(path.join(extraDir, 'SKILL.md'), '---\nname: reject-skill\ndescription: Temp\n---\n# Temp\nDiscard me.\n')
    runCli('import-skills', extraDir, '--scope', 'global', '--status', 'candidate')
    const pend2 = runCli('pending')
    const rejId = pend2.entries[0].id
    assert.equal(runCli('reject', rejId).status, 'archived')
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', rejId, '--force'], { stdio: 'pipe' }))

    // Disputed requires --force
    const store = new StewardStore(dbPath)
    let disputedId
    try {
      const { entry: d } = store.upsertEntry({ kind: 'rule', status: 'disputed', scope: 'global', title: 'Disputed', content: 'Needs review' })
      disputedId = d.id
    } finally {
      store.close()
    }
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', disputedId], { stdio: 'pipe' }))
    assert.equal(runCli('approve', disputedId, '--force').status, 'active')

    // Sleep and review
    assert.equal(typeof runCli('sleep', '--days-stale', '30', '--days-archive', '90').pendingCandidates, 'number')
    const packet = runCli('review', '--raw-file', rawReviewPath, '--rubric', 'safety;minimal')
    assert.deepEqual(packet.rubric, ['safety', 'minimal'])
    assert.ok(!JSON.stringify(packet).includes('MUST_DROP'))
    assert.ok(!packet.goal.includes('hidden'))
    assert.ok(!packet.artifactsOrDiff.includes('secret'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
