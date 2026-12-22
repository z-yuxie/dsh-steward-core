// @ts-check
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import * as plugin from '../src/index.js'
import {
  applyCurationPlan,
  buildCurationPacket,
  createMemorySubagentRunner,
  parseCurationPlan,
  parseVerifierDecisions,
  runMemoryCurator,
  runMemoryVerifier,
} from '../src/memory-agents.js'
import { formatVerifiedRecall, recallMemories } from '../src/retrieval.js'
import { StewardStore, captureCodeAnchors, resolveWorkspaceScope } from '../src/store.js'

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js')

function makeTempDir(prefix = 'steward-mem-agents-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function initFakeGitRepo(repoDir, sha = 'a'.repeat(40)) {
  fs.mkdirSync(path.join(repoDir, '.git', 'refs', 'heads'), { recursive: true })
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  fs.writeFileSync(path.join(repoDir, '.git', 'refs', 'heads', 'main'), `${sha}\n`)
}

function createMockHost(workingDirs = new Map(), servicesInit = {}) {
  const events = new Map()
  const sections = new Map()
  const tools = new Map()
  const services = new Map(Object.entries(servicesInit))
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
    getTool: (n) => tools.get(n),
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

test('createMemorySubagentRunner rejects acp/empty preset, tracks real childId, and enforces hard timeout', async () => {
  assert.throws(() => createMemorySubagentRunner({ startActivation: async () => ({ result: Promise.resolve({}) }) }, {}, { provider: 'acp', agentPreset: 'steward-memory-agent' }))
  assert.throws(() => createMemorySubagentRunner({ startActivation: async () => ({ result: Promise.resolve({}) }) }, {}, { provider: 'spawn', agentPreset: '' }))

  const seen = []
  let disposed = 0
  const subagents = {
    async startActivation(spec) {
      assert.equal(spec.provider, 'spawn')
      assert.equal(spec.agentPreset, 'steward-memory-agent')
      assert.equal(spec.maxDepth, 1)
      return {
        childId: 'child-mem-1',
        result: new Promise((resolve) => {
          const t = setTimeout(() => resolve({ stopReason: 'completed', structured: { decisions: [] } }), 5000)
          spec.signal.addEventListener('abort', () => clearTimeout(t), { once: true })
        }),
        dispose: async () => { disposed++ },
      }
    },
  }

  const runner = createMemorySubagentRunner(subagents, makeAgent('parent'), {
    agentPreset: 'steward-memory-agent',
    timeoutMs: 1000,
    onActivationStart: (id) => seen.push(`start:${id}`),
    onActivationEnd: (id) => seen.push(`end:${id}`),
  })

  await assert.rejects(
    () => runner({ role: 'verifier', prompt: 'verify', outputSchema: { type: 'object' } }),
    (err) => err.name === 'TimeoutError',
  )
  assert.ok(seen.includes('start:child-mem-1'))
  assert.ok(seen.includes('end:child-mem-1'))
  assert.equal(seen.length, 4)
  assert.equal(disposed, 1)
})

test('parseVerifierDecisions and runMemoryVerifier fail closed and never silently keep omitted items', async () => {
  const store = new StewardStore(':memory:')
  try {
    const a = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: 'Alpha fact', content: 'Alpha detail', tags: ['alpha'] }).entry
    const b = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: 'Beta fact', content: 'Beta detail', tags: ['beta'] }).entry
    const c = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: 'Gamma fact', content: 'Gamma detail', tags: ['gamma'] }).entry
    const recalled = [a, b, c].map((entry) => ({
      entry, score: 1, rrfScore: 1, geoScore: 0, decayFactor: 1, novelty: 1, sources: ['fts'], anchorStatus: /** @type {const} */ ('none'), driftedAnchors: [],
    }))

    assert.equal(parseVerifierDecisions('not json', new Set([a.id])).ok, false)

    const res = await runMemoryVerifier('alpha beta gamma', recalled, async () => ({
      decisions: [
        { id: a.id, verdict: 'KEEP', reason: 'matches code', brief: 'Short alpha brief.' },
        { id: b.id, verdict: 'STALE', reason: 'refactored' },
        { id: 'unknown-id', verdict: 'KEEP', reason: 'injected' },
      ],
    }))
    assert.equal(res.status, 'ok')
    assert.equal(res.kept.length, 1)
    assert.equal(res.kept[0].brief, 'Short alpha brief.')
    assert.equal(res.staled.length, 1)
    assert.equal(res.staled[0].result.entry.id, b.id)
    assert.equal(res.omitted.length, 1)
    assert.equal(res.omitted[0].entry.id, c.id)

    const formatted = formatVerifiedRecall(
      res.kept.map((k) => ({ entry: k.result.entry, brief: k.brief, verified: true })),
      { maxChars: 1800, suspectPointers: [b] },
    )
    assert.match(formatted.text, /\[fact,verified\] Alpha fact: Short alpha brief\./)
    assert.match(formatted.text, /\[SUSPECT id=/)
    assert.doesNotMatch(formatted.text, /Beta detail/) // zero dirty body text!
  } finally {
    store.close()
  }
})

