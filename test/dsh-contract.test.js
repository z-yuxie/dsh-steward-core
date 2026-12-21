/**
 * Local protocol-contract unit tests aligned with DSH 0.3.0-rc.4 shapes
 * (`SubagentActivation.childId`, `MessageSourceMap`, `workingDirectory`, `agentPresets`).
 * Note: This uses a lightweight local mock host — it is NOT a full DSH process integration test.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { StewardStore } from '../src/store.js'
import * as plugin from '../src/index.js'

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js')

function makeTempDir(prefix = 'steward-contract-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function createMockHost(workingDirs = new Map()) {
  const events = new Map()
  const sections = new Map()
  const contexts = new Map()
  const tools = new Map()
  const services = new Map()
  const effects = []

  services.set('workingDirectory', {
    get: (session) => workingDirs.get(session?.id),
    host: () => undefined,
  })

  return {
    logger: { warn: () => {}, info: () => {} },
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
        return () => sections.delete(def.name)
      },
      context(def) {
        contexts.set(def.name, def)
        return () => contexts.delete(def.name)
      },
    },
    on(eventName, handler) {
      if (!events.has(eventName)) events.set(eventName, [])
      events.get(eventName).push(handler)
      return () => {
        const list = events.get(eventName)
        const idx = list ? list.indexOf(handler) : -1
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    tools: {
      register(def) {
        tools.set(def.name, def)
        return () => tools.delete(def.name)
      },
    },
    setService: (k, v) => services.set(k, v),
    getSection: (n) => sections.get(n),
    getContext: (n) => contexts.get(n),
    getTool: (n) => tools.get(n),
    hasListener: (n) => (events.get(n) || []).length > 0,
    async runPreStep(payload, nextDecision) {
      const handlers = [...(events.get('agent/pre-step') || [])]
      let idx = 0
      const next = async () => (idx >= handlers.length ? nextDecision : handlers[idx++](payload, next))
      return next()
    },
    async dispose() {
      for (const cleanups of effects.splice(0).reverse()) {
        for (const fn of cleanups.reverse()) await fn()
      }
    },
  }
}

function makeAgent(id, extra = {}) {
  return {
    id,
    session: { id: `sess-${id}`, snapshotEvents: () => [] },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
    ...extra,
  }
}

test('DSH 0.3.0-rc.4 contract: two-tier scope, CLI alignment, stateless recall, and real childId isolation', async () => {
  const tmp = makeTempDir()
  const wsA = path.join(tmp, 'proj-alpha')
  const wsASub = path.join(wsA, 'src')
  const wsB = path.join(tmp, 'proj-beta')
  const skillDir = path.join(tmp, 'shared-skills', 'wal-guide')
  fs.mkdirSync(path.join(wsA, '.git'), { recursive: true })
  fs.mkdirSync(wsASub, { recursive: true })
  fs.mkdirSync(path.join(wsB, '.git'), { recursive: true })
  fs.mkdirSync(skillDir, { recursive: true })
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    '---\nname: wal-guide\ndescription: Global SQLite WAL guide\ntags: [sqlite, wal]\n---\n# WAL Guide\nEnable PRAGMA journal_mode=WAL and busy_timeout=5000.\n',
  )

  const dbPath = path.join(tmp, 'memory.db')
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }))
  const wdMap = new Map([
    ['sess-alpha', wsASub],
    ['sess-alpha-root', wsA],
    ['sess-beta', wsB],
    ['sess-blind-child-99', wsA],
  ])
  const ctx = createMockHost(wdMap)

  plugin.apply(ctx, {
    dbPath,
    reviewerPreset: 'steward-blind-reviewer',
    reviewerModels: ['anthropic/claude-sonnet-4'],
  })

  try {
    // 1. Zero foreground tools/result capture listener in v0.2.1
    assert.equal(ctx.hasListener('tools/result'), false)
    assert.equal(ctx.getContext('steward-core:recall'), undefined)

    const agentA = makeAgent('alpha')
    const agentARoot = makeAgent('alpha-root')
    const agentB = makeAgent('beta')
    const scopeA = plugin.resolveAgentScope(ctx, agentA, new Set())
    const scopeARoot = plugin.resolveAgentScope(ctx, agentARoot, new Set())
    const scopeB = plugin.resolveAgentScope(ctx, agentB, new Set())
    assert.equal(scopeA, scopeARoot)
    assert.notEqual(scopeA, scopeB)

    // 2. CLI `scope --cwd` matches Host `resolveAgentScope` exactly
    const cliScopeA = runCli('scope', '--cwd', wsASub)
    assert.equal(cliScopeA.scope, scopeA)

    // 3. CLI default `global` skill import and digest are read-only visible inside workspaces
    runCli('import-skills', skillDir, '--status', 'active')
    runCli('add-digest', '--period', '2026-W51', '--summary', 'Global architecture rule')
    const skeletonA = ctx.getSection('steward-core:skeleton').text({ agent: agentA })
    assert.ok(skeletonA.includes('Global architecture rule'))
    assert.ok(skeletonA.includes('<steward-memory trust="reference-only">'))

    const searchGlobal = await ctx.getTool('steward_search').execute({ query: 'SQLite WAL' }, { agent: agentA })
    assert.ok(searchGlobal.results.some((r) => r.entry.scope === 'global'))

    // 4. Private workspace memory stays strictly isolated between proj-alpha and proj-beta
    const seed = new StewardStore(dbPath)
    let wsARuleId
    let betaSecretId
    try {
      const aRule = seed.upsertEntry({
        kind: 'rule',
        status: 'active',
        scope: scopeA,
        title: 'Alpha WAL rule v1',
        content: 'Alpha SQLite WAL journal tuning',
        tags: ['sqlite', 'wal'],
      })
      wsARuleId = aRule.entry.id
      seed.upsertEntry({
        kind: 'fact',
        status: 'active',
        scope: scopeA,
        title: 'PowerShell shell quirk',
        content: 'Avoid bash && chaining on Windows PowerShell 5.1.',
        tags: ['powershell', 'windows'],
      })
      const bEntry = seed.upsertEntry({
        kind: 'fact',
        status: 'active',
        scope: scopeB,
        title: 'Beta secret',
        content: 'TOP_SECRET_BETA_TOKEN_XYZ',
        tags: ['sqlite', 'wal'],
      })
      betaSecretId = bEntry.entry.id
    } finally {
      seed.close()
    }

    // CLI `supersede` WITHOUT --scope MUST inherit old entry's `ws:*` scope
    const sup = runCli('supersede', wsARuleId, '--title', 'Alpha WAL rule v2', '--content', 'Alpha SQLite WAL synchronous=NORMAL')
    assert.equal(sup.newEntry.scope, scopeA)
    const searchAfterSup = await ctx.getTool('steward_search').execute({ query: 'Alpha WAL rule' }, { agent: agentA })
    assert.ok(searchAfterSup.results.some((r) => r.entry.title === 'Alpha WAL rule v2'))
    assert.ok(!searchAfterSup.results.some((r) => r.entry.title === 'Alpha WAL rule v1'))

    // CLI `search --scope` queries strictly a single scope; `--cwd` overlays `global`
    const cliSingleScope = runCli('search', 'SQLite WAL', '--scope', scopeA)
    assert.ok(cliSingleScope.results.length >= 1)
    assert.ok(cliSingleScope.results.every((r) => r.entry.scope === scopeA))
    const cliCwdScope = runCli('search', 'SQLite WAL', '--cwd', wsASub)
    assert.ok(cliCwdScope.results.some((r) => r.entry.scope === scopeA))
    assert.ok(cliCwdScope.results.some((r) => r.entry.scope === 'global'))

    // Cross-project & global write barriers
    assert.equal((await ctx.getTool('steward_search').execute({ query: 'SQLite', scope: scopeB }, { agent: agentA })).denied, true)
    assert.equal((await ctx.getTool('steward_load').execute({ id: betaSecretId }, { agent: agentA })).denied, true)
    assert.equal((await ctx.getTool('steward_propose').execute({ kind: 'rule', title: 'G', content: 'No', scope: 'global' }, { agent: agentA })).denied, true)
    assert.equal((await ctx.getTool('steward_propose').execute({ kind: 'rule', title: 'B', content: 'No', scope: scopeB }, { agent: agentA })).denied, true)

    // 5. Stateless single-turn recall: only human `source.kind === 'user'`, never sticks to next turn
    const humanWal = { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'How do I configure SQLite WAL?' }] }
    const hostRuntimeCtx = {
      id: 'rc-host-1',
      role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections: [{ name: 'env', text: 'Shell: PowerShell 7 on Windows' }] },
      content: [{ type: 'text', text: '<system-reminder>Shell: PowerShell 7 on Windows</system-reminder>' }],
    }
    const d1 = await ctx.runPreStep({ agent: agentA, messages: [humanWal] }, { kind: 'enter', messages: [humanWal, hostRuntimeCtx] })
    assert.equal(d1.messages.length, 3)
    const recallMsg = d1.messages[1]
    assert.equal(recallMsg.source.kind, 'steward-core:recall')
    assert.equal(recallMsg.source.form, 'recall')
    assert.ok(recallMsg.content[0].text.includes('SQLite WAL'))
    assert.ok(!recallMsg.content[0].text.includes('PowerShell'))
    assert.ok(!recallMsg.content[0].text.includes('TOP_SECRET_BETA_TOKEN_XYZ'))

    // Next turn with unrelated query emits ZERO recall messages (no stickiness!)
    const humanUnrelated = { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Translate bonjour to Japanese' }] }
    const d2 = await ctx.runPreStep({ agent: agentA, messages: [humanUnrelated] }, { kind: 'enter', messages: [humanUnrelated, hostRuntimeCtx] })
    assert.equal(d2.messages.length, 2)
    assert.equal(d2.messages.some((m) => m.source?.kind === 'steward-core:recall'), false)

    // Tool-continuation step (non-human source) emits ZERO recall messages
    const step2 = await ctx.runPreStep(
      { agent: agentA, messages: [{ id: 'tr-1', role: 'user', source: { kind: 'repeat-tool-reminder' }, content: [{ type: 'text', text: 'SQLite WAL' }] }] },
      { kind: 'enter', messages: [hostRuntimeCtx] },
    )
    assert.equal(step2.messages.length, 1)

    // 6. Real DSH `SubagentActivation.childId` isolation (even WITHOUT agentPresets.presetForSession!)
    ctx.setService('agentPresets', { has: async (id) => id === 'steward-blind-reviewer' })
    let childSawSkeleton = true
    let childPreStepLen = -1
    ctx.setService('subagents', {
      async startActivation(spec) {
        assert.equal(spec.agentPreset, 'steward-blind-reviewer')
        // Intentionally omit `agentPreset` on mock child agent to verify `childId` tracking alone blocks injection
        const blindAgent = makeAgent('blind-child-99')
        return {
          childId: 'blind-child-99',
          name: 'steward-blind-review:finder',
          result: new Promise((resolve) => setImmediate(async () => {
            childSawSkeleton = Boolean(ctx.getSection('steward-core:skeleton').text({ agent: blindAgent }))
            const cd = await ctx.runPreStep({ agent: blindAgent, messages: [humanWal] }, { kind: 'enter', messages: [humanWal] })
            childPreStepLen = cd.messages.length
            resolve({ structured: { findings: [] }, output: [], stopReason: 'completed' })
          })),
          async dispose() {},
        }
      },
    })
    const okReview = await ctx.getTool('steward_blind_review').execute({ goal: 'Audit', artifactsOrDiff: '+const x = 1' }, { agent: agentA })
    assert.equal(okReview.verdict, 'PASS')
    assert.equal(okReview.crossFamily, true)
    assert.equal(childSawSkeleton, false)
    assert.equal(childPreStepLen, 1)
  } finally {
    await ctx.dispose()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
