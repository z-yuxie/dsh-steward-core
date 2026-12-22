// @ts-check
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createDshSubagentRunner } from '../src/blind-review.js'
import * as plugin from '../src/index.js'
import {
  MAX_VERIFY_CANDIDATES,
  applyCurationPlan,
  createMemorySubagentRunner,
  parseCurationPlan,
} from '../src/memory-agents.js'
import { formatStableSkeleton, recallMemories } from '../src/retrieval.js'
import {
  StewardStore,
  captureCodeAnchors,
  parseCitedFileSpec,
  redactSecrets,
  resolveWorkspaceScope,
  verifyEntryAnchors,
} from '../src/store.js'

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js')
const PATCH_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cordis.patch.yml')

function makeTempDir(prefix = 'steward-v032-') {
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

  if (!services.has('workingDirectory')) {
    services.set('workingDirectory', {
      get: (session) => workingDirs.get(session?.id),
      host: () => undefined,
    })
  }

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
    getTool: (n) => tools.get(n),
    getTools: () => tools,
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

test('C1/H1: both presets allow structured_output and instruct calling it', () => {
  const patch = fs.readFileSync(PATCH_PATH, 'utf8')
  const memBlock = patch.slice(patch.indexOf('preset-steward-memory-agent'), patch.indexOf('preset-steward-blind-reviewer'))
  const revBlock = patch.slice(patch.indexOf('preset-steward-blind-reviewer'))

  assert.match(memBlock, /-\s+read/)
  assert.match(memBlock, /-\s+glob/)
  assert.match(memBlock, /-\s+grep/)
  assert.match(memBlock, /-\s+structured_output/)
  assert.match(memBlock, /calling the structured_output tool/)

  assert.match(revBlock, /-\s+structured_output/)
  assert.match(revBlock, /calling the structured_output tool/)
})

function assertSafeYamlPatch(text) {
  assert.ok(!text.includes('\t'), 'YAML patch must not contain tab characters')
  const lines = text.split(/\r?\n/)
  let blockKeyIndent = null

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue

    const indent = raw.length - raw.trimStart().length
    if (blockKeyIndent !== null) {
      if (indent > blockKeyIndent) continue
      blockKeyIndent = null
    }

    const m = raw.match(/^(\s*)(?:-\s+)?([A-Za-z0-9_-]+):\s+(.+)$/)
    if (!m) continue

    const keyIndent = m[1].length + (raw.slice(m[1].length).startsWith('- ') ? 2 : 0)
    const val = m[3].trim()

    if (/^[>|][+-]?$/.test(val)) {
      blockKeyIndent = keyIndent
      continue
    }

    const isSingleQuoted = val.length >= 2 && val.startsWith("'") && val.endsWith("'")
    const isDoubleQuoted = val.length >= 2 && val.startsWith('"') && val.endsWith('"')
    const isEmptyFlow = val === '{}' || val === '[]'
    if (isSingleQuoted || isDoubleQuoted || isEmptyFlow) continue

    assert.ok(
      !val.includes(': ') && !val.endsWith(':'),
      `Line ${i + 1}: unquoted YAML value contains ": " or trailing ":" which breaks strict YAML parsers: ${raw.trim()}`,
    )
    assert.ok(
      !val.includes(' #'),
      `Line ${i + 1}: unquoted YAML value contains " #" which may be truncated as a comment: ${raw.trim()}`,
    )
  }
}