test('host agent/pre-step verifyMode on-drift & always, body-less suspect pointer on timeout, and recursion guard', async () => {
  const tmp = makeTempDir()
  const repo = path.join(tmp, 'repo')
  initFakeGitRepo(repo, '1'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  const dbFile = path.join(repo, 'src', 'db.js')
  fs.writeFileSync(dbFile, 'export const WAL = true;\n')
  const { scope } = resolveWorkspaceScope(repo)
  const dbPath = path.join(tmp, 'memory.db')

  const store = new StewardStore(dbPath)
  const cap = captureCodeAnchors(repo, ['src/db.js'])
  const driftedEntry = store.upsertEntry({
    kind: 'pitfall', status: 'active', scope,
    title: 'sqlite wal pitfall', content: 'SECRET_OLD_DIRTY_BODY_TEXT must keep WAL true.',
    tags: ['sqlite', 'wal'], codeAnchors: cap.anchors, gitRev: cap.gitRev,
  }).entry
  const freshEntry = store.upsertEntry({
    kind: 'rule', status: 'active', scope,
    title: 'sqlite timeout rule', content: 'Always set busy_timeout=5000 for sqlite.',
    tags: ['sqlite', 'timeout'],
  }).entry
  store.close()

  // Mutate cited file to trigger drift
  fs.writeFileSync(dbFile, 'export const WAL = false;\n')

  let subagentCalls = 0
  let modeBehavior = 'stale'
  const insideScopeResults = []
  const subagents = {
    async startActivation(spec) {
      subagentCalls++
      const childId = `child-${subagentCalls}`
      return {
        childId,
        result: (async () => {
          if (modeBehavior === 'error') throw new Error('boom')
          if (modeBehavior === 'timeout') {
            const err = new Error('Memory agent timed out')
            err.name = 'TimeoutError'
            throw err
          }
          return {
            stopReason: 'completed',
            structured: {
              decisions: [{ id: driftedEntry.id, verdict: 'STALE', reason: 'WAL changed to false' }],
            },
          }
        })(),
        dispose: async () => {},
      }
    },
  }

  const ctx = createMockHost(
    new Map([['sess-main', repo]]),
    {
      subagents,
      agentPresets: { has: async (id) => id === 'steward-memory-agent' || id === 'steward-blind-reviewer' },
    },
  )
  plugin.apply(ctx, { dbPath, verifyMode: 'on-drift', recallTopK: 5 })
  try {
    // Recursion guard: steward-memory-agent preset must resolve to null scope
    assert.equal(plugin.resolveAgentScope(ctx, makeAgent('sub', { agentPreset: 'steward-memory-agent' }), new Set(), ['steward-blind-reviewer', 'steward-memory-agent']), null)
    insideScopeResults.push(plugin.resolveAgentScope(ctx, makeAgent('sub2', { agentPreset: 'steward-memory-agent' }), new Set(), 'steward-memory-agent'))
    assert.equal(insideScopeResults[0], null)

    // First test: verifier timeout produces body-less [SUSPECT id=...] pointer and marks entry stale
    modeBehavior = 'timeout'
    const u1 = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sqlite wal timeout' }] }
    const d1 = await ctx.runPreStep({ agent: makeAgent('main'), messages: [u1] }, { kind: 'enter', messages: [u1] })
    const r1 = d1.messages.find((m) => m.source?.kind === 'steward-core:recall')
    assert.ok(r1)
    assert.equal(subagentCalls, 1)
    assert.match(r1.content[0].text, new RegExp(`\\[SUSPECT id=${driftedEntry.id}\\]`))
    assert.doesNotMatch(r1.content[0].text, /SECRET_OLD_DIRTY_BODY_TEXT/)
    assert.match(r1.content[0].text, /sqlite timeout rule/)

    // Entry was marked stale in DB and its hit count stayed 0
    const verifyStore = new StewardStore(dbPath)
    assert.equal(verifyStore.getEntry(driftedEntry.id)?.status, 'stale')
    assert.equal(verifyStore.getEntry(driftedEntry.id)?.hits, 0)
    assert.equal(verifyStore.getEntry(freshEntry.id)?.hits, 1)
    // Reset to active to test explicit STALE decision stripping it completely
    verifyStore.setStatus(driftedEntry.id, 'active')
    verifyStore.close()

    modeBehavior = 'stale'
    const u2 = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sqlite wal timeout' }] }
    const d2 = await ctx.runPreStep({ agent: makeAgent('main'), messages: [u2] }, { kind: 'enter', messages: [u2] })
    const r2 = d2.messages.find((m) => m.source?.kind === 'steward-core:recall')
    assert.ok(r2)
    assert.equal(subagentCalls, 2)
    assert.doesNotMatch(r2.content[0].text, /SECRET_OLD_DIRTY_BODY_TEXT/)
    assert.doesNotMatch(r2.content[0].text, /sqlite wal pitfall/)

    // steward_verify_recall tool works when called explicitly
    const vTool = ctx.getTool('steward_verify_recall')
    const vOut = await vTool.execute({ query: 'sqlite timeout' }, { agent: makeAgent('main') })
    assert.equal(vOut.mode, 'verified')
    assert.equal(vOut.verifierStatus, 'ok')
  } finally {
    await ctx.dispose()
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('memory curator parses/validates plans, blocks host-disallowed autoApply and secrets, enforces locked/global guards', async () => {
  const tmp = makeTempDir()
  const repo = path.join(tmp, 'curate-repo')
  initFakeGitRepo(repo, '2'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'app.js'), 'export const v = 2;\n')
  const { scope } = resolveWorkspaceScope(repo)
  const dbPath = path.join(tmp, 'curate.db')

  const store = new StewardStore(dbPath)
  const activeOld = store.upsertEntry({ kind: 'fact', status: 'active', scope, title: 'Old API fact', content: 'Uses v1 endpoint.', tags: ['api'] }).entry
  const lockedEntry = store.upsertEntry({ kind: 'rule', status: 'active', scope, locked: true, title: 'Locked invariant', content: 'Never drop.', tags: ['core'] }).entry
  const globalEntry = store.upsertEntry({ kind: 'rule', status: 'active', scope: 'global', title: 'Global rule', content: 'Global.', tags: ['core'] }).entry
  const candApprove = store.upsertEntry({ kind: 'pitfall', status: 'candidate', scope, title: 'Good pitfall', content: 'Keep timeout.', tags: ['db'] }).entry
  const candReject = store.upsertEntry({ kind: 'fact', status: 'candidate', scope, title: 'Noise', content: 'Trivial.', tags: ['noise'] }).entry
  const candSup = store.upsertEntry({ kind: 'fact', status: 'candidate', scope, title: 'New API fact', content: 'Uses v2 endpoint.', tags: ['api'] }).entry
  store.close()

  // Packet + secret rejection check
  const checkStore = new StewardStore(dbPath)
  const pkt = buildCurationPacket(checkStore, scope, { mode: 'candidates', workspaceRoot: repo })
  const badParsed = parseCurationPlan({
    actions: [
      { id: candApprove.id, action: 'APPROVE', title: 'Leaky', content: 'token sk-1234567890abcdefghijklmnop', reason: 'secret' },
      { id: candSup.id, action: 'SUPERSEDE', targetId: 'nonexistent', reason: 'bad target' },
    ],
  }, pkt)
  assert.equal(badParsed.ok, true)
  assert.equal(badParsed.actions.length, 0)
  assert.equal(badParsed.rejectedActions.length, 2)

  // applyCurationPlan refuses global & locked
  const guardRes = applyCurationPlan(checkStore, {
    mode: 'consolidate',
    actions: [{ id: lockedEntry.id, action: 'ARCHIVE' }],
  }, { scope, workspaceRoot: repo })
  assert.equal(guardRes.applied.length, 0)
  assert.match(guardRes.skipped[0].reason, /locked/)
  const globGuard = applyCurationPlan(checkStore, {
    mode: 'consolidate',
    actions: [{ id: globalEntry.id, action: 'ARCHIVE' }],
  }, { scope: 'global', workspaceRoot: repo, allowGlobal: false })
  assert.equal(globGuard.applied.length, 0)
  assert.match(globGuard.skipped[0].reason, /global/)
  checkStore.close()

  const curatorPlan = {
    actions: [
      { id: candApprove.id, action: 'APPROVE', reason: 'good' },
      { id: candReject.id, action: 'REJECT', reason: 'trivial' },
      { id: candSup.id, action: 'SUPERSEDE', targetId: activeOld.id, citedFiles: ['src/app.js'], reason: 'updated to v2' },
    ],
  }
  const subagents = {
    async startActivation() {
      return {
        childId: 'curator-1',
        result: Promise.resolve({ stopReason: 'completed', structured: curatorPlan }),
        dispose: async () => {},
      }
    },
  }
  const services = {
    subagents,
    agentPresets: { has: async (id) => id === 'steward-memory-agent' },
  }

  // Host curateAutoApply=false blocks model apply=true
  const ctxBlocked = createMockHost(new Map([['sess-c', repo]]), services)
  plugin.apply(ctxBlocked, { dbPath, curateAutoApply: false })
  try {
    const curate = ctxBlocked.getTool('steward_curate')
    const out = await curate.execute({ mode: 'candidates', apply: true }, { agent: makeAgent('c') })
    assert.equal(out.advisoryOnly, true)
    assert.equal(out.applied.length, 0)
    assert.equal(out.actions.length, 3)
  } finally {
    await ctxBlocked.dispose()
  }

  // allowedModels rejects disallowed memoryAgentModel
  const ctxModel = createMockHost(new Map([['sess-m', repo]]), services)
  plugin.apply(ctxModel, { dbPath, memoryAgentModel: 'openai/gpt-5', allowedModels: ['anthropic/claude-sonnet-4'] })
  try {
    const curate = ctxModel.getTool('steward_curate')
    const out = await curate.execute({ mode: 'candidates' }, { agent: makeAgent('m') })
    assert.equal(out.mode, 'error')
    assert.match(out.reason, /allowedModels/)
  } finally {
    await ctxModel.dispose()
  }

  // Host curateAutoApply=true applies validated plan
  const ctxApply = createMockHost(new Map([['sess-a', repo]]), services)
  plugin.apply(ctxApply, { dbPath, curateAutoApply: true })
  try {
    const curate = ctxApply.getTool('steward_curate')
    const out = await curate.execute({ mode: 'candidates', apply: true }, { agent: makeAgent('a') })
    assert.equal(out.advisoryOnly, false)
    assert.equal(out.applied.length, 3)
  } finally {
    await ctxApply.dispose()
  }

  const finalStore = new StewardStore(dbPath)
  try {
    assert.equal(finalStore.getEntry(candApprove.id)?.status, 'active')
    assert.equal(finalStore.getEntry(candReject.id)?.status, 'archived')
    assert.equal(finalStore.getEntry(activeOld.id)?.status, 'superseded')
    const recallV2 = recallMemories(finalStore, 'API endpoint v2', { scope, topK: 3 })
    assert.equal(recallV2.results[0].entry.title, 'New API fact')
    assert.equal(recallV2.results[0].entry.codeAnchors[0].path, 'src/app.js')
    assert.equal(recallV2.results[0].entry.supersedesId, activeOld.id)
    assert.equal(recallV2.results[0].entry.status, 'active')
    assert.equal(finalStore.getEntry(lockedEntry.id)?.status, 'active')
  } finally {
    finalStore.close()
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('CLI curate-packet and apply-plan work end-to-end', () => {
  const tmp = makeTempDir()
  const repo = path.join(tmp, 'cli-curate')
  initFakeGitRepo(repo, '3'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'svc.js'), 'export const ok = true;\n')
  const dbPath = path.join(tmp, 'cli.db')
  const planPath = path.join(tmp, 'plan.json')
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }))

  try {
    const { scope } = resolveWorkspaceScope(repo)
    const store = new StewardStore(dbPath)
    const cand = store.upsertEntry({ kind: 'pitfall', status: 'candidate', scope, title: 'CLI candidate', content: 'Approve me.', tags: ['cli'] }).entry
    store.close()

    const pkt = runCli('curate-packet', '--cwd', repo, '--mode', 'candidates', '--limit', '10')
    assert.equal(pkt.mode, 'candidates')
    assert.equal(pkt.targets.length, 1)
    assert.equal(pkt.targets[0].id, cand.id)

    fs.writeFileSync(planPath, JSON.stringify({
      mode: 'candidates',
      actions: [{ id: cand.id, action: 'APPROVE', reason: 'verified manually' }],
    }))
    const applied = runCli('apply-plan', planPath, '--cwd', repo)
    assert.equal(applied.applied.length, 1)
    assert.equal(applied.applied[0].id, cand.id)

    const verify = new StewardStore(dbPath)
    assert.equal(verify.getEntry(cand.id)?.status, 'active')
    verify.close()
  } finally {
    try { fs.unlinkSync(path.join(tmp, 'repo-alias')) } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('v0.3.1 regressions: preset fs tools, global protection, supersede collisions, full-pool anchors, brief/label/fallback, hard start timeout, tx rollback, secret tags/sourceRef, realpath scope, CLI restore', async () => {
  // 1. cordis.patch.yml mounts real read-only tool providers BEFORE tool-registry-native
  const patchText = fs.readFileSync(path.resolve(path.dirname(CLI_PATH), '..', 'cordis.patch.yml'), 'utf8')
  const fsIdx = patchText.indexOf('@deepseek-ai/dsh-tool-fs')
  const searchIdx = patchText.indexOf('@deepseek-ai/dsh-tool-fs-search')
  const regIdx = patchText.indexOf('@deepseek-ai/dsh-tool-registry-native')
  assert.ok(fsIdx > 0 && searchIdx > 0 && regIdx > fsIdx && regIdx > searchIdx)
  assert.match(patchText, /read:\s*true/)
  assert.match(patchText, /readImage:\s*false/)
  assert.match(patchText, /write:\s*false/)
  assert.match(patchText, /edit:\s*false/)
  assert.match(patchText, /applyPatch:\s*false/)

  // 2. Hard timeout covers hung startActivation() AND disposes late activation
  let lateDisposed = false
  const hungSubagents = {
    startActivation() {
      return new Promise((resolve) => {
        const t = setTimeout(() => resolve({
          childId: 'late-child',
          result: Promise.resolve({ stopReason: 'completed', structured: { decisions: [] } }),
          dispose: async () => { lateDisposed = true },
        }), 1100)
        t.unref?.()
      })
    },
  }
  const t0 = Date.now()
  const hungRunner = createMemorySubagentRunner(hungSubagents, makeAgent('p'), {
    agentPreset: 'steward-memory-agent',
    timeoutMs: 1000,
  })
  await assert.rejects(
    () => hungRunner({ role: 'verifier', prompt: 'hi', outputSchema: { type: 'object' } }),
    (err) => err.name === 'TimeoutError',
  )
  assert.ok(Date.now() - t0 < 1500)
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(lateDisposed, true)

  const tmp = makeTempDir('steward-v031-')
  const repo = path.join(tmp, 'repo')
  initFakeGitRepo(repo, '4'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  const codeFile = path.join(repo, 'src', 'core.js')
  fs.writeFileSync(codeFile, 'export const mode = "v1";\n')
  const { scope } = resolveWorkspaceScope(repo)
  const dbPath = path.join(tmp, 'v031.db')

  try {
    // 3. symlink/realpath scope canonicalization (skip only if OS denies symlink privilege)
    const linkAlias = path.join(tmp, 'repo-alias')
    let symlinkOk = false
    try {
      fs.symlinkSync(repo, linkAlias, process.platform === 'win32' ? 'junction' : 'dir')
      symlinkOk = true
    } catch (err) {
      if (!(err && (err.code === 'EPERM' || err.code === 'EACCES'))) throw err
    }
    if (symlinkOk) {
      assert.equal(resolveWorkspaceScope(linkAlias).scope, scope)
    }

    const store = new StewardStore(dbPath)
    let buriedAnchored
    let archivedCol
    let globalRule
    try {
      const cap = captureCodeAnchors(repo, ['src/core.js'])

      // 4. supersedeEntry collision guards (locked / archived / superseded / other active)
      const activeSrc = store.upsertEntry({ kind: 'fact', status: 'active', scope, title: 'Src', content: 'Original source.', tags: ['src'] }).entry
      const lockedCol = store.upsertEntry({ kind: 'rule', status: 'active', scope, locked: true, title: 'Locked T', content: 'Locked C.', tags: ['lock'] }).entry
      archivedCol = store.upsertEntry({ kind: 'fact', status: 'archived', scope, title: 'Arch T', content: 'Arch C.', tags: ['arch'] }).entry
      const activeCol = store.upsertEntry({ kind: 'fact', status: 'active', scope, title: 'Act T', content: 'Act C.', tags: ['act'] }).entry
      assert.throws(() => store.supersedeEntry(activeSrc.id, { kind: 'fact', title: 'Locked T', content: 'Locked C.' }), /locked/)
      assert.throws(() => store.supersedeEntry(activeSrc.id, { kind: 'fact', title: 'Arch T', content: 'Arch C.' }), /archived/)
      assert.throws(() => store.supersedeEntry(activeSrc.id, { kind: 'fact', title: 'Act T', content: 'Act C.' }), /active/)
      assert.equal(store.getEntry(activeSrc.id)?.status, 'active')
      assert.equal(store.getEntry(lockedCol.id)?.locked, true)
      assert.equal(store.getEntry(archivedCol.id)?.status, 'archived')
      assert.equal(store.getEntry(activeCol.id)?.status, 'active')

      // 5. Full-pool anchor check: 16 similar active entries + 1 drifted anchored entry ranked > #16
      const poolScope = 'ws:pool-test'
      for (let i = 0; i < 16; i++) {
        store.upsertEntry({
          kind: 'fact', status: 'active', scope,
          title: `sharedtoken item ${i}`, content: `sharedtoken sharedtoken sharedtoken filler ${i}`,
          tags: ['sharedtoken'],
        })
      }
      buriedAnchored = store.upsertEntry({
        kind: 'pitfall', status: 'active', scope,
        title: 'sharedtoken buried pitfall', content: 'sharedtoken DIRTY_BURIED_BODY note.',
        tags: ['sharedtoken', 'unique_buried'], codeAnchors: cap.anchors, gitRev: cap.gitRev,
      }).entry
      // Mutate file so buriedAnchored is drifted
      fs.writeFileSync(codeFile, 'export const mode = "v2";\n')

      const poolRecall = recallMemories(store, 'sharedtoken unique_buried', {
        scope, workspaceRoot: repo, topK: 20, recordHits: true,
      })
      const bHit = poolRecall.results.find((r) => r.entry.id === buriedAnchored.id)
      assert.ok(bHit)
      assert.equal(bHit.anchorStatus, 'drifted')
      assert.equal(store.getEntry(buriedAnchored.id)?.hits, 0)

      // 6. Curation anchor preservation + explicit unanchor + whole-plan tx rollback
      const anchoredCand = store.upsertEntry({ kind: 'pitfall', status: 'candidate', scope, title: 'Cand A', content: 'Old cand body.', codeAnchors: cap.anchors, gitRev: cap.gitRev }).entry
      const anchoredAct = store.upsertEntry({ kind: 'fact', status: 'active', scope, title: 'Act A', content: 'Old act body.', codeAnchors: cap.anchors, gitRev: cap.gitRev }).entry
      const rewriteSkip = applyCurationPlan(store, {
        mode: 'candidates',
        actions: [{ id: anchoredCand.id, action: 'SUPERSEDE', targetId: anchoredAct.id, title: 'Rewritten A', content: 'New body without citedFiles.' }],
      }, { scope, workspaceRoot: repo })
      assert.equal(rewriteSkip.applied.length, 0)
      assert.match(rewriteSkip.skipped[0].reason, /citedFiles/)

      const consDropSkip = applyCurationPlan(store, {
        mode: 'consolidate',
        actions: [{ id: anchoredAct.id, action: 'SUPERSEDE', title: 'New Act A', content: 'Consolidated without citedFiles.' }],
      }, { scope, workspaceRoot: repo })
      assert.equal(consDropSkip.applied.length, 0)
      assert.match(consDropSkip.skipped[0].reason, /citedFiles/)

      const explicitUnanchor = applyCurationPlan(store, {
        mode: 'consolidate',
        actions: [{ id: anchoredAct.id, action: 'SUPERSEDE', title: 'Unanchored A', content: 'Now a pure plan.', citedFiles: [] }],
      }, { scope, workspaceRoot: repo })
      assert.equal(explicitUnanchor.applied.length, 1)
      assert.deepEqual(store.getEntry(explicitUnanchor.applied[0].newEntryId)?.codeAnchors, [])

      // Whole-plan rollback on unexpected DB error inside tx
      const txCand = store.upsertEntry({ kind: 'fact', status: 'candidate', scope, title: 'Tx cand', content: 'Rollback me.' }).entry
      const txCand2 = store.upsertEntry({ kind: 'fact', status: 'candidate', scope, title: 'Tx cand 2', content: 'Boom.' }).entry
      const origSetStatus = store.setStatus.bind(store)
      store.setStatus = (id, status) => {
        if (id === txCand2.id) throw new Error('SQLITE_BUSY')
        return origSetStatus(id, status)
      }
      assert.throws(() => applyCurationPlan(store, {
        mode: 'candidates',
        actions: [
          { id: txCand.id, action: 'APPROVE' },
          { id: txCand2.id, action: 'APPROVE' },
        ],
      }, { scope, workspaceRoot: repo }), /SQLITE_BUSY/)
      store.setStatus = origSetStatus
      assert.equal(store.getEntry(txCand.id)?.status, 'candidate') // rolled back!

      // 7. Global entry NEVER mutated to stale by steward_verify_recall or agent/pre-step
      globalRule = store.upsertEntry({
        kind: 'rule', status: 'active', scope: 'global',
        title: 'globalprotect rule', content: 'Globalprotect invariant stays active.',
        tags: ['globalprotect'],
      }).entry
      // Also test drifted KEEP with empty brief -> moved to omitted -> body-less SUSPECT
      const keepEmptyBrief = await runMemoryVerifier('globalprotect', [{
        entry: buriedAnchored, score: 1, rrfScore: 1, geoScore: 0, decayFactor: 1, novelty: 1,
        sources: ['fts'], anchorStatus: 'drifted', driftedAnchors: [{ path: 'src/core.js', reason: 'modified' }],
      }], async () => ({
        decisions: [{ id: buriedAnchored.id, verdict: 'KEEP', reason: 'trust me' }],
      }))
      assert.equal(keepEmptyBrief.kept.length, 0)
      assert.equal(keepEmptyBrief.omitted.length, 1)
      assert.equal(poolScope, 'ws:pool-test')
    } finally {
      store.close()
    }

    // Test fallback leak fix (no subagents service): steward_verify_recall omits drifted body text & does NOT stamp passthrough as verified
    const ctxNoSub = createMockHost(new Map([['sess-fb', repo]]))
    plugin.apply(ctxNoSub, { dbPath })
    try {
      const propose = ctxNoSub.getTool('steward_propose')
      // Secret guard covers sourceRef and tags
      const badTag = await propose.execute({ kind: 'pitfall', title: 'Ok', content: 'Clean content', tags: ['sk-1234567890abcdefghijklmnop'] }, { agent: makeAgent('fb') })
      assert.equal(badTag.denied, true)
      const badSrc = await propose.execute({ kind: 'pitfall', title: 'Ok', content: 'Clean content', sourceRef: 'Bearer abc1234567890' }, { agent: makeAgent('fb') })
      assert.equal(badSrc.denied, true)

      const vTool = ctxNoSub.getTool('steward_verify_recall')
      const fb = await vTool.execute({ query: 'sharedtoken unique_buried', topK: 20 }, { agent: makeAgent('fb') })
      assert.equal(fb.mode, 'deterministic_fallback')
      assert.doesNotMatch(fb.text, /DIRTY_BURIED_BODY/)
      assert.match(fb.text, new RegExp(`\\[SUSPECT id=${buriedAnchored.id}\\]`))
      assert.doesNotMatch(fb.text, /,verified\]/)
    } finally {
      await ctxNoSub.dispose()
    }

    // Test global entry protection when subagent returns STALE
    const ctxGlobal = createMockHost(new Map([['sess-g', repo]]), {
      subagents: {
        async startActivation() {
          return {
            childId: 'g-child',
            result: Promise.resolve({
              stopReason: 'completed',
              structured: { decisions: [{ id: globalRule.id, verdict: 'STALE', reason: 'wrongly flagged' }] },
            }),
            dispose: async () => {},
          }
        },
      },
      agentPresets: { has: async (id) => id === 'steward-memory-agent' },
    })
    plugin.apply(ctxGlobal, { dbPath, verifyMode: 'always' })
    try {
      const vTool = ctxGlobal.getTool('steward_verify_recall')
      const vRes = await vTool.execute({ query: 'globalprotect', topK: 3 }, { agent: makeAgent('g') })
      assert.equal(vRes.staled[0].id, globalRule.id)
      assert.equal(vRes.staled[0].persisted, false)
    } finally {
      await ctxGlobal.dispose()
    }
    const checkG = new StewardStore(dbPath)
    try {
      assert.equal(checkG.getEntry(globalRule.id)?.status, 'active')

      // 8. CLI restore <id>: refuses stale+drifted without --force, succeeds after file matches original hash, refuses archived
      checkG.setStatus(buriedAnchored.id, 'stale')
    } finally {
      checkG.close()
    }
    const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }))
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'restore', archivedCol.id], { stdio: 'pipe' }))
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'restore', buriedAnchored.id, '--cwd', repo], { stdio: 'pipe' }))
    // Revert file to original content -> restore succeeds without --force
    fs.writeFileSync(codeFile, 'export const mode = "v1";\n')
    const restored = runCli('restore', buriedAnchored.id, '--cwd', repo)
    assert.equal(restored.status, 'active')
  } finally {
    try { fs.unlinkSync(path.join(tmp, 'repo-alias')) } catch { /* ignore */ }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
