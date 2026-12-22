// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as plugin from '../src/index.js';
import { formatTurnRecall, recallMemories } from '../src/retrieval.js';
import {
  StewardStore,
  captureCodeAnchors,
  parseCitedFileSpec,
  readGitHeadRev,
  resolveWorkspaceScope,
  verifyEntryAnchors,
} from '../src/store.js';
import { MAX_ANCHORS_PER_ENTRY, MAX_ANCHOR_FILE_BYTES } from '../src/types.js';

const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

/** @param {string} [prefix] */
function makeTempDir(prefix = 'steward-anchors-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** @param {string} repoDir @param {string} [sha] */
function initFakeGitRepo(repoDir, sha = 'a'.repeat(40)) {
  fs.mkdirSync(path.join(repoDir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(repoDir, '.git', 'refs', 'heads', 'main'), `${sha}\n`);
}

function createMockHost(workingDirs = new Map()) {
  const events = new Map();
  const sections = new Map();
  const tools = new Map();
  const services = new Map();
  const effects = [];

  services.set('workingDirectory', {
    get: (session) => workingDirs.get(session?.id),
    host: () => undefined,
  });

  return {
    logger: { warn: () => {}, info: () => {} },
    get: (key) => services.get(key),
    effect(fn) {
      const gen = fn();
      const cleanups = [];
      let step = gen.next();
      while (!step.done) {
        if (typeof step.value === 'function') cleanups.push(step.value);
        step = gen.next();
      }
      effects.push(cleanups);
    },
    systemPrompt: {
      section(def) {
        sections.set(def.name, def);
        return () => sections.delete(def.name);
      },
    },
    on(eventName, handler) {
      if (!events.has(eventName)) events.set(eventName, []);
      events.get(eventName).push(handler);
      return () => {
        const list = events.get(eventName);
        const idx = list ? list.indexOf(handler) : -1;
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    getTool: (n) => tools.get(n),
    async runPreStep(payload, nextDecision) {
      const handlers = [...(events.get('agent/pre-step') || [])];
      let idx = 0;
      const next = async () => (idx >= handlers.length ? nextDecision : handlers[idx++](payload, next));
      return next();
    },
    async dispose() {
      for (const cleanups of effects.splice(0).reverse()) {
        for (const fn of cleanups.reverse()) await fn();
      }
    },
  };
}

function makeAgent(id) {
  return {
    id,
    session: { id: `sess-${id}`, snapshotEvents: () => [] },
    model: { current: () => ({ provider: 'deepseek', model: 'deepseek-chat' }) },
  };
}

test('legacy v0.2.1 SQLite schema migrates in place without data loss', () => {
  const tmp = makeTempDir();
  const dbPath = path.join(tmp, 'legacy.db');
  try {
    // Create old entries table lacking code_anchors and git_rev
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE entries (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'global',
        title TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, sha256 TEXT NOT NULL,
        source_ref TEXT NOT NULL DEFAULT '', error_signature TEXT, embedding BLOB, model_sig TEXT,
        locked INTEGER NOT NULL DEFAULT 0, supersedes_id TEXT, hits INTEGER NOT NULL DEFAULT 0,
        last_hit_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, sha256)
      );
      INSERT INTO entries (id, kind, status, scope, title, content, search_text, sha256, created_at, updated_at)
      VALUES ('old-1', 'rule', 'active', 'global', 'Legacy rule', 'Preserve me during migration.', 'legacy rule preserve', 'deadbeef', 1000, 1000);
    `);
    raw.close();

    const store = new StewardStore(dbPath);
    try {
      const migrated = store.getEntry('old-1');
      assert.ok(migrated);
      assert.equal(migrated.title, 'Legacy rule');
      assert.equal(migrated.content, 'Preserve me during migration.');
      assert.deepEqual(migrated.codeAnchors, []);
      assert.equal(migrated.gitRev, null);

      // New writes with anchors persist cleanly on the migrated DB
      const { entry } = store.upsertEntry({
        kind: 'pitfall',
        status: 'active',
        scope: 'global',
        title: 'Anchored entry',
        content: 'Has anchors.',
        codeAnchors: [{ path: 'src/app.js', sha256: '1'.repeat(64), symbol: 'boot' }],
        gitRev: 'b'.repeat(40),
      });
      const reloaded = store.getEntry(entry.id);
      assert.ok(reloaded);
      assert.deepEqual(reloaded.codeAnchors, [{ path: 'src/app.js', sha256: '1'.repeat(64), symbol: 'boot' }]);
      assert.equal(reloaded.gitRev, 'b'.repeat(40));
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('pure-FS readGitHeadRev supports standard HEAD, detached HEAD, packed-refs, and worktrees', () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    initFakeGitRepo(repo, '1'.repeat(40));
    assert.equal(readGitHeadRev(repo), '1'.repeat(40));

    // Detached HEAD
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), `${'2'.repeat(40)}\n`);
    assert.equal(readGitHeadRev(repo), '2'.repeat(40));

    // packed-refs fallback
    fs.unlinkSync(path.join(repo, '.git', 'refs', 'heads', 'main'));
    fs.writeFileSync(path.join(repo, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    fs.writeFileSync(path.join(repo, '.git', 'packed-refs'), `# pack-refs\n${'3'.repeat(40)} refs/heads/main\n`);
    assert.equal(readGitHeadRev(repo), '3'.repeat(40));

    // Linked worktree with gitdir + commondir
    const wt = path.join(tmp, 'worktree');
    const wtGitDir = path.join(repo, '.git', 'worktrees', 'wt1');
    fs.mkdirSync(wtGitDir, { recursive: true });
    fs.mkdirSync(wt, { recursive: true });
    fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
    fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    fs.writeFileSync(path.join(wtGitDir, 'HEAD'), 'ref: refs/heads/main\n');
    assert.equal(readGitHeadRev(wt), '3'.repeat(40));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('parseCitedFileSpec & captureCodeAnchors enforce path containment, max anchors, and size caps', () => {
  const tmp = makeTempDir();
  try {
    const repo = path.join(tmp, 'repo');
    const outside = path.join(tmp, 'secret.txt');
    initFakeGitRepo(repo, 'c'.repeat(40));
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'src', 'store.js'), 'export const answer = 42;\n');
    fs.writeFileSync(path.join(repo, 'src', 'big.bin'), Buffer.alloc(MAX_ANCHOR_FILE_BYTES + 1));
    fs.writeFileSync(outside, 'outside-secret\n');

    // Valid spec parsing
    assert.deepEqual(parseCitedFileSpec('src\\store.js:L10-L20'), { ok: true, path: 'src/store.js' });
    assert.deepEqual(parseCitedFileSpec('src/store.js:58-72'), { ok: true, path: 'src/store.js' });
    assert.deepEqual(parseCitedFileSpec('src/store.js#resolveWorkspaceScope'), { ok: true, path: 'src/store.js', symbol: 'resolveWorkspaceScope' });

    // Unsafe specs rejected
    assert.equal(parseCitedFileSpec('../secret.txt').ok, false);
    assert.equal(parseCitedFileSpec('src/../../secret.txt').ok, false);
    assert.equal(parseCitedFileSpec('/etc/passwd').ok, false);
    assert.equal(parseCitedFileSpec('C:\\Windows\\System32\\drivers\\etc\\hosts').ok, false);
    assert.equal(parseCitedFileSpec('src/foo\0bar.js').ok, false);

    const captured = captureCodeAnchors(repo, [
      'src/store.js:L1-L2',
      'src/store.js#dupShouldDedupe',
      '../secret.txt',
      path.resolve(outside),
      'src/missing.js',
      'src/big.bin',
      'src',
    ]);
    assert.equal(captured.anchors.length, 1);
    assert.equal(captured.anchors[0].path, 'src/store.js');
    assert.equal(captured.anchors[0].sha256.length, 64);
    assert.equal(captured.gitRev, 'c'.repeat(40));
    assert.equal(captured.rejected.length, 5);

    // Optional symlink escape test (skip only if OS denies symlink creation without privileges)
    const linkPath = path.join(repo, 'src', 'escape-link.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outside, linkPath);
      symlinkCreated = true;
    } catch (err) {
      if (!(err && (err.code === 'EPERM' || err.code === 'EACCES'))) throw err;
    }
    if (symlinkCreated) {
      const symRes = captureCodeAnchors(repo, ['src/escape-link.txt']);
      assert.equal(symRes.anchors.length, 0);
      assert.equal(symRes.rejected.length, 1);
      assert.equal(symRes.rejected[0].reason, 'invalid');
    }

    // Exceeds max anchors cap
    const manyFiles = [];
    for (let i = 0; i <= MAX_ANCHORS_PER_ENTRY; i++) {
      const f = `src/f${i}.js`;
      fs.writeFileSync(path.join(repo, f), `export const v = ${i};\n`);
      manyFiles.push(f);
    }
    const capped = captureCodeAnchors(repo, manyFiles);
    assert.equal(capped.anchors.length, MAX_ANCHORS_PER_ENTRY);
    assert.equal(capped.rejected.length, 1);
    assert.equal(capped.rejected[0].reason, 'exceeds max anchors');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('O(1) hash invalidation auto-stales drifted entries, discounts score, skips hits, protects locked, and isolates scopes', () => {
  const tmp = makeTempDir();
  try {
    const repoA = path.join(tmp, 'repo-a');
    const repoB = path.join(tmp, 'repo-b');
    initFakeGitRepo(repoA, 'd'.repeat(40));
    initFakeGitRepo(repoB, 'e'.repeat(40));
    fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });
    const fileA = path.join(repoA, 'src', 'auth.js');
    const fileDel = path.join(repoA, 'src', 'legacy.js');
    const fileFresh = path.join(repoA, 'src', 'token.js');
    fs.writeFileSync(fileA, 'export function verifyToken() { return true; }\n');
    fs.writeFileSync(fileDel, 'export function oldAuth() {}\n');
    fs.writeFileSync(fileFresh, 'export function freshAuth() { return true; }\n');
    fs.writeFileSync(path.join(repoB, 'src', 'auth.js'), 'export const completelyDifferent = true;\n');

    const { scope: scopeA, root: rootA } = resolveWorkspaceScope(repoA);
    const { scope: scopeB, root: rootB } = resolveWorkspaceScope(repoB);
    const store = new StewardStore(path.join(tmp, 'memory.db'));
    try {
      const capA = captureCodeAnchors(repoA, ['src/auth.js']);
      const capFresh = captureCodeAnchors(repoA, ['src/token.js']);
      const capDel = captureCodeAnchors(repoA, ['src/legacy.js']);

      const driftedEntry = store.upsertEntry({
        kind: 'pitfall', status: 'active', scope: scopeA,
        title: 'auth verify token pitfall', content: 'verifyToken auth token edge case must check expiry.',
        tags: ['auth', 'token'], codeAnchors: capA.anchors, gitRev: capA.gitRev,
      }).entry;
      const freshEntry = store.upsertEntry({
        kind: 'pitfall', status: 'active', scope: scopeA,
        title: 'auth token fresh check', content: 'verifyToken auth token fresh note.',
        tags: ['auth', 'token'], codeAnchors: capFresh.anchors, gitRev: capFresh.gitRev,
      }).entry;
      const lockedEntry = store.upsertEntry({
        kind: 'rule', status: 'active', scope: scopeA, locked: true,
        title: 'locked auth invariant', content: 'verifyToken auth invariant must never fail open.',
        tags: ['auth', 'token'], codeAnchors: capA.anchors, gitRev: capA.gitRev,
      }).entry;
      const deletedEntry = store.upsertEntry({
        kind: 'fact', status: 'active', scope: scopeA,
        title: 'deleted legacy module', content: 'oldAuth legacy module location.',
        tags: ['legacy'], codeAnchors: capDel.anchors, gitRev: capDel.gitRev,
      }).entry;

      // Unanchored future plan / preference in the same workspace is unaffected by code changes
      const planEntry = store.upsertEntry({
        kind: 'rule', status: 'active', scope: scopeA,
        title: 'auth future plan', content: 'verifyToken auth future plan: migrate to OIDC next quarter.',
        tags: ['auth', 'plan'],
      }).entry;

      // Fresh check
      const freshRecall = recallMemories(store, 'verifyToken auth token', {
        scope: scopeA, workspaceRoot: rootA, recordHits: true, topK: 3,
      });
      assert.equal(freshRecall.results.find((r) => r.entry.id === driftedEntry.id)?.anchorStatus, 'fresh');
      const freshFmt = formatTurnRecall(store, 'verifyToken auth token', {
        scope: scopeA, workspaceRoot: rootA, topK: 3,
      });
      assert.match(freshFmt.text, /current repository code and tests take precedence/);
      assert.match(freshFmt.text, /future plans without file anchors/);
      assert.match(freshFmt.text, /\(ref: src\/token\.js\)|\(ref: src\/auth\.js\)/);

      // Cross-repo / global safety: verifying repoA entry against repoB returns 'unverified'
      assert.equal(verifyEntryAnchors(driftedEntry, rootB).status, 'unverified');
      const globalAnchored = store.upsertEntry({
        kind: 'rule', status: 'active', scope: 'global',
        title: 'global rule', content: 'Global note.',
        codeAnchors: capA.anchors,
      }).entry;
      assert.equal(verifyEntryAnchors(globalAnchored, rootA).status, 'unverified');
      assert.notEqual(scopeA, scopeB);

      // Mutate fileA and delete fileDel
      fs.writeFileSync(fileA, 'export function verifyToken(strict) { return Boolean(strict); }\n');
      fs.unlinkSync(fileDel);

      const hitsBefore = store.getEntry(driftedEntry.id)?.hits ?? 0;
      const freshHitsBefore = store.getEntry(freshEntry.id)?.hits ?? 0;

      // First recall after mutation: auto-stales driftedEntry, discounts score so freshEntry outranks it, skips hit recording
      const driftRecall = recallMemories(store, 'verifyToken auth token', {
        scope: scopeA, workspaceRoot: rootA, persistStaleOnDrift: true, recordHits: true, topK: 5,
      });
      assert.equal(driftRecall.results[0].entry.id, freshEntry.id);
      assert.equal(driftRecall.results[0].anchorStatus, 'fresh');
      const dItem = driftRecall.results.find((r) => r.entry.id === driftedEntry.id);
      assert.ok(dItem);
      assert.equal(dItem.anchorStatus, 'drifted');
      assert.equal(dItem.driftedAnchors[0].reason, 'modified');
      assert.equal(store.getEntry(driftedEntry.id)?.status, 'stale');
      assert.equal(store.getEntry(driftedEntry.id)?.hits, hitsBefore);
      assert.equal(store.getEntry(freshEntry.id)?.hits, freshHitsBefore + 1);

      // Locked entry stays active in DB but reports drifted
      assert.equal(store.getEntry(lockedEntry.id)?.status, 'active');
      const lItem = driftRecall.results.find((r) => r.entry.id === lockedEntry.id);
      assert.equal(lItem?.anchorStatus, 'drifted');

      // Formatting warning tags & maxChars budget
      const driftFmt = formatTurnRecall(store, 'verifyToken auth token', {
        scope: scopeA, workspaceRoot: rootA, includeStale: true, maxChars: 1800, topK: 5,
      });
      assert.match(driftFmt.text, /STALE:code-changed\(src\/auth\.js\)/);
      assert.match(driftFmt.text, /CODE-CHANGED\(src\/auth\.js\)/);
      assert.match(driftFmt.text, /\[cited code changed; verify against current code first\]/);
      assert.ok(driftFmt.text.length <= 1800);

      // Second default recall (includeStale: false) excludes the staled entry
      const afterStale = recallMemories(store, 'verifyToken auth token', {
        scope: scopeA, workspaceRoot: rootA, includeStale: false, topK: 5,
      });
      assert.ok(!afterStale.results.some((r) => r.entry.id === driftedEntry.id));

      // Missing file detection
      assert.deepEqual(verifyEntryAnchors(deletedEntry, rootA), {
        status: 'drifted',
        drifted: [{ path: 'src/legacy.js', reason: 'missing' }],
      });

      // Unanchored future plan / preference stays active and anchorStatus='none' after repo edits
      const planRecall = recallMemories(store, 'auth future plan OIDC', {
        scope: scopeA, workspaceRoot: rootA, persistStaleOnDrift: true, topK: 3,
      });
      const pItem = planRecall.results.find((r) => r.entry.id === planEntry.id);
      assert.ok(pItem);
      assert.equal(pItem.anchorStatus, 'none');
      assert.equal(store.getEntry(planEntry.id)?.status, 'active');
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('host steward_propose, steward_load, and agent/pre-step enforce admission guards and code-first invalidation', async () => {
  const tmp = makeTempDir();
  const repo = path.join(tmp, 'proj');
  initFakeGitRepo(repo, 'f'.repeat(40));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const targetFile = path.join(repo, 'src', 'db.js');
  fs.writeFileSync(targetFile, 'export const WAL = true;\n');

  const dbPath = path.join(tmp, 'memory.db');
  const ctx = createMockHost(new Map([['sess-dev', repo]]));
  plugin.apply(ctx, { dbPath });
  try {
    const devAgent = makeAgent('dev');
    const propose = ctx.getTool('steward_propose');
    const load = ctx.getTool('steward_load');

    // Secret guard blocks raw secrets
    const secretRes = await propose.execute({
      kind: 'pitfall', title: 'Bad token', content: 'Used key sk-1234567890abcdefghijklmnop in prod',
    }, { agent: devAgent });
    assert.equal(secretRes.denied, true);
    assert.match(secretRes.reason, /secret/i);

    // Oversized / empty guards
    const emptyRes = await propose.execute({ kind: 'pitfall', title: '   ', content: 'valid' }, { agent: devAgent });
    assert.equal(emptyRes.denied, true);
    const hugeRes = await propose.execute({ kind: 'pitfall', title: 'ok', content: 'x'.repeat(4001) }, { agent: devAgent });
    assert.equal(hugeRes.denied, true);

    // Invalid citedFiles fails closed
    const badCite = await propose.execute({
      kind: 'pitfall', title: 'Missing ref', content: 'Details', citedFiles: ['src/nope.js'],
    }, { agent: devAgent });
    assert.equal(badCite.denied, true);
    assert.equal(badCite.rejected.length, 1);

    // Missing citedFiles on workspace pitfall returns advisory warning (non-blocking)
    const noCite = await propose.execute({
      kind: 'pitfall', title: 'Unanchored pitfall', content: 'Do not forget timeout.',
    }, { agent: devAgent });
    assert.equal(noCite.entry.status, 'candidate');
    assert.ok(Array.isArray(noCite.warnings) && noCite.warnings.length >= 1);

    // Valid citedFiles captures SHA-256 + gitRev
    const okCite = await propose.execute({
      kind: 'pitfall', title: 'WAL db pragma pitfall', content: 'Must keep WAL pragma enabled on sqlite init.',
      citedFiles: ['src/db.js#WAL'], tags: ['sqlite', 'wal'],
    }, { agent: devAgent });
    assert.equal(okCite.entry.status, 'candidate');
    assert.equal(okCite.entry.codeAnchors.length, 1);
    assert.equal(okCite.entry.codeAnchors[0].path, 'src/db.js');
    assert.equal(okCite.entry.codeAnchors[0].symbol, 'WAL');
    assert.equal(okCite.entry.gitRev, 'f'.repeat(40));
    assert.equal(okCite.warnings, undefined);

    // Approve via CLI
    execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, 'approve', okCite.entry.id, '--cwd', repo], { encoding: 'utf8' });

    // steward_load reports fresh anchorVerification
    const loadedFresh = await load.execute({ id: okCite.entry.id }, { agent: devAgent });
    assert.equal(loadedFresh.anchorVerification.status, 'fresh');

    // Modify cited file and verify agent/pre-step turn 1 warns + auto-stales, turn 2 excludes it
    fs.writeFileSync(targetFile, 'export const WAL = false;\n');
    const loadedDrift = await load.execute({ id: okCite.entry.id }, { agent: devAgent });
    assert.equal(loadedDrift.anchorVerification.status, 'drifted');

    const userMsg1 = { id: 'u1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sqlite WAL pragma init' }] };
    const turn1 = await ctx.runPreStep({ agent: devAgent, messages: [userMsg1] }, { kind: 'enter', messages: [userMsg1] });
    const recall1 = turn1.messages.find((m) => m.source?.kind === 'steward-core:recall');
    assert.ok(recall1);
    assert.match(recall1.content[0].text, /STALE:code-changed\(src\/db\.js\)/);
    assert.match(recall1.content[0].text, /current repository code and tests take precedence/);
    assert.match(recall1.content[0].text, /future plans without file anchors/);

    const userMsg2 = { id: 'u2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'sqlite WAL pragma init' }] };
    const turn2 = await ctx.runPreStep({ agent: devAgent, messages: [userMsg2] }, { kind: 'enter', messages: [userMsg2] });
    assert.equal(turn2.messages.find((m) => m.source?.kind === 'steward-core:recall'), undefined);
  } finally {
    await ctx.dispose();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('CLI verify, read-only search --cwd, sleep --cwd, and supersede --cited-files work end-to-end', () => {
  const tmp = makeTempDir();
  const repo = path.join(tmp, 'cli-repo');
  initFakeGitRepo(repo, '9'.repeat(40));
  fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
  const file1 = path.join(repo, 'src', 'router.js');
  const file2 = path.join(repo, 'src', 'handler.js');
  fs.writeFileSync(file1, 'export const route = "/v1";\n');
  fs.writeFileSync(file2, 'export const handle = () => "ok";\n');

  const dbPath = path.join(tmp, 'cli.db');
  const runCli = (...args) => JSON.parse(execFileSync(process.execPath, [CLI_PATH, '--db', dbPath, ...args], { encoding: 'utf8' }));
  try {
    const { scope } = resolveWorkspaceScope(repo);
    const store = new StewardStore(dbPath);
    const cap = captureCodeAnchors(repo, ['src/router.js']);
    const oldEntry = store.upsertEntry({
      kind: 'fact', status: 'active', scope,
      title: 'router v1 endpoint', content: 'Router serves /v1 endpoint.',
      tags: ['router'], codeAnchors: cap.anchors, gitRev: cap.gitRev,
    }).entry;
    store.close();

    // Mutate file1
    fs.writeFileSync(file1, 'export const route = "/v2";\n');

    // Read-only CLI search shows drifted without mutating status
    const searchRes = runCli('search', 'router endpoint', '--cwd', repo);
    assert.equal(searchRes.results[0].anchorStatus, 'drifted');
    assert.equal(searchRes.results[0].entry.status, 'active');

    // Dry-run verify reports drifted without applying
    const dryRun = runCli('verify', '--cwd', repo);
    assert.equal(dryRun.checked, 1);
    assert.deepEqual(dryRun.drifted, [oldEntry.id]);
    assert.deepEqual(dryRun.markedStale, []);

    // sleep --cwd applies anchor drift downgrade
    const sleepRes = runCli('sleep', '--cwd', repo);
    assert.deepEqual(sleepRes.anchorStaled, [oldEntry.id]);

    // Verify DB status is now stale
    const checkStore = new StewardStore(dbPath);
    assert.equal(checkStore.getEntry(oldEntry.id)?.status, 'stale');
    checkStore.close();

    // supersede --cwd --cited-files rebinds new anchors and marks old superseded
    const sup = runCli(
      'supersede', oldEntry.id,
      '--cwd', repo,
      '--title', 'router v2 endpoint',
      '--content', 'Router now serves /v2 via handler.',
      '--cited-files', 'src/router.js,src/handler.js',
    );
    assert.equal(sup.oldId, oldEntry.id);
    assert.equal(sup.newEntry.codeAnchors.length, 2);
    assert.equal(sup.newEntry.gitRev, '9'.repeat(40));

    // verify --apply reports fresh for the superseded replacement
    const afterVerify = runCli('verify', '--cwd', repo, '--apply');
    assert.equal(afterVerify.checked, 1);
    assert.equal(afterVerify.fresh, 1);
    assert.equal(afterVerify.drifted.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