test('YAML hygiene: cordis.patch.yml avoids unquoted colon-space traps and uses valid block scalars', () => {
  const patch = fs.readFileSync(PATCH_PATH, 'utf8')
  assertSafeYamlPatch(patch)

  const lines = patch.split(/\r?\n/)
  const prefixLines = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(\s*)prefix:\s*(.*)$/)
    if (m) {
      prefixLines.push({ line: i + 1, indent: m[1].length, value: m[2].trim(), next: lines[i + 1] ?? '' })
    }
  }
  assert.equal(prefixLines.length, 2, 'Expected exactly two persona prefix entries in cordis.patch.yml')
  for (const entry of prefixLines) {
    assert.equal(entry.value, '>-', `Line ${entry.line}: persona prefix must use folded block scalar >-`)
    const nextIndent = entry.next.length - entry.next.trimStart().length
    assert.ok(
      entry.next.trim().length > 0 && nextIndent > entry.indent,
      `Line ${entry.line}: block scalar content must be non-empty and indented deeper than prefix:`,
    )
  }

  assert.throws(
    () => assertSafeYamlPatch('prefix: Do not finish with a plain text answer: only the tool call counts.'),
    /unquoted YAML value contains ": "/,
  )
})

test('H3/L2: createDshSubagentRunner pre-registers childId, aborts in-flight result, and survives throwing dispose', async () => {
  const seen = []
  let receivedSpec = null
  const ac = new AbortController()
  const subagents = {
    async startActivation(spec) {
      receivedSpec = spec
      seen.push(`inside:${spec.childId}`)
      return {
        childId: spec.childId,
        result: new Promise(() => {}), // hangs until aborted
        dispose: async () => { throw new Error('dispose boom') },
      }
    },
  }

  const runner = createDshSubagentRunner(subagents, makeAgent('p'), {
    agentPreset: 'steward-blind-reviewer',
    signal: ac.signal,
    timeoutMs: 5000,
    onActivationStart: (id) => seen.push(`start:${id}`),
    onActivationEnd: (id) => seen.push(`end:${id}`),
  })

  const runPromise = runner({ role: 'finder', prompt: 'check', outputSchema: { type: 'object' } })
  setTimeout(() => ac.abort(new Error('user canceled')), 30)
  await assert.rejects(() => runPromise, /user canceled/)

  assert.ok(receivedSpec?.childId)
  assert.equal(seen[0], `start:${receivedSpec.childId}`)
  assert.equal(seen[1], `inside:${receivedSpec.childId}`)
  assert.equal(seen[2], `end:${receivedSpec.childId}`)

  // Pre-aborted signal never calls startActivation
  let called = false
  const memRunner = createMemorySubagentRunner(
    { async startActivation() { called = true; return { result: Promise.resolve({}) } } },
    makeAgent('p'),
    { agentPreset: 'steward-memory-agent', signal: ac.signal },
  )
  await assert.rejects(() => memRunner({ role: 'verifier', prompt: 'x', outputSchema: { type: 'object' } }))
  assert.equal(called, false)
})

test('H6/H7/M4/M9/L6: _tx depth after COMMIT error, supersede guards, sleep grace period, recordToolPitfall collision, legacy FTS5 backfill', () => {
  const tmp = makeTempDir()
  try {
    // Legacy FTS5 backfill
    const legPath = path.join(tmp, 'legacy-fts.db')
    const raw = new DatabaseSync(legPath)
    raw.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'global',
        title TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, sha256 TEXT NOT NULL,
        source_ref TEXT NOT NULL DEFAULT '', error_signature TEXT, embedding BLOB, model_sig TEXT,
        locked INTEGER NOT NULL DEFAULT 0, supersedes_id TEXT, hits INTEGER NOT NULL DEFAULT 0,
        last_hit_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, sha256)
      );
      INSERT INTO entries (id, kind, status, scope, title, content, search_text, sha256, created_at, updated_at)
      VALUES ('old-fts-1', 'rule', 'active', 'global', 'BackfillCheck', 'Find me via FTS5 after migration.', 'backfillcheck fts5', 'abc123', 1000, 1000);
    `)
    raw.close()

    const legStore = new StewardStore(legPath)
    const hit = legStore._queryFts('"BackfillCheck"', ['global'], ['active'], 5)
    assert.equal(hit.length, 1)
    assert.equal(hit[0].id, 'old-fts-1')
    legStore.close()

    const store = new StewardStore(':memory:')
    // H6: failed COMMIT must not drive _txDepth negative
    const origExec = store.db.exec.bind(store.db)
    let failOnce = true
    store.db.exec = (sql) => {
      if (failOnce && sql === 'COMMIT;') {
        failOnce = false
        throw new Error('simulated COMMIT failure')
      }
      return origExec(sql)
    }
    assert.throws(() => store._tx(() => 1), /simulated COMMIT failure/)
    assert.equal(store._txDepth, 0)
    // Nested tx still works
    assert.equal(store._tx(() => store._tx(() => 42)), 42)
    store.db.exec = origExec

    // H7: supersedeEntry guards old.locked, old.status, empty scope bypass, and disputed/stale collisions
    const lockedOld = store.upsertEntry({ kind: 'rule', status: 'active', scope: 'global', locked: true, title: 'LockedRule', content: 'Immutable.' }).entry
    const archOld = store.upsertEntry({ kind: 'fact', status: 'archived', scope: 'global', title: 'ArchRule', content: 'Dead.' }).entry
    const activeOld = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: 'ActOld', content: 'Old text.' }).entry
    const disputedCol = store.upsertEntry({ kind: 'fact', status: 'disputed', scope: 'global', title: 'DisputedT', content: 'Disputed C.' }).entry
    const staleCol = store.upsertEntry({ kind: 'fact', status: 'stale', scope: 'global', title: 'StaleT', content: 'Stale C.', codeAnchors: [{ path: 'src/a.js', sha256: '1'.repeat(64) }] }).entry

    assert.throws(() => store.supersedeEntry(lockedOld.id, { kind: 'rule', title: 'NewL', content: 'NewC' }), /locked/)
    assert.throws(() => store.supersedeEntry(archOld.id, { kind: 'fact', title: 'NewA', content: 'NewC' }), /archived/)
    // Empty scope must normalize to old.scope (not bypass collision check!)
    assert.throws(() => store.supersedeEntry(activeOld.id, { kind: 'rule', scope: '', title: 'LockedRule', content: 'Immutable.' }), /locked/)
    assert.throws(() => store.supersedeEntry(activeOld.id, { kind: 'fact', scope: '', title: 'ActOld', content: 'Old text.' }), /identical/)
    assert.throws(() => store.supersedeEntry(activeOld.id, { kind: 'fact', title: 'DisputedT', content: 'Disputed C.' }), /disputed/)
    assert.throws(() => store.supersedeEntry(activeOld.id, { kind: 'fact', title: 'StaleT', content: 'Stale C.' }), /stale/)
    assert.equal(store.getEntry(lockedOld.id)?.status, 'active')
    assert.equal(store.getEntry(disputedCol.id)?.status, 'disputed')
    assert.equal(store.getEntry(staleCol.id)?.status, 'stale')

    // M4: sleepMaintenance grace period after active->stale with old last_hit_at
    const DAY = 86_400_000
    const ev = store.upsertEntry({ kind: 'event', status: 'active', scope: 'global', title: 'OldEvt', content: 'Hit on day 0.' }).entry
    store.db.prepare('UPDATE entries SET created_at=0, updated_at=0, last_hit_at=0 WHERE id=?').run(ev.id)
    const s1 = store.sleepMaintenance({ daysStale: 30, daysArchive: 90, nowMs: 95 * DAY })
    assert.ok(s1.staled.includes(ev.id))
    assert.ok(!s1.archived.includes(ev.id))
    // Day 96 (only 1 day after staling!) must NOT archive yet
    const s2 = store.sleepMaintenance({ daysStale: 30, daysArchive: 90, nowMs: 96 * DAY })
    assert.ok(!s2.archived.includes(ev.id))
    // Negative daysStale/daysArchive are clamped to 0 (valid finite behavior, no NaN)
    const s3 = store.sleepMaintenance({ daysStale: -10, daysArchive: -10, nowMs: 96 * DAY })
    assert.ok(Array.isArray(s3.archived))

    // M9: recordToolPitfall colliding with non-pitfall entry must NOT change kind or wipe hits
    const factEntry = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'pit-scope', title: 'cmd -> boom', content: 'cmd -> boom' }).entry
    store.db.prepare('UPDATE entries SET hits=5 WHERE id=?').run(factEntry.id)
    const pit = store.recordToolPitfall({ command: 'cmd', errorText: 'boom', scope: 'pit-scope' })
    assert.equal(store.getEntry(factEntry.id)?.kind, 'fact')
    assert.equal(store.getEntry(factEntry.id)?.hits, 5)
    assert.notEqual(pit.entry.id, factEntry.id)
    assert.equal(pit.entry.kind, 'pitfall')
    assert.equal(pit.created, true)
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('H11: redactSecrets fixes prose false positives, JSON headers, lowercase secrets, vendor tokens, and curator tags', () => {
  // Benign prose no longer false-positived
  const benign = [
    'Pitfall with set-cookie: browsers require Secure when SameSite=None',
    'Always check authorization: validate role before DB writes',
    'Set MAX_TOKEN=4096 for long prompts',
    'Use fetch with USE_CREDENTIALS=include',
    'Query params like https://app.test/items?key=created_at are sorted',
    'See RFC6750 Bearer OAuth2 flow details',
  ]
  for (const line of benign) {
    assert.equal(redactSecrets(line), line, `Unexpected false positive on: ${line}`)
  }

  // Previously missed secrets now redacted
  const dirty = [
    '{"Authorization": "Basic dXNlcjpwYXNz"}',
    '{"x-api-key": "live_secret_999"}',
    '{"Cookie": "sid=secret_cookie"}',
    'api_key=my_lowercase_secret_12345 password=my_plain_pass',
    'stripe=sk_live_1234567890abcdef',
    'sts=ASIA1234567890ABCDEF',
  ]
  for (const line of dirty) {
    const out = redactSecrets(line)
    assert.ok(out.includes('[REDACTED]'), `Expected redaction on: ${line}`)
  }

  // Curator parseCurationPlan rejects secret tags and edit fields on APPROVE
  const pkt = { mode: /** @type {const} */ ('candidates'), scope: 'ws:x', workspaceRoot: null, targets: [{ id: 't1' }], existing: [] }
  const badTags = parseCurationPlan({
    actions: [
      { id: 't1', action: 'APPROVE', tags: ['sk_live_1234567890abcdef'], reason: 'secret tag' },
    ],
  }, pkt)
  assert.equal(badTags.actions.length, 0)
  assert.equal(badTags.rejectedActions.length, 1)

  const badApproveEdit = parseCurationPlan({
    actions: [
      { id: 't1', action: 'APPROVE', title: 'Sneaky edit', reason: 'should use SUPERSEDE' },
    ],
  }, pkt)
  assert.equal(badApproveEdit.actions.length, 0)
  assert.match(badApproveEdit.rejectedActions[0].reason, /SUPERSEDE/)
})

test('M5/M6/M7/L5: root path slash, ./C:/ & :line:col & ADS, missing workspaceRoot unverified, newest skeleton first', () => {
  if (process.platform === 'win32') {
    assert.equal(resolveWorkspaceScope('C:\\').root, 'c:/')
  }
  assert.equal(parseCitedFileSpec('./C:/Windows/win.ini').ok, false)
  assert.equal(parseCitedFileSpec('src/a.js:$DATA').ok, false)
  assert.deepEqual(parseCitedFileSpec('src/a.js:10:5'), { ok: true, path: 'src/a.js' })

  const tmp = makeTempDir()
  try {
    const missingRepo = path.join(tmp, 'unmounted-repo')
    const { scope } = resolveWorkspaceScope(missingRepo)
    const fakeEntry = /** @type {any} */ ({
      scope,
      codeAnchors: [{ path: 'src/a.js', sha256: '1'.repeat(64) }],
    })
    assert.equal(verifyEntryAnchors(fakeEntry, missingRepo).status, 'unverified')

    const store = new StewardStore(':memory:')
    // L5: recallMemories without workspaceRoot reports 'unverified' (not 'none') for anchored entries
    store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: 'AnchoredNoRoot', content: 'Anchored note.', tags: ['anchorednoroot'], codeAnchors: [{ path: 'src/a.js', sha256: '1'.repeat(64) }] })
    const noRootRecall = recallMemories(store, 'AnchoredNoRoot', { scope: 'global', workspaceRoot: null })
    assert.equal(noRootRecall.results[0].anchorStatus, 'unverified')

    // M7: formatStableSkeleton keeps NEWEST digests on overflow, rendered chronologically
    for (let m = 1; m <= 12; m++) {
      const mm = String(m).padStart(2, '0')
      store.addDigest({ scope: 'global', period: `2026-${mm}`, summary: `Summary for month ${mm} `.repeat(4).trim() })
    }
    const skel = formatStableSkeleton(store, 'global', 200) // ~800 chars, fits only newest few
    assert.ok(skel.includes('[2026-12]'), 'Expected newest digest 2026-12')
    assert.ok(!skel.includes('[2026-01]'), 'Expected oldest digest 2026-01 to be dropped first')
    store.close()
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('H2/H4/H5/H8/M1/M2/L1/L3: host contracts, broken preset, allowedModels parent check, remote host, empty turn, abort guard, undefined args', async () => {
  const tmp = makeTempDir()
  const repo = path.join(tmp, 'repo')
  initFakeGitRepo(repo, '7'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  const f = path.join(repo, 'src', 'db.js')
  fs.writeFileSync(f, 'export const v = 1;\n')
  const { scope } = resolveWorkspaceScope(repo)
  const dbPath = path.join(tmp, 'host.db')

  const store = new StewardStore(dbPath)
  const cap = captureCodeAnchors(repo, ['src/db.js'])
  store.upsertEntry({ kind: 'pitfall', status: 'stale', scope, title: 'Old stale wal', content: 'Old stale body wal.', tags: ['wal'] })
  const freshDrifted = store.upsertEntry({ kind: 'pitfall', status: 'active', scope, title: 'Fresh drifted wal', content: 'WAL changed body.', tags: ['wal'], codeAnchors: cap.anchors, gitRev: cap.gitRev }).entry
  store.close()
  fs.writeFileSync(f, 'export const v = 2;\n')

  try {
    // H8: pre-existing stale entry must NOT erase Turn-1 STALE:code-changed warning on fallback path
    const ctxFallback = createMockHost(new Map([['sess-h8', repo]]))
    plugin.apply(ctxFallback, { dbPath, verifyMode: 'off', recallTopK: 5 })
    try {
      // M2: all 6 tools declare host: 'independent'
      for (const tool of ctxFallback.getTools().values()) {
        assert.equal(tool.host, 'independent', `Tool ${tool.name} missing host: 'independent'`)
      }
      // L1: missing required string args rejected cleanly (never stores "undefined")
      const prop = ctxFallback.getTool('steward_propose')
      assert.equal((await prop.execute({ kind: 'fact' }, { agent: makeAgent('h8') })).denied, true)
      assert.equal((await ctxFallback.getTool('steward_search').execute({}, { agent: makeAgent('h8') })).denied, true)
      assert.equal((await ctxFallback.getTool('steward_load').execute({}, { agent: makeAgent('h8') })).denied, true)
      assert.equal((await ctxFallback.getTool('steward_verify_recall').execute({}, { agent: makeAgent('h8') })).mode, 'denied')

      // M1: emptied decision.messages must NOT inject orphan <steward-memory>
      const uMsg = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'wal' }] }
      const emptyTurn = await ctxFallback.runPreStep({ agent: makeAgent('h8'), messages: [uMsg] }, { kind: 'enter', messages: [] })
      assert.equal(emptyTurn.messages.length, 0)

      // H8 actual assertion: Turn 1 keeps STALE:code-changed(src/db.js)
      const turn1 = await ctxFallback.runPreStep({ agent: makeAgent('h8'), messages: [uMsg] }, { kind: 'enter', messages: [uMsg] })
      const rec1 = turn1.messages.find((m) => m.source?.kind === 'steward-core:recall')
      assert.ok(rec1)
      assert.match(rec1.content[0].text, /STALE:code-changed\(src\/db\.js\)/)
      assert.match(rec1.content[0].text, /Fresh drifted wal/)
    } finally {
      await ctxFallback.dispose()
    }

    // M2: remote execution host yields host-qualified scope and workspaceRoot=null
    const ctxRemote = createMockHost(new Map(), {
      workingDirectory: {
        get: () => undefined,
        host: (session) => (session?.id === 'sess-r1' ? { id: 'ssh-a', cwd: '/workspace' } : session?.id === 'sess-r2' ? { id: 'ssh-b', cwd: '/workspace' } : undefined),
      },
    })
    plugin.apply(ctxRemote, { dbPath })
    try {
      const c1 = plugin.resolveAgentContext(ctxRemote, { id: 'r1', session: { id: 'sess-r1' } }, new Set())
      const c2 = plugin.resolveAgentContext(ctxRemote, { id: 'r2', session: { id: 'sess-r2' } }, new Set())
      assert.notEqual(c1.scope, c2.scope)
      assert.equal(c1.workspaceRoot, null)
      assert.match(c1.scope || '', /^remote:ssh-a-/)
    } finally {
      await ctxRemote.dispose()
    }

    // H2/H4/H5: broken preset rejected, missing agentPresets returns false, allowedModels rejects unapproved parent model, empty parentFamily fails closed
    const ctxGuards = createMockHost(new Map([['sess-g', repo]]), {
      subagents: { async startActivation() { throw new Error('should not be called') } },
      agentPresets: { list: async () => [{ id: 'steward-blind-reviewer', broken: 'invalid config' }, { id: 'steward-memory-agent' }] },
    })
    plugin.apply(ctxGuards, {
      dbPath,
      reviewerModels: ['anthropic/claude-sonnet-4'],
      allowedModels: ['anthropic/claude-haiku-4'],
    })
    try {
      // H2: broken reviewer preset -> ERROR
      const brBroken = await ctxGuards.getTool('steward_blind_review').execute({ goal: 'g', artifactsOrDiff: 'd' }, { agent: makeAgent('g') })
      assert.equal(brBroken.verdict, 'ERROR')
      // H4: memoryAgentModel unset & parent model (deepseek-chat) not in allowedModels -> ERROR
      const curBlocked = await ctxGuards.getTool('steward_curate').execute({ mode: 'candidates' }, { agent: makeAgent('g') })
      assert.equal(curBlocked.mode, 'error')
      assert.match(curBlocked.reason, /allowedModels/)
      // L2: internal subagent denied by steward_blind_review caller guard
      const brInternal = await ctxGuards.getTool('steward_blind_review').execute({ goal: 'g', artifactsOrDiff: 'd' }, { agent: makeAgent('sub', { agentPreset: 'steward-memory-agent' }) })
      assert.equal(brInternal.verdict, 'ERROR')
    } finally {
      await ctxGuards.dispose()
    }

    // H5: empty/unknown parentFamily fails closed to INCONCLUSIVE
    const ctxFam = createMockHost(new Map([['sess-f', repo]]), {
      subagents: { async startActivation() { throw new Error('should not be called') } },
      agentPresets: { list: async () => [{ id: 'steward-blind-reviewer' }] },
    })
    plugin.apply(ctxFam, { dbPath, reviewerModels: ['anthropic/claude-sonnet-4'] })
    try {
      const brUnknown = await ctxFam.getTool('steward_blind_review').execute(
        { goal: 'g', artifactsOrDiff: 'd' },
        { agent: makeAgent('f', { model: { current: () => undefined } }) },
      )
      assert.equal(brUnknown.verdict, 'INCONCLUSIVE')
      assert.equal(brUnknown.crossFamily, false)
    } finally {
      await ctxFam.dispose()
    }

    // L3 check: MAX_VERIFY_CANDIDATES exported as 6
    assert.equal(MAX_VERIFY_CANDIDATES, 6)
    void freshDrifted
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('H9/H10/M3/M8: CLI node:util parseArgs ordering, restore/reject guards, global curate-packet/apply-plan, and unbounded apply-plan', () => {
  const tmp = makeTempDir()
  const repo = path.join(tmp, 'cli-repo')
  initFakeGitRepo(repo, '8'.repeat(40))
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true })
  fs.writeFileSync(path.join(repo, 'src', 'x.js'), 'export const x = 1;\n')
  const dbPath = path.join(tmp, 'cli.db')
  const planPath = path.join(tmp, 'plan.json')
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }))

  try {
    const store = new StewardStore(dbPath)
    const cap = captureCodeAnchors(repo, ['src/x.js'])
    const staleAnchored = store.upsertEntry({ kind: 'pitfall', status: 'stale', scope: resolveWorkspaceScope(repo).scope, title: 'AnchoredStale', content: 'Needs cwd.', codeAnchors: cap.anchors, gitRev: cap.gitRev }).entry
    const lockedActive = store.upsertEntry({ kind: 'rule', status: 'active', scope: 'global', locked: true, title: 'LockedRule', content: 'Stay active.' }).entry
    const disputed = store.upsertEntry({ kind: 'fact', status: 'disputed', scope: 'global', title: 'DisputedF', content: 'Check force.' }).entry
    const staleSimple = store.upsertEntry({ kind: 'fact', status: 'stale', scope: 'global', title: 'SimpleStale', content: 'Restore with force.' }).entry
    const globalCand = store.upsertEntry({ kind: 'rule', status: 'candidate', scope: 'global', title: 'GlobalCand', content: 'Approve global.' }).entry
    // Create 35 active entries in global to exceed old 30-cap in apply-plan
    let entry35 = null
    for (let i = 0; i < 35; i++) {
      entry35 = store.upsertEntry({ kind: 'fact', status: 'active', scope: 'global', title: `OldAct ${i}`, content: `Body ${i}` }).entry
    }
    store.close()

    // H9: boolean flag BEFORE positional works cleanly
    const searchRes = runCli('search', '--include-stale', 'AnchoredStale', '--cwd', repo)
    assert.ok(searchRes.results.length >= 1)
    const appRes = runCli('approve', '--force', disputed.id)
    assert.equal(appRes.status, 'active')
    const restRes = runCli('restore', '--force', staleSimple.id)
    assert.equal(restRes.status, 'active')

    // H10: restore anchored without --cwd refused; reject locked/active refused
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'restore', staleAnchored.id], { stdio: 'pipe' }))
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'reject', lockedActive.id], { stdio: 'pipe' }))

    // M3: --scope global --allow-global works AND handles >30 existing entries without cap rejection
    const gPkt = runCli('curate-packet', '--scope', 'global', '--mode', 'candidates')
    assert.equal(gPkt.scope, 'global')
    assert.ok(gPkt.targets.some((t) => t.id === globalCand.id))

    fs.writeFileSync(planPath, JSON.stringify({
      mode: 'candidates',
      actions: [{ id: globalCand.id, action: 'SUPERSEDE', targetId: entry35.id, title: 'Replaced35', content: 'Updated beyond 30 cap.' }],
    }))
    const gApplied = runCli('apply-plan', '--allow-global', planPath, '--scope', 'global')
    assert.equal(gApplied.applied.length, 1)
    assert.equal(gApplied.rejectedActions.length, 0)

    // Invalid plan mode fails closed
    fs.writeFileSync(planPath, JSON.stringify({ mode: 'bogus', actions: [] }))
    assert.throws(() => execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'apply-plan', planPath, '--scope', 'global'], { stdio: 'pipe' }))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
