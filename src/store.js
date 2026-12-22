// @ts-check
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  ENTRY_KINDS,
  ENTRY_STATUSES,
  IMMUNE_DECAY_KINDS,
  MAX_ANCHORS_PER_ENTRY,
  MAX_ANCHOR_FILE_BYTES,
  MAX_TAGS_PER_ENTRY,
  TRUST_LEVELS,
} from './types.js';

const MAX_NEIGHBORS = 24;
const MS_DAY = 86_400_000;
const PURE_DATE_RE = /^(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{6,8})$/;
const PURE_NUM_RE = /^\d+(?:\.\d+)?$/;
const STOP_TAGS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'are', 'was', 'were',
  'not', 'but', 'have', 'has', 'had', 'will', 'can', 'may', 'use', 'used',
  'using', 'into', 'when', 'where', 'what', 'which', 'who', 'how', 'all', 'any',
]);

/** @param {string} text @returns {string} */
export const contentSha256 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex');

/** @param {string} model @param {number} dim @returns {string} */
export const computeModelSig = (model, dim) => contentSha256(`${model}:${dim}`).slice(0, 16);

/** @param {string} text @returns {string} */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '[REDACTED]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^:\s/@?#]+:[^\s/?#"')]+@/gi, '$1[REDACTED]@')
    .replace(/(^|[\s"'`,;{[(])((?:proxy-)?authorization["']?\s*:\s*["']?(?:bearer|basic|token|digest)\s+)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s"'`,;)}\]]+)/gi, '$1$2[REDACTED]')
    .replace(/(^|[\s"'`,;{[(])((?:proxy-)?authorization["']?\s*:\s*["']?)(?!\[REDACTED\])(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/-]{12,}=*/gi, '$1$2[REDACTED]')
    .replace(/(\bBearer\s+)(?!\[REDACTED\])(?:(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/-]{8,}=*|[A-Za-z0-9._~+/-]{16,}=*)/gi, '$1[REDACTED]')
    .replace(/(^|[\s"'`,;{[(])((?:x-api-key|x-auth-token|x-access-token|private-token|api-key)["']?\s*:\s*["']?)(?:\[REDACTED\]|"[^"]*"|'[^']*'|[^\s"'`,;)}\]]+)/gi, '$1$2[REDACTED]')
    .replace(/(^|[\s"'`,;{[(])((?:set-)?cookie["']?\s*:\s*["']?)(?=[A-Za-z0-9_.-]+\s*=)(?:[^\r\n"'`}]+)/gi, '$1$2[REDACTED]')
    .replace(/([?&](?:token|access_token|api[_-]?key|apikey|secret|client_secret|private_token|password|passwd|auth|jwt|bearer|session|signature|x-amz-signature)=)[^&\s"'`]+/gi, '$1[REDACTED]')
    .replace(/(--(?:token|api-key|apikey|secret|password|passwd|auth|bearer|client-secret)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/(["']?(?:api[_-]?key|client_secret|access_token|private_key|refresh_token|secret|password|passwd|db_pass|auth_token|token)["']?\s*:\s*)(?!\[REDACTED\]|true\b|false\b|null\b)(?:"[^"]*"|'[^']*'|[^\s"'`,;)}\]]+)/gi, '$1[REDACTED]')
    .replace(/(\b(?!(?:MAX_TOKEN|MIN_TOKEN|USE_CREDENTIALS|TOKEN_LIMIT|TOKEN_COUNT)=)(?:[A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIALS?))=)(?!(?:true|false|null|none|include|omit|same-origin)(?:$|[\s"'`,;)}\]]))(?:"[^"]*"|'[^']*'|\S+)/g, '$1[REDACTED]')
    .replace(/(\b(?:api[_-]?key|secret|password|passwd|access_token|private_key|db_pass|client_secret)=)(?!(?:true|false|null|none|include|omit|same-origin)(?:$|[\s"'`,;)}\]]))(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]')
    .replace(/(?<![A-Za-z0-9])(?:sk-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{20,}|hf_[A-Za-z0-9]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,})/g, '[REDACTED]')
    .replace(/https?:\/\/(?:hooks\.slack\.com|discord(?:app)?\.com\/api\/webhooks)\/\S+/gi, '[REDACTED]')
    .replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED]');
}

/** @param {string} dirPath @returns {string} */
function findGitRoot(dirPath) {
  let current = resolve(dirPath);
  while (true) {
    if (existsSync(join(current, '.git'))) return current;
    const parent = dirname(current);
    if (parent === current) return resolve(dirPath);
    current = parent;
  }
}

/**
 * Single source of truth for workspace scope derivation shared by Host and CLI.
 * Walks up to the nearest `.git` root (or uses the directory itself) and canonicalizes
 * Windows drive/path casing so Host and CLI always compute identical scope IDs.
 * @param {string} dirPath
 * @returns {{ scope: string, root: string }}
 */
export function resolveWorkspaceScope(dirPath) {
  let initial = resolve(String(dirPath ?? process.cwd()));
  if (existsSync(initial)) {
    try { initial = realpathSync(initial); } catch { /* fall back to lexical path */ }
  }
  let root = initial;
  try {
    root = findGitRoot(initial);
  } catch {
    root = initial;
  }
  if (existsSync(root)) {
    try { root = realpathSync(root); } catch { /* fall back to lexical path */ }
  }
  const trimmed = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const withRootSlash = trimmed === '' ? '/' : (/^[A-Za-z]:$/.test(trimmed) ? `${trimmed}/` : trimmed);
  const canonical = (process.platform === 'win32' || /^[A-Za-z]:\//.test(withRootSlash))
    ? withRootSlash.toLowerCase()
    : withRootSlash;
  const base = posix.basename(canonical).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'root';
  const hash = contentSha256(canonical).slice(0, 8);
  return { scope: `ws:${base}-${hash}`, root: canonical };
}

/** @param {string | string[]} scopeOrScopes @returns {string[]} */
function normalizeScopes(scopeOrScopes) {
  const list = Array.isArray(scopeOrScopes) ? scopeOrScopes : [scopeOrScopes];
  return Array.from(new Set(list.map((s) => String(s ?? '').trim()).filter(Boolean)));
}

/** @param {string} command @param {string} errorText @returns {{ signature: string, summary: string }} */
export function normalizeErrorSignature(command, errorText) {
  const clean = (s) => redactSecrets(s)
    .replace(/file:\/\/\/(?:[A-Za-z]:)?[^\s'",;)\]}]+?(?=:\d+:\d+\b|[\s'",;)\]}]|$)/gi, '<PATH>')
    .replace(/(?<![A-Za-z])[A-Za-z]:[\\/](?:[^\\/:*?"<>|\r\n]+[\\/])*[^\\/:*?"<>|\s'",;)\]}]+/g, '<PATH>')
    .replace(/(?<![:\w])\/(?:[\w.-]+\/)+[\w.-]+/g, '<PATH>')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<TS>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/0x[0-9a-fA-F]+/g, '<HEX>')
    .replace(/:\d+:\d+\b/g, ':<LINE>:<COL>')
    .replace(/\bline\s+\d+\b/gi, 'line <N>')
    .replace(/\b(?:col|column)\s+\d+\b/gi, 'col <N>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|us|ns|s)\b/g, '<DUR>')
    .replace(/\bpid[=:\s]+\d+\b/gi, 'pid=<PID>')
    .replace(/\s+/g, ' ').trim();
  const cmd = clean(command);
  const err = clean(errorText);
  return {
    signature: contentSha256(`${cmd.toLowerCase()}\n${err.toLowerCase()}`).slice(0, 16),
    summary: (cmd ? `${cmd} -> ${err}` : err).slice(0, 240),
  };
}

/** @param {string[] | null | undefined} rawTags @param {string} [text] @returns {string[]} */
export function extractCleanTags(rawTags, text = '') {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    if (out.length >= MAX_TAGS_PER_ENTRY) return;
    const t = String(raw ?? '').trim().replace(/\s+/g, '-').toLowerCase();
    if (!t || t.length < 2 || t.length > 48 || PURE_DATE_RE.test(t) || PURE_NUM_RE.test(t)) return;
    if (/^[^\p{L}\p{N}]+$/u.test(t) || STOP_TAGS.has(t) || seen.has(t)) return;
    seen.add(t);
    out.push(t);
  };
  if (Array.isArray(rawTags)) rawTags.forEach(add);
  if (text && out.length < 8) {
    const matches = String(text).toLowerCase().match(/[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+|[a-z]{3,24}\d*|\p{Script=Han}{2,4}/gu) || [];
    for (const m of matches) {
      if (out.length >= Math.min(12, MAX_TAGS_PER_ENTRY)) break;
      add(m);
    }
  }
  return out;
}

/** @param {string} text @returns {string} */
export function cjkCodeBigrams(text) {
  const lower = String(text ?? '').toLowerCase();
  const tokens = new Set();
  for (const m of lower.matchAll(/[a-z0-9][a-z0-9_.-]*/g)) {
    const tok = m[0];
    if (tok.length >= 2) tokens.add(tok);
    if (/[_.-]/.test(tok)) for (const p of tok.split(/[_.-]+/)) if (p.length >= 2) tokens.add(p);
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff\u3400-\u4dbf]+/g)) {
    const run = m[0];
    if (run.length === 1) tokens.add(run);
    else for (let i = 0; i < run.length - 1; i++) tokens.add(run.slice(i, i + 2));
  }
  return Array.from(tokens).join(' ');
}

/** @param {Float32Array | number[] | Uint8Array | null | undefined} emb @returns {Uint8Array | null} */
function serializeEmbedding(emb) {
  if (!emb) return null;
  if (emb instanceof Float32Array) return new Uint8Array(emb.buffer.slice(emb.byteOffset, emb.byteOffset + emb.byteLength));
  if (Array.isArray(emb)) return new Uint8Array(Float32Array.from(emb).buffer);
  return emb instanceof Uint8Array ? new Uint8Array(emb) : null;
}

/** @param {unknown} blob @returns {Float32Array | null} */
export function deserializeEmbedding(blob) {
  if (!(blob instanceof Uint8Array) || blob.byteLength === 0 || blob.byteLength % 4 !== 0) return null;
  return new Float32Array(blob.slice().buffer, 0, blob.byteLength / 4);
}

/** @param {Float32Array} a @param {Float32Array} b @returns {number} */
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
/** @param {Float32Array} a @returns {number} */
const norm = (a) => Math.sqrt(dot(a, a));

const GIT_SHA_RE = /^[0-9a-f]{40}$/i;

/**
 * Parse a repo-relative cited file spec such as `src/store.js`, `src/store.js:L58-L72`,
 * or `src/store.js#resolveWorkspaceScope`. Rejects absolute paths, drive letters, NUL bytes, and `..`.
 * @param {string} raw
 * @returns {{ ok: true, path: string, symbol?: string } | { ok: false, reason: string }}
 */
export function parseCitedFileSpec(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { ok: false, reason: 'empty path' };
  if (trimmed.includes('\0')) return { ok: false, reason: 'invalid NUL byte in path' };

  let pathPart = trimmed;
  let symbol = '';
  const hashIdx = pathPart.indexOf('#');
  if (hashIdx !== -1) {
    symbol = pathPart.slice(hashIdx + 1).trim();
    pathPart = pathPart.slice(0, hashIdx).trim();
  }
  pathPart = pathPart.replace(/:L?\d+(?::\d+)?(?:-L?\d+(?::\d+)?)?$/i, '').trim();
  if (!pathPart) return { ok: false, reason: 'empty path' };
  if (/^[a-zA-Z]:/.test(pathPart) || pathPart.startsWith('/') || pathPart.startsWith('\\')) {
    return { ok: false, reason: 'absolute paths are not allowed' };
  }

  const normalized = pathPart.replace(/\\/g, '/');
  const rawSegs = normalized.split('/');
  const cleanSegs = [];
  for (const seg of rawSegs) {
    if (!seg || seg === '.') continue;
    if (seg === '..') return { ok: false, reason: 'path traversal (..) is not allowed' };
    if (seg.includes(':')) return { ok: false, reason: 'colon (:) is not allowed in path segments' };
    cleanSegs.push(seg);
  }
  if (!cleanSegs.length) return { ok: false, reason: 'empty path' };
  const relPath = cleanSegs.join('/');
  return symbol ? { ok: true, path: relPath, symbol } : { ok: true, path: relPath };
}

/**
 * Sanitize an array of CodeAnchor objects read from DB or caller input.
 * @param {unknown} input
 * @returns {import('./types.js').CodeAnchor[]}
 */
function sanitizeCodeAnchors(input) {
  if (!Array.isArray(input)) return [];
  /** @type {import('./types.js').CodeAnchor[]} */
  const out = [];
  const seen = new Set();
  for (const item of input) {
    if (out.length >= MAX_ANCHORS_PER_ENTRY) break;
    if (!item || typeof item !== 'object') continue;
    const rec = /** @type {Record<string, unknown>} */ (item);
    const parsed = parseCitedFileSpec(typeof rec.path === 'string' ? rec.path : '');
    const sha = typeof rec.sha256 === 'string' ? rec.sha256.trim().toLowerCase() : '';
    if (!parsed.ok || !sha || seen.has(parsed.path)) continue;
    seen.add(parsed.path);
    const sym = typeof rec.symbol === 'string' && rec.symbol.trim()
      ? rec.symbol.trim()
      : parsed.symbol;
    out.push(sym ? { path: parsed.path, sha256: sha, symbol: sym } : { path: parsed.path, sha256: sha });
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {import('./types.js').CodeAnchor[]}
 */
function parseCodeAnchors(raw) {
  if (Array.isArray(raw)) return sanitizeCodeAnchors(raw);
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    return sanitizeCodeAnchors(JSON.parse(raw));
  } catch {
    return [];
  }
}

/**
 * Read current Git HEAD commit SHA using pure `node:fs` (zero subprocess spawn).
 * Handles standard `.git` directories, worktree `gitdir:` files, `commondir`, and `packed-refs`.
 * @param {string} workspaceRoot
 * @returns {string | null}
 */
export function readGitHeadRev(workspaceRoot) {
  try {
    const dotGit = join(workspaceRoot, '.git');
    if (!existsSync(dotGit)) return null;
    const dotGitStat = statSync(dotGit);
    let gitDir = dotGit;
    if (dotGitStat.isFile()) {
      const content = readFileSync(dotGit, 'utf8');
      const m = content.match(/^gitdir:\s*(.+)$/mi);
      if (!m) return null;
      gitDir = resolve(workspaceRoot, m[1].trim());
    } else if (!dotGitStat.isDirectory()) {
      return null;
    }

    let commonDir = gitDir;
    const commonDirFile = join(gitDir, 'commondir');
    if (existsSync(commonDirFile) && statSync(commonDirFile).isFile()) {
      const relCommon = readFileSync(commonDirFile, 'utf8').trim();
      if (relCommon) commonDir = resolve(gitDir, relCommon);
    }

    const headFile = join(gitDir, 'HEAD');
    if (!existsSync(headFile) || !statSync(headFile).isFile()) return null;
    const headRaw = readFileSync(headFile, 'utf8').trim();
    if (GIT_SHA_RE.test(headRaw)) return headRaw.toLowerCase();

    const refMatch = headRaw.match(/^ref:\s*(.+)$/i);
    if (!refMatch) return null;
    const refName = refMatch[1].trim();
    if (!refName || refName.includes('..') || isAbsolute(refName) || refName.includes('\\')) return null;

    const refCandidates = [join(gitDir, refName)];
    if (commonDir !== gitDir) refCandidates.push(join(commonDir, refName));
    for (const candidate of refCandidates) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const sha = readFileSync(candidate, 'utf8').trim();
        if (GIT_SHA_RE.test(sha)) return sha.toLowerCase();
      }
    }

    const packedRefs = join(commonDir, 'packed-refs');
    if (existsSync(packedRefs) && statSync(packedRefs).isFile()) {
      const lines = readFileSync(packedRefs, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const parts = line.trim().split(/\s+/);
        if (parts.length >= 2 && parts[1] === refName && GIT_SHA_RE.test(parts[0])) {
          return parts[0].toLowerCase();
        }
      }
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Compute full SHA-256 hex digest of a workspace-contained file (rejects symlink escapes, dirs, oversized files).
 * @param {string} workspaceRoot
 * @param {string} relPath
 * @param {Map<string, any>} [cache]
 * @returns {{ ok: true, sha256: string } | { ok: false, reason: 'missing' | 'invalid' }}
 */
export function hashWorkspaceFile(workspaceRoot, relPath, cache) {
  const rootKey = `__root__:${workspaceRoot}`;
  let realRoot = cache?.get(rootKey);
  if (realRoot === undefined) {
    try {
      realRoot = realpathSync(workspaceRoot);
    } catch {
      return { ok: false, reason: 'invalid' };
    }
    cache?.set(rootKey, realRoot);
  }
  const fileKey = `__file__:${realRoot}\0${relPath}`;
  if (cache?.has(fileKey)) return cache.get(fileKey);

  const parsed = parseCitedFileSpec(relPath);
  if (!parsed.ok) {
    /** @type {{ ok: false, reason: 'invalid' }} */
    const bad = { ok: false, reason: 'invalid' };
    cache?.set(fileKey, bad);
    return bad;
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolve(realRoot, parsed.path));
  } catch (err) {
    const code = err && typeof err === 'object' ? /** @type {any} */ (err).code : '';
    /** @type {{ ok: false, reason: 'missing' | 'invalid' }} */
    const miss = { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'invalid' };
    cache?.set(fileKey, miss);
    return miss;
  }

  const rel = relative(realRoot, realTarget);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    /** @type {{ ok: false, reason: 'invalid' }} */
    const escaped = { ok: false, reason: 'invalid' };
    cache?.set(fileKey, escaped);
    return escaped;
  }

  try {
    const st = statSync(realTarget);
    if (!st.isFile() || st.size > MAX_ANCHOR_FILE_BYTES) {
      /** @type {{ ok: false, reason: 'invalid' }} */
      const badFile = { ok: false, reason: 'invalid' };
      cache?.set(fileKey, badFile);
      return badFile;
    }
    const sha256 = createHash('sha256').update(readFileSync(realTarget)).digest('hex');
    /** @type {{ ok: true, sha256: string }} */
    const okRes = { ok: true, sha256 };
    cache?.set(fileKey, okRes);
    return okRes;
  } catch {
    /** @type {{ ok: false, reason: 'invalid' }} */
    const errRes = { ok: false, reason: 'invalid' };
    cache?.set(fileKey, errRes);
    return errRes;
  }
}

/**
 * Capture SHA-256 code anchors and current Git HEAD revision for a list of repo-relative cited files.
 * @param {string} workspaceRoot
 * @param {string[]} citedFiles
 * @returns {{ anchors: import('./types.js').CodeAnchor[], rejected: Array<{ raw: string, reason: string }>, gitRev: string | null, root: string }}
 */
export function captureCodeAnchors(workspaceRoot, citedFiles) {
  const { root } = resolveWorkspaceScope(workspaceRoot);
  /** @type {import('./types.js').CodeAnchor[]} */
  const anchors = [];
  /** @type {Array<{ raw: string, reason: string }>} */
  const rejected = [];
  if (!existsSync(root)) {
    return { anchors, rejected: [{ raw: String(workspaceRoot ?? ''), reason: 'workspace root does not exist' }], gitRev: null, root };
  }
  const seen = new Set();
  const cache = new Map();
  for (const rawItem of Array.isArray(citedFiles) ? citedFiles : []) {
    const raw = String(rawItem ?? '');
    const parsed = parseCitedFileSpec(raw);
    if (!parsed.ok) {
      rejected.push({ raw, reason: parsed.reason });
      continue;
    }
    if (seen.has(parsed.path)) continue;
    if (seen.size >= MAX_ANCHORS_PER_ENTRY) {
      rejected.push({ raw, reason: 'exceeds max anchors' });
      continue;
    }
    seen.add(parsed.path);
    const hashed = hashWorkspaceFile(root, parsed.path, cache);
    if (!hashed.ok) {
      rejected.push({ raw, reason: hashed.reason });
      continue;
    }
    anchors.push(parsed.symbol
      ? { path: parsed.path, sha256: hashed.sha256, symbol: parsed.symbol }
      : { path: parsed.path, sha256: hashed.sha256 });
  }
  return { anchors, rejected, gitRev: readGitHeadRev(root), root };
}

/**
 * Verify a single entry's code anchors against a workspace directory.
 * Enforces strict scope matching so repo A's files are never checked against repo B or `global` entries.
 * @param {import('./types.js').MemoryEntry} entry
 * @param {string | null | undefined} workspaceRoot
 * @param {Map<string, any>} [hashCache]
 * @returns {import('./types.js').AnchorVerification}
 */
export function verifyEntryAnchors(entry, workspaceRoot, hashCache) {
  if (!entry?.codeAnchors?.length) return { status: 'none', drifted: [] };
  if (!workspaceRoot) return { status: 'unverified', drifted: [] };
  const { scope: wsScope, root: wsRoot } = resolveWorkspaceScope(workspaceRoot);
  if (entry.scope !== wsScope) return { status: 'unverified', drifted: [] };
  try {
    if (!existsSync(wsRoot) || !statSync(wsRoot).isDirectory()) return { status: 'unverified', drifted: [] };
  } catch {
    return { status: 'unverified', drifted: [] };
  }
  /** @type {import('./types.js').DriftedAnchor[]} */
  const drifted = [];
  for (const anchor of entry.codeAnchors) {
    const parsed = parseCitedFileSpec(anchor.path);
    if (!parsed.ok) {
      drifted.push(anchor.symbol ? { path: anchor.path, reason: 'invalid', symbol: anchor.symbol } : { path: anchor.path, reason: 'invalid' });
      continue;
    }
    const hashed = hashWorkspaceFile(wsRoot, parsed.path, hashCache);
    if (!hashed.ok) {
      const reason = hashed.reason === 'missing' ? 'missing' : 'invalid';
      drifted.push(anchor.symbol ? { path: anchor.path, reason, symbol: anchor.symbol } : { path: anchor.path, reason });
    } else if (hashed.sha256 !== anchor.sha256) {
      drifted.push(anchor.symbol ? { path: anchor.path, reason: 'modified', symbol: anchor.symbol } : { path: anchor.path, reason: 'modified' });
    }
  }
  return { status: drifted.length ? 'drifted' : 'fresh', drifted };
}

/** @param {Record<string, any>} r @param {string[]} tags @returns {import('./types.js').MemoryEntry} */
function mapEntry(r, tags) {
  return {
    id: r.id, kind: r.kind, status: r.status,
    trustLevel: r.trust_level === 'human' ? 'human' : 'auto',
    scope: r.scope, title: r.title, content: r.content,
    sha256: r.sha256, tags, sourceRef: r.source_ref || '', errorSignature: r.error_signature ?? null,
    embedding: deserializeEmbedding(r.embedding), modelSig: r.model_sig ?? null, locked: Boolean(r.locked),
    supersedesId: r.supersedes_id ?? null, codeAnchors: parseCodeAnchors(r.code_anchors),
    gitRev: r.git_rev ?? null, hits: Number(r.hits) || 0, lastHitAt: r.last_hit_at ?? null,
    createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
  };
}

/** @param {string} raw */
function parseSkillMarkdown(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  let body = text, title, description;
  /** @type {string[]} */
  const tags = [];
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---\n', 4);
    if (end !== -1) {
      const fm = text.slice(4, end);
      body = text.slice(end + 5).trim();
      let inTags = false;
      for (const line of fm.split('\n')) {
        if (inTags && /^\s*-\s+/.test(line)) { tags.push(line.replace(/^\s*-\s+/, '').replace(/^['"]|['"]$/g, '').trim()); continue; }
        inTags = false;
        const idx = line.indexOf(':');
        if (idx === -1) continue;
        const key = line.slice(0, idx).trim().toLowerCase();
        const val = line.slice(idx + 1).trim();
        if (key === 'name' && val) title = val.replace(/^['"]|['"]$/g, '');
        else if (key === 'description' && val) description = val.replace(/^['"]|['"]$/g, '');
        else if (key === 'tags') {
          if (!val) { inTags = true; continue; }
          for (const p of val.replace(/^\[|\]$/g, '').split(',')) if (p.trim()) tags.push(p.replace(/^['"]|['"]$/g, '').trim());
        }
      }
    }
  }
  if (!title) title = body.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return { title, description, tags, body };
}

/** @param {string} dir @param {string[]} acc */
function walkSkillFiles(dir, acc) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, d.name);
    if (d.isDirectory() && d.name !== 'node_modules' && d.name !== '.git') walkSkillFiles(full, acc);
    else if (d.isFile() && /^(?:skill\.md|.+\.skill\.md)$/i.test(d.name)) acc.push(full);
  }
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS entries (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL,
  trust_level TEXT NOT NULL DEFAULT 'human' CHECK (trust_level IN ('human', 'auto')),
  scope TEXT NOT NULL DEFAULT 'global',
  title TEXT NOT NULL, content TEXT NOT NULL, search_text TEXT NOT NULL, sha256 TEXT NOT NULL,
  source_ref TEXT NOT NULL DEFAULT '', error_signature TEXT, embedding BLOB, model_sig TEXT,
  locked INTEGER NOT NULL DEFAULT 0, supersedes_id TEXT,
  code_anchors TEXT NOT NULL DEFAULT '[]', git_rev TEXT,
  hits INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, sha256)
);
CREATE INDEX IF NOT EXISTS idx_entries_scope_status ON entries(scope, status);
CREATE INDEX IF NOT EXISTS idx_entries_error_sig ON entries(scope, error_signature);
CREATE INDEX IF NOT EXISTS idx_entries_kind ON entries(kind);
CREATE INDEX IF NOT EXISTS idx_entries_model_sig ON entries(model_sig);
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, df INTEGER NOT NULL DEFAULT 0,
  intrinsic_residual REAL NOT NULL DEFAULT 1.0, centroid BLOB, centroid_model_sig TEXT, updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS entry_tags (
  entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (entry_id, tag_id)
);
CREATE INDEX IF NOT EXISTS idx_entry_tags_tag ON entry_tags(tag_id);
CREATE TABLE IF NOT EXISTS timeline_digests (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL DEFAULT 'global', period TEXT NOT NULL,
  summary TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(scope, period)
);
CREATE TABLE IF NOT EXISTS extract_watermarks (
  session_id TEXT PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT -1,
  last_extracted_at INTEGER NOT NULL DEFAULT 0,
  tainted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS steward_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

export class StewardStore {
  /** @param {string} dbPath */
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    /** @type {import('./types.js').HealthState} */
    this.healthState = 'healthy';
    this.ftsMode = 'unicode61';
    this._closed = false;
    this._txDepth = 0;
    /** @type {DatabaseSync | null} */
    this.db = null;
    this._openAndInit();
  }

  _openAndInit() {
    const db = new DatabaseSync(this.dbPath);
    try {
      db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      db.exec(SCHEMA_SQL);
      const entryCols = new Set(
        /** @type {Array<{ name: string }>} */ (db.prepare('PRAGMA table_info(entries)').all()).map((c) => c.name),
      );
      if (!entryCols.has('code_anchors')) {
        db.exec("ALTER TABLE entries ADD COLUMN code_anchors TEXT NOT NULL DEFAULT '[]';");
      }
      if (!entryCols.has('git_rev')) {
        db.exec('ALTER TABLE entries ADD COLUMN git_rev TEXT;');
      }
      if (!entryCols.has('trust_level')) {
        db.exec("ALTER TABLE entries ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'human';");
      }
      const wmCols = new Set(
        /** @type {Array<{ name: string }>} */ (db.prepare('PRAGMA table_info(extract_watermarks)').all()).map((c) => c.name),
      );
      if (!wmCols.has('tainted')) {
        db.exec('ALTER TABLE extract_watermarks ADD COLUMN tainted INTEGER NOT NULL DEFAULT 0;');
      }
      const existing = /** @type {{ sql: string } | undefined} */ (
        db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='entries_fts'").get()
      );
      if (existing) {
        const meta = /** @type {{ value: string } | undefined} */ (db.prepare("SELECT value FROM steward_meta WHERE key='fts_mode'").get());
        this.ftsMode = meta?.value || (existing.sql.includes('trigram') ? 'trigram' : 'unicode61');
      } else {
        try {
          db.exec("CREATE VIRTUAL TABLE entries_fts USING fts5(entry_id UNINDEXED, title, content, search_text, tokenize='trigram');");
          this.ftsMode = 'trigram';
        } catch {
          db.exec("CREATE VIRTUAL TABLE entries_fts USING fts5(entry_id UNINDEXED, title, content, search_text, tokenize='unicode61');");
          this.ftsMode = 'unicode61';
        }
        db.prepare("INSERT OR REPLACE INTO steward_meta (key, value) VALUES ('fts_mode', ?)").run(this.ftsMode);
        db.exec('INSERT INTO entries_fts (entry_id, title, content, search_text) SELECT id, title, content, search_text FROM entries;');
      }
      this.db = db;
      this._closed = false;
    } catch (err) {
      try { db.close(); } catch { /* ignore close error */ }
      throw err;
    }
  }

  /** @returns {DatabaseSync} */
  _db() {
    if (!this.db || this._closed) throw new Error('StewardStore is closed');
    return this.db;
  }

  /** @template T @param {() => T} fn @returns {T} */
  _tx(fn) {
    const db = this._db();
    const sp = this._txDepth > 0 ? `sp_${this._txDepth}` : null;
    db.exec(sp ? `SAVEPOINT ${sp};` : 'BEGIN IMMEDIATE;');
    this._txDepth++;
    try {
      const res = fn();
      db.exec(sp ? `RELEASE SAVEPOINT ${sp};` : 'COMMIT;');
      return res;
    } catch (err) {
      try { db.exec(sp ? `ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};` : 'ROLLBACK;'); } catch { /* noop */ }
      throw err;
    } finally {
      this._txDepth = Math.max(0, this._txDepth - 1);
    }
  }

  /** @returns {import('./types.js').HealthState} */
  checkHealth() {
    const ok = () => {
      const rows = /** @type {Array<{ quick_check: string }>} */ (this._db().prepare('PRAGMA quick_check').all());
      return rows.length === 1 && rows[0].quick_check === 'ok';
    };
    try { if (ok()) return (this.healthState = 'healthy'); } catch { /* suspect */ }
    this.healthState = 'suspect';
    try {
      if (this.dbPath !== ':memory:') {
        try { this.db?.close(); } catch { /* noop */ }
        this.db = null;
        this._closed = true;
        this._openAndInit();
      }
      this.healthState = 'recovering';
      if (ok()) return (this.healthState = 'healthy');
    } catch { /* corrupt */ }
    return (this.healthState = 'corrupt');
  }

  /** @param {Record<string, any>} row */
  _hydrateEntry(row) {
    const tags = /** @type {Array<{ name: string }>} */ (
      this._db().prepare('SELECT t.name FROM entry_tags et JOIN tags t ON t.id=et.tag_id WHERE et.entry_id=? ORDER BY et.pos').all(row.id)
    ).map((r) => r.name);
    return mapEntry(row, tags);
  }

  /** @param {string} id @param {string[]} tags @param {number} now @returns {boolean} */
  _syncTags(id, tags, now) {
    const db = this._db();
    const prev = /** @type {Array<{ name: string }>} */ (
      db.prepare('SELECT t.name FROM entry_tags et JOIN tags t ON t.id=et.tag_id WHERE et.entry_id=? ORDER BY et.pos').all(id)
    ).map((r) => r.name);
    if (prev.length === tags.length && prev.every((v, i) => v === tags[i])) return false;
    db.prepare('DELETE FROM entry_tags WHERE entry_id=?').run(id);
    const insT = db.prepare('INSERT OR IGNORE INTO tags (name, df, intrinsic_residual, updated_at) VALUES (?, 0, 1.0, ?)');
    const selT = db.prepare('SELECT id FROM tags WHERE name=?');
    const insL = db.prepare('INSERT INTO entry_tags (entry_id, tag_id, pos) VALUES (?, ?, ?)');
    for (let i = 0; i < tags.length; i++) {
      insT.run(tags[i], now);
      insL.run(id, /** @type {{ id: number }} */ (selT.get(tags[i])).id, i);
    }
    return true;
  }

  /** @param {string} id @param {string} title @param {string} content @param {string} searchText */
  _syncFts(id, title, content, searchText) {
    const db = this._db();
    db.prepare('DELETE FROM entries_fts WHERE entry_id=?').run(id);
    db.prepare('INSERT INTO entries_fts (entry_id, title, content, search_text) VALUES (?, ?, ?, ?)').run(id, title, content, searchText);
  }

  /** @param {import('./types.js').UpsertEntryInput} input @returns {{ entry: import('./types.js').MemoryEntry, deduplicated: boolean, skippedMutation?: boolean }} */
  upsertEntry(input) {
    if (!ENTRY_KINDS.includes(input.kind)) throw new Error(`Invalid entry kind: ${input.kind}`);
    const status = input.status ?? 'active';
    if (!ENTRY_STATUSES.includes(status)) throw new Error(`Invalid entry status: ${status}`);
    const trustLevel = input.trustLevel ?? 'human';
    if (!TRUST_LEVELS.includes(trustLevel)) throw new Error(`Invalid entry trustLevel: ${trustLevel}`);
    const scope = String(input.scope || 'global');
    const title = String(input.title ?? '').trim();
    const content = String(input.content ?? '').trim();
    if (!title || !content) throw new Error('Entry title and content must be non-empty');
    const sha256 = contentSha256(`${title}\n${content}`);
    const tags = extractCleanTags(input.tags, `${title} ${content}`);
    const searchText = `${title}\n${content}\n${tags.join(' ')}\n${cjkCodeBigrams(`${title} ${content} ${tags.join(' ')}`)}`;
    const embBlob = serializeEmbedding(input.embedding);
    const modelSig = input.modelSig ?? null;
    const now = Date.now();
    return this._tx(() => {
      const db = this._db();
      const ex = /** @type {Record<string, any> | undefined} */ (db.prepare('SELECT * FROM entries WHERE scope=? AND sha256=?').get(scope, sha256));
      if (ex && input.preserveExistingStatus === true && (ex.status !== 'candidate' || Boolean(ex.locked))) {
        return { entry: this._hydrateEntry(ex), deduplicated: true, skippedMutation: true };
      }
      const hasAnchors = input.codeAnchors !== undefined;
      const anchorsJson = hasAnchors ? JSON.stringify(sanitizeCodeAnchors(input.codeAnchors)) : null;
      let id = ex?.id ?? input.id ?? randomUUID();
      if (ex) {
        const existingTrust = ex.trust_level === 'human' ? 'human' : 'auto';
        // Refuse silent mutation of human, locked, archived, or superseded rows by auto callers
        if (existingTrust === 'human' && trustLevel === 'auto') {
          return { entry: this._hydrateEntry(ex), deduplicated: true, skippedMutation: true };
        }
        if (Boolean(ex.locked) && (status !== ex.status || input.kind !== ex.kind || hasAnchors || (input.sourceRef !== undefined && input.sourceRef !== ex.source_ref))) {
          return { entry: this._hydrateEntry(ex), deduplicated: true, skippedMutation: true };
        }
        if ((ex.status === 'archived' || ex.status === 'superseded') && status === 'active' && input.preserveExistingStatus !== false) {
          return { entry: this._hydrateEntry(ex), deduplicated: true, skippedMutation: true };
        }
        if (ex.status === 'candidate' && existingTrust === 'human' && trustLevel === 'auto') {
          return { entry: this._hydrateEntry(ex), deduplicated: true, skippedMutation: true };
        }
        const protectDowngrade = status === 'candidate'
          && (Boolean(ex.locked) || ex.status === 'active' || ex.status === 'stale' || ex.status === 'disputed' || ex.status === 'superseded' || ex.status === 'archived');
        const nextStatus = (input.preserveExistingStatus || input.status === undefined || protectDowngrade)
          ? ex.status
          : status;
        // Never downgrade human-verified trust to auto
        const nextTrust = existingTrust === 'human' ? 'human' : trustLevel;
        db.prepare(`UPDATE entries SET kind=?, status=?, trust_level=?, title=?, content=?, search_text=?, source_ref=?,
          error_signature=?, embedding=?, model_sig=?, locked=?, supersedes_id=?, code_anchors=?, git_rev=?, updated_at=? WHERE id=?`).run(
          input.kind, nextStatus, nextTrust, title, content, searchText,
          input.sourceRef ?? ex.source_ref, input.errorSignature !== undefined ? input.errorSignature : ex.error_signature,
          embBlob ?? ex.embedding ?? null, embBlob ? modelSig : (ex.model_sig ?? null),
          input.locked !== undefined ? (input.locked || ex.locked ? 1 : 0) : ex.locked,
          input.supersedesId !== undefined ? input.supersedesId : ex.supersedes_id,
          hasAnchors ? anchorsJson : (ex.code_anchors ?? '[]'),
          input.gitRev !== undefined ? input.gitRev : (ex.git_rev ?? null),
          now, id,
        );
      } else {
        db.prepare(`INSERT INTO entries (id, kind, status, trust_level, scope, title, content, search_text, sha256, source_ref,
          error_signature, embedding, model_sig, locked, supersedes_id, code_anchors, git_rev, hits, last_hit_at, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)`).run(
          id, input.kind, status, trustLevel, scope, title, content, searchText, sha256, input.sourceRef ?? '',
          input.errorSignature ?? null, embBlob, modelSig, input.locked ? 1 : 0, input.supersedesId ?? null,
          anchorsJson ?? '[]', input.gitRev ?? null, now, now,
        );
      }
      this._syncFts(id, title, content, searchText);
      if (this._syncTags(id, tags, now)) {
        db.prepare("INSERT OR REPLACE INTO steward_meta (key, value) VALUES ('residuals_dirty', '1')").run();
      }
      return { entry: this._hydrateEntry(/** @type {Record<string, any>} */ (db.prepare('SELECT * FROM entries WHERE id=?').get(id))), deduplicated: Boolean(ex), skippedMutation: false };
    });
  }

  /** @param {string} id */
  getEntry(id) {
    const row = /** @type {Record<string, any> | undefined} */ (this._db().prepare('SELECT * FROM entries WHERE id=?').get(id));
    return row ? this._hydrateEntry(row) : null;
  }

  /** @param {string} scope @param {string} sha256 @returns {import('./types.js').MemoryEntry | null} */
  getEntryBySha(scope, sha256) {
    const row = /** @type {Record<string, any> | undefined} */ (
      this._db().prepare('SELECT * FROM entries WHERE scope=? AND sha256=?').get(String(scope || 'global'), String(sha256 ?? ''))
    );
    return row ? this._hydrateEntry(row) : null;
  }

  /** @param {{ status?: import('./types.js').EntryStatus, kind?: import('./types.js').EntryKind, scope?: string, limit?: number }} [opts] */
  listEntries({ status, kind, scope, limit = 100 } = {}) {
    const conds = [], params = [];
    if (status) { conds.push('status=?'); params.push(status); }
    if (kind) { conds.push('kind=?'); params.push(kind); }
    if (scope) { conds.push('scope=?'); params.push(scope); }
    params.push(Math.max(1, Number(limit) || 100));
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    return /** @type {Array<Record<string, any>>} */ (this._db().prepare(`SELECT * FROM entries ${where} ORDER BY updated_at DESC LIMIT ?`).all(...params))
      .map((r) => this._hydrateEntry(r));
  }

  /** @param {string[]} ids */
  recordHit(ids) {
    if (!Array.isArray(ids) || !ids.length) return;
    const now = Date.now();
    const stmt = this._db().prepare('UPDATE entries SET hits=hits+1, last_hit_at=? WHERE id=?');
    this._tx(() => { for (const id of ids) stmt.run(now, id); });
  }

  /** @param {{ command: string, errorText: string, scope?: string, sourceRef?: string }} input */
  recordToolPitfall({ command, errorText, scope = 'global', sourceRef = '' }) {
    const safeCommand = redactSecrets(command);
    const safeErrorText = redactSecrets(errorText);
    const { signature, summary } = normalizeErrorSignature(safeCommand, safeErrorText);
    const now = Date.now();
    return this._tx(() => {
      const db = this._db();
      const ex = /** @type {Record<string, any> | undefined} */ (
        db.prepare("SELECT * FROM entries WHERE scope=? AND kind='pitfall' AND error_signature=? AND status NOT IN ('archived', 'superseded') ORDER BY updated_at DESC LIMIT 1").get(scope, signature)
      );
      if (ex) {
        db.prepare('UPDATE entries SET hits=hits+1, last_hit_at=?, updated_at=? WHERE id=?').run(now, now, ex.id);
        return { entry: this._hydrateEntry(/** @type {Record<string, any>} */ (db.prepare('SELECT * FROM entries WHERE id=?').get(ex.id))), created: false };
      }
      const title = summary.slice(0, 80) || 'Tool pitfall';
      let content = summary;
      const sha = contentSha256(`${title}\n${content}`);
      const shaCol = /** @type {{ id: string, kind: string, status: string } | undefined} */ (
        db.prepare('SELECT id, kind, status FROM entries WHERE scope=? AND sha256=?').get(scope, sha)
      );
      if (shaCol && (shaCol.kind !== 'pitfall' || shaCol.status === 'archived' || shaCol.status === 'superseded')) {
        content = `${summary} [sig:${signature}]`;
      }
      const { entry, deduplicated } = this.upsertEntry({
        kind: 'pitfall', status: 'candidate', trustLevel: 'auto', scope, title,
        content, tags: extractCleanTags(['pitfall'], `${safeCommand} ${summary}`), sourceRef, errorSignature: signature,
      });
      if (deduplicated) {
        db.prepare('UPDATE entries SET hits=hits+1, last_hit_at=?, updated_at=? WHERE id=?').run(now, now, entry.id);
        return { entry: this._hydrateEntry(/** @type {Record<string, any>} */ (db.prepare('SELECT * FROM entries WHERE id=?').get(entry.id))), created: false };
      }
      db.prepare('UPDATE entries SET hits=1, last_hit_at=? WHERE id=?').run(now, entry.id);
      return { entry: this._hydrateEntry(/** @type {Record<string, any>} */ (db.prepare('SELECT * FROM entries WHERE id=?').get(entry.id))), created: true };
    });
  }

  /** @param {string} id @param {import('./types.js').EntryStatus} status */
  setStatus(id, status) {
    if (!ENTRY_STATUSES.includes(status)) throw new Error(`Invalid entry status: ${status}`);
    return Number(this._db().prepare('UPDATE entries SET status=?, updated_at=? WHERE id=?').run(status, Date.now(), id).changes) > 0;
  }

  /** @param {string} id @param {import('./types.js').TrustLevel} trustLevel */
  setTrustLevel(id, trustLevel) {
    if (!TRUST_LEVELS.includes(trustLevel)) throw new Error(`Invalid entry trustLevel: ${trustLevel}`);
    return Number(this._db().prepare('UPDATE entries SET trust_level=?, updated_at=? WHERE id=?').run(trustLevel, Date.now(), id).changes) > 0;
  }

  /** @param {string} sessionId @returns {{ sessionId: string, lastSeq: number, lastExtractedAt: number, tainted: boolean, updatedAt: number } | null} */
  getExtractWatermark(sessionId) {
    const sid = String(sessionId ?? '').trim();
    if (!sid) return null;
    const row = /** @type {{ session_id: string, last_seq: number, last_extracted_at: number, tainted: number, updated_at: number } | undefined} */ (
      this._db().prepare('SELECT session_id, last_seq, last_extracted_at, tainted, updated_at FROM extract_watermarks WHERE session_id=?').get(sid)
    );
    if (!row) return null;
    return {
      sessionId: row.session_id,
      lastSeq: Number(row.last_seq),
      lastExtractedAt: Number(row.last_extracted_at),
      tainted: Boolean(row.tainted),
      updatedAt: Number(row.updated_at),
    };
  }

  /** @param {string} sessionId @param {number} lastSeq @param {number} [extractedAt] @param {{ tainted?: boolean }} [opts] */
  setExtractWatermark(sessionId, lastSeq, extractedAt = Date.now(), opts = {}) {
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Number.isSafeInteger(lastSeq) || lastSeq < -1) return false;
    const now = Date.now();
    const safeExtractedAt = (typeof extractedAt === 'number' && Number.isFinite(extractedAt))
      ? Math.max(0, Math.trunc(extractedAt))
      : now;
    const nextTainted = opts?.tainted === true ? 1 : 0;
    return this._tx(() => {
      const db = this._db();
      const ex = /** @type {{ last_seq: number, tainted: number } | undefined} */ (
        db.prepare('SELECT last_seq, tainted FROM extract_watermarks WHERE session_id=?').get(sid)
      );
      if (ex && lastSeq < Number(ex.last_seq)) return false;
      // Taint is sticky per session until manually reset
      const mergedTainted = (ex?.tainted ? 1 : 0) | nextTainted;
      db.prepare(`INSERT INTO extract_watermarks (session_id, last_seq, last_extracted_at, tainted, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq, last_extracted_at=excluded.last_extracted_at, tainted=excluded.tainted, updated_at=excluded.updated_at`).run(
        sid, lastSeq, safeExtractedAt, mergedTainted, now,
      );
      return true;
    });
  }

  /** @param {string} sessionId @param {number} [resetToSeq] @param {{ clearTaint?: boolean }} [opts] */
  resetExtractWatermark(sessionId, resetToSeq = -1, opts = {}) {
    const sid = String(sessionId ?? '').trim();
    if (!sid || !Number.isSafeInteger(resetToSeq) || resetToSeq < -1) return false;
    const now = Date.now();
    const clearTaint = opts?.clearTaint === true;
    const ex = this._db().prepare('SELECT session_id FROM extract_watermarks WHERE session_id=?').get(sid);
    if (!ex && !clearTaint) {
      // Do not insert a tainted=0 row for a missing forked session before parent taint can be inherited
      return true;
    }
    if (clearTaint) {
      this._db().prepare(`INSERT INTO extract_watermarks (session_id, last_seq, last_extracted_at, tainted, updated_at)
        VALUES (?, ?, 0, 0, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq, last_extracted_at=0, tainted=0, updated_at=excluded.updated_at`).run(
        sid, resetToSeq, now,
      );
    } else {
      this._db().prepare(`INSERT INTO extract_watermarks (session_id, last_seq, last_extracted_at, tainted, updated_at)
        VALUES (?, ?, 0, 0, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_seq=excluded.last_seq, last_extracted_at=0, updated_at=excluded.updated_at`).run(
        sid, resetToSeq, now,
      );
    }
    return true;
  }

  /** @param {number} [maxAgeMs] @param {number} [maxRows] @param {number} [nowMs] */
  pruneExtractWatermarks(maxAgeMs = 30 * MS_DAY, maxRows = 200, nowMs = Date.now()) {
    const safeMaxAge = (typeof maxAgeMs === 'number' && Number.isFinite(maxAgeMs))
      ? Math.max(0, maxAgeMs)
      : 30 * MS_DAY;
    const safeMaxRows = (typeof maxRows === 'number' && Number.isFinite(maxRows))
      ? Math.max(0, Math.trunc(maxRows))
      : 200;
    const safeNow = (typeof nowMs === 'number' && Number.isFinite(nowMs)) ? nowMs : Date.now();
    return this._tx(() => {
      const db = this._db();
      let deleted = Number(db.prepare('DELETE FROM extract_watermarks WHERE updated_at < ?').run(safeNow - safeMaxAge).changes);
      const total = Number(/** @type {{ cnt: number }} */ (db.prepare('SELECT COUNT(*) AS cnt FROM extract_watermarks').get()).cnt);
      if (total > safeMaxRows) {
        const excess = total - safeMaxRows;
        deleted += Number(
          db.prepare('DELETE FROM extract_watermarks WHERE session_id IN (SELECT session_id FROM extract_watermarks ORDER BY updated_at ASC LIMIT ?)').run(excess).changes,
        );
      }
      return deleted;
    });
  }

  countExtractWatermarks() {
    return Number(/** @type {{ cnt: number }} */ (this._db().prepare('SELECT COUNT(*) AS cnt FROM extract_watermarks').get()).cnt);
  }

  /** @param {string} oldId @param {import('./types.js').UpsertEntryInput} newEntryInput */
  supersedeEntry(oldId, newEntryInput) {
    return this._tx(() => {
      const old = /** @type {{ id: string, scope: string, sha256: string, status: string, locked: number, trust_level: string } | undefined} */ (
        this._db().prepare('SELECT id, scope, sha256, status, locked, trust_level FROM entries WHERE id=?').get(oldId)
      );
      if (!old) throw new Error(`Entry not found: ${oldId}`);
      if (Boolean(old.locked)) {
        throw new Error(`Cannot supersede locked entry: ${oldId}`);
      }
      if (old.status === 'archived' || old.status === 'superseded') {
        throw new Error(`Cannot supersede ${old.status} entry: ${oldId}`);
      }
      const rawScope = typeof newEntryInput.scope === 'string' ? newEntryInput.scope.trim() : '';
      const nextScope = rawScope || old.scope || 'global';
      const nextSha = contentSha256(`${String(newEntryInput.title ?? '').trim()}\n${String(newEntryInput.content ?? '').trim()}`);
      if (nextScope === old.scope && nextSha === old.sha256) {
        throw new Error('Cannot supersede entry with identical content');
      }
      const collision = /** @type {{ id: string, status: string, locked: number } | undefined} */ (
        this._db().prepare('SELECT id, status, locked FROM entries WHERE scope=? AND sha256=?').get(nextScope, nextSha)
      );
      if (collision && collision.id !== oldId) {
        if (Boolean(collision.locked)) {
          throw new Error(`Cannot supersede into existing locked entry: ${collision.id}`);
        }
        if (collision.status !== 'candidate') {
          throw new Error(`Cannot supersede into existing ${collision.status} entry: ${collision.id}`);
        }
      }
      const oldTrust = old.trust_level === 'human' ? 'human' : 'auto';
      const nextTrust = newEntryInput.trustLevel ?? oldTrust;
      this.setStatus(oldId, 'superseded');
      const { entry } = this.upsertEntry({
        ...newEntryInput,
        scope: nextScope,
        status: 'active',
        trustLevel: nextTrust,
        supersedesId: oldId,
        codeAnchors: newEntryInput.codeAnchors ?? [],
        gitRev: newEntryInput.gitRev ?? null,
      });
      return { oldId, newEntry: entry };
    });
  }

  /** @param {{ scope?: string, period: string, summary: string }} input @returns {import('./types.js').TimelineDigest} */
  addDigest({ scope = 'global', period, summary }) {
    const now = Date.now(), clean = String(summary ?? '').trim(), db = this._db();
    const ex = /** @type {{ id: string, created_at: number } | undefined} */ (db.prepare('SELECT id, created_at FROM timeline_digests WHERE scope=? AND period=?').get(scope, period));
    const id = ex?.id ?? randomUUID(), createdAt = ex?.created_at ?? now;
    db.prepare('INSERT OR REPLACE INTO timeline_digests (id, scope, period, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run(id, scope, period, clean, createdAt, now);
    return { id, scope, period, summary: clean, createdAt, updatedAt: now };
  }

  /** @param {string} [scope] @param {number} [limit] @returns {import('./types.js').TimelineDigest[]} */
  /** @param {string | string[]} [scopeOrScopes] @param {number} [limit] */
  listDigests(scopeOrScopes = 'global', limit = 16) {
    const scopes = normalizeScopes(scopeOrScopes);
    if (!scopes.length) return [];
    const ph = scopes.map(() => '?').join(',');
    return /** @type {Array<Record<string, any>>} */ (
      this._db().prepare(`SELECT * FROM timeline_digests WHERE scope IN (${ph}) ORDER BY period DESC, scope ASC LIMIT ?`).all(...scopes, Math.max(1, Number(limit) || 16))
    ).map((r) => ({ id: r.id, scope: r.scope, period: r.period, summary: r.summary, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at) }));
  }

  /** @param {string | null} [modelSig] @returns {{ updated: number }} */
  recomputeTagResiduals(modelSig = null) {
    const db = this._db(), now = Date.now();
    const live = /** @type {Array<{ id: string, embedding: Uint8Array | null, model_sig: string | null }>} */ (
      db.prepare("SELECT id, embedding, model_sig FROM entries WHERE status NOT IN ('superseded', 'archived')").all()
    );
    const liveMap = new Map(live.map((e) => [e.id, e]));
    /** @type {Map<string, number[]>} */ const byEntry = new Map();
    /** @type {Map<number, number>} */ const dfMap = new Map();
    /** @type {Map<number, Float32Array[]>} */ const tagVecs = new Map();
    for (const { entry_id, tag_id } of /** @type {Array<{ entry_id: string, tag_id: number }>} */ (db.prepare('SELECT entry_id, tag_id FROM entry_tags').all())) {
      const e = liveMap.get(entry_id);
      if (!e) continue;
      dfMap.set(tag_id, (dfMap.get(tag_id) ?? 0) + 1);
      (byEntry.get(entry_id) ?? byEntry.set(entry_id, []).get(entry_id))?.push(tag_id);
      if (modelSig && e.model_sig === modelSig && e.embedding) {
        const v = deserializeEmbedding(e.embedding);
        if (v) (tagVecs.get(tag_id) ?? tagVecs.set(tag_id, []).get(tag_id))?.push(v);
      }
    }
    /** @type {Map<number, Map<number, number>>} */ const cooc = new Map();
    const inc = (a, b) => {
      const m = cooc.get(a) ?? cooc.set(a, new Map()).get(a);
      m?.set(b, (m.get(b) ?? 0) + 1);
    };
    for (const list of byEntry.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) { inc(list[i], list[j]); inc(list[j], list[i]); }
    /** @type {Map<number, Float32Array>} */ const centroids = new Map();
    if (modelSig) {
      for (const [tid, vecs] of tagVecs) {
        const sum = new Float32Array(vecs[0].length);
        for (const v of vecs) if (v.length === sum.length) for (let d = 0; d < sum.length; d++) sum[d] += v[d];
        const n = norm(sum);
        if (n > 1e-8) { for (let d = 0; d < sum.length; d++) sum[d] /= n; centroids.set(tid, sum); }
      }
    }
    const allTags = /** @type {Array<{ id: number, centroid_model_sig: string | null }>} */ (db.prepare('SELECT id, centroid_model_sig FROM tags').all());
    const activeSigs = new Set(/** @type {Array<{ model_sig: string }>} */ (db.prepare('SELECT DISTINCT model_sig FROM entries WHERE model_sig IS NOT NULL').all()).map((r) => r.model_sig));
    const total = Math.max(1, live.length);
    const idfs = allTags.map((t) => Math.log(1 + total / (1 + (dfMap.get(t.id) ?? 0))));
    const meanIdf = idfs.length ? idfs.reduce((a, b) => a + b, 0) / idfs.length : 1;
    const updC = db.prepare('UPDATE tags SET df=?, intrinsic_residual=?, centroid=?, centroid_model_sig=?, updated_at=? WHERE id=?');
    const updN = db.prepare('UPDATE tags SET df=?, intrinsic_residual=?, updated_at=? WHERE id=?');
    const clamp = (v) => Math.max(0.5, Math.min(2.0, v));
    this._tx(() => {
      allTags.forEach((tag, i) => {
        const df = dfMap.get(tag.id) ?? 0;
        const nbrs = Array.from((cooc.get(tag.id) ?? new Map()).entries()).sort((a, b) => b[1] - a[1]).slice(0, MAX_NEIGHBORS);
        let res = 0.7 + 0.6 * (idfs[i] / Math.max(meanIdf, 1e-6)) - 0.15 * Math.log1p(nbrs.length);
        const c = modelSig ? centroids.get(tag.id) : undefined;
        if (c) {
          const work = new Float32Array(c);
          /** @type {Float32Array[]} */ const basis = [];
          for (const [nid] of nbrs) {
            const nc = centroids.get(nid);
            if (!nc || nc.length !== c.length) continue;
            const u = new Float32Array(nc);
            for (const b of basis) { const p = dot(u, b); for (let d = 0; d < u.length; d++) u[d] -= p * b[d]; }
            const un = norm(u);
            if (un > 1e-4) {
              for (let d = 0; d < u.length; d++) u[d] /= un;
              basis.push(u);
              const p = dot(work, u);
              for (let d = 0; d < work.length; d++) work[d] -= p * u[d];
            }
          }
          updC.run(df, clamp(0.5 * (0.5 + 1.5 * norm(work)) + 0.5 * clamp(res)), serializeEmbedding(c), modelSig, now, tag.id);
        } else if (modelSig && tag.centroid_model_sig && tag.centroid_model_sig !== modelSig && !activeSigs.has(tag.centroid_model_sig)) {
          updC.run(df, clamp(res), null, null, now, tag.id);
        } else updN.run(df, clamp(res), now, tag.id);
      });
      db.prepare("INSERT OR REPLACE INTO steward_meta (key, value) VALUES ('residuals_dirty', '0')").run();
    });
    return { updated: allTags.length };
  }

  /**
   * Verify code-anchored entries belonging to `workspaceRoot`.
   * When `apply` is true, drifted non-locked `active` entries are downgraded to `stale`.
   * @param {string} workspaceRoot
   * @param {{ apply?: boolean, includeStale?: boolean }} [opts]
   */
  verifyWorkspaceAnchors(workspaceRoot, { apply = false, includeStale = false } = {}) {
    const { scope, root } = resolveWorkspaceScope(workspaceRoot);
    const statuses = includeStale ? ['active', 'stale'] : ['active'];
    const { entries } = this._loadRecallSnapshot([scope], statuses);
    const hashCache = new Map();
    let checked = 0;
    let fresh = 0;
    /** @type {string[]} */ const drifted = [];
    /** @type {string[]} */ const markedStale = [];
    /** @type {Array<{ id: string, title: string, status: string, locked: boolean, anchorStatus: import('./types.js').AnchorStatus, driftedAnchors: import('./types.js').DriftedAnchor[] }>} */
    const details = [];
    for (const entry of entries) {
      if (!entry.codeAnchors.length) continue;
      checked++;
      const res = verifyEntryAnchors(entry, root, hashCache);
      if (res.status === 'fresh') fresh++;
      else if (res.status === 'drifted') {
        drifted.push(entry.id);
        if (apply && entry.status === 'active' && !entry.locked) {
          if (this.setStatus(entry.id, 'stale')) markedStale.push(entry.id);
        }
      }
      details.push({
        id: entry.id,
        title: entry.title,
        status: entry.status,
        locked: entry.locked,
        anchorStatus: res.status,
        driftedAnchors: res.drifted,
      });
    }
    return { scope, root, checked, fresh, drifted, markedStale, details };
  }

  /** @param {import('./types.js').SleepOptions} [opts] @returns {import('./types.js').SleepSummary} */
  sleepMaintenance({ daysStale = 30, daysArchive = 90, nowMs = Date.now(), workspaceRoot = null } = {}) {
    const safeDaysStale = Math.max(0, Number.isFinite(Number(daysStale)) ? Number(daysStale) : 30);
    const safeDaysArchive = Math.max(0, Number.isFinite(Number(daysArchive)) ? Number(daysArchive) : 90);
    const db = this._db();
    /** @type {string[]} */ const staled = [];
    /** @type {string[]} */ const archived = [];
    const rows = /** @type {Array<{ id: string, kind: import('./types.js').EntryKind, status: string, trust_level: string, locked: number, last_hit_at: number | null, created_at: number, updated_at: number }>} */ (
      db.prepare("SELECT id, kind, status, trust_level, locked, last_hit_at, created_at, updated_at FROM entries WHERE status IN ('active', 'stale')").all()
    );
    const setSt = db.prepare('UPDATE entries SET status=?, updated_at=? WHERE id=?');
    this._tx(() => {
      for (const r of rows) {
        if (r.locked) continue;
        // Only human-verified entries enjoy kind-based decay immunity; auto entries always decay
        if (r.trust_level === 'human' && IMMUNE_DECAY_KINDS.has(r.kind)) continue;
        if (r.status === 'active' && nowMs - Math.max(r.last_hit_at ?? 0, r.updated_at ?? r.created_at) > safeDaysStale * MS_DAY) {
          setSt.run('stale', nowMs, r.id); staled.push(r.id);
        } else if (r.status === 'stale' && nowMs - Math.max(r.last_hit_at ?? 0, r.updated_at) > safeDaysArchive * MS_DAY) {
          setSt.run('archived', nowMs, r.id); archived.push(r.id);
        }
      }
    });
    this.pruneExtractWatermarks(30 * MS_DAY, 200, nowMs);
    const anchorStaled = workspaceRoot
      ? this.verifyWorkspaceAnchors(workspaceRoot, { apply: true, includeStale: false }).markedStale
      : [];
    const pendingCandidates = Number(/** @type {{ cnt: number }} */ (db.prepare("SELECT COUNT(*) AS cnt FROM entries WHERE status='candidate'").get()).cnt);
    return { staled, archived, anchorStaled, residualUpdated: this.recomputeTagResiduals().updated, pendingCandidates };
  }

  /** @param {string} dirPath @param {{ scope?: string, status?: import('./types.js').EntryStatus }} [opts] @returns {import('./types.js').ImportSummary} */
  importSkillsFromDir(dirPath, { scope = 'global', status = 'active' } = {}) {
    /** @type {import('./types.js').ImportSummary} */
    const summary = { scanned: 0, imported: 0, deduplicated: 0, skipped: 0, errors: [] };
    if (!existsSync(dirPath)) return summary;
    /** @type {string[]} */ const files = [];
    walkSkillFiles(dirPath, files);
    for (const file of files.sort()) {
      summary.scanned++;
      try {
        const raw = readFileSync(file, 'utf8').trim();
        if (!raw) { summary.skipped++; continue; }
        const parsed = parseSkillMarkdown(raw);
        const title = (parsed.title || (basename(file).toLowerCase() === 'skill.md' ? basename(dirname(file)) : basename(file, extname(file)))).trim();
        const content = (parsed.description ? `${parsed.description}\n\n${parsed.body}` : parsed.body).trim();
        if (!content) { summary.skipped++; continue; }
        const { deduplicated } = this.upsertEntry({
          kind: 'skill', status, scope, title, content, sourceRef: file,
          tags: extractCleanTags(['skill', title, ...parsed.tags], `${title} ${parsed.description ?? ''}`),
        });
        if (deduplicated) summary.deduplicated++; else summary.imported++;
      } catch (err) {
        summary.errors.push({ file, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return summary;
  }

  /** @param {string} matchExpr @param {string | string[]} scopeOrScopes @param {string[]} statuses @param {number} limit */
  _queryFts(matchExpr, scopeOrScopes, statuses, limit) {
    const scopes = normalizeScopes(scopeOrScopes);
    if (!matchExpr || !statuses.length || !scopes.length) return [];
    const sph = scopes.map(() => '?').join(', ');
    const ph = statuses.map(() => '?').join(', ');
    try {
      return /** @type {Array<{ id: string, bm25: number }>} */ (
        this._db().prepare(`SELECT f.entry_id AS id, bm25(entries_fts) AS bm25 FROM entries_fts f
          JOIN entries e ON e.id=f.entry_id WHERE entries_fts MATCH ? AND e.scope IN (${sph}) AND e.status IN (${ph})
          ORDER BY bm25 ASC LIMIT ?`).all(matchExpr, ...scopes, ...statuses, limit)
      );
    } catch { return []; }
  }

  /** @param {string | string[]} scopeOrScopes @param {string[]} statuses */
  _loadRecallSnapshot(scopeOrScopes, statuses) {
    const scopes = normalizeScopes(scopeOrScopes);
    if (!scopes.length || !statuses.length) return { entries: [], residuals: new Map() };
    const db = this._db();
    const sph = scopes.map(() => '?').join(', ');
    const ph = statuses.map(() => '?').join(', ');
    const rows = /** @type {Array<Record<string, any>>} */ (db.prepare(`SELECT * FROM entries WHERE scope IN (${sph}) AND status IN (${ph})`).all(...scopes, ...statuses));
    /** @type {Map<string, string[]>} */ const tagMap = new Map();
    if (rows.length) {
      const links = /** @type {Array<{ entry_id: string, name: string }>} */ (db.prepare(
        `SELECT et.entry_id, t.name FROM entry_tags et JOIN tags t ON t.id=et.tag_id JOIN entries e ON e.id=et.entry_id WHERE e.scope IN (${sph}) AND e.status IN (${ph}) ORDER BY et.pos`,
      ).all(...scopes, ...statuses));
      for (const l of links) (tagMap.get(l.entry_id) ?? tagMap.set(l.entry_id, []).get(l.entry_id))?.push(l.name);
    }
    const residuals = new Map(/** @type {Array<{ name: string, intrinsic_residual: number }>} */ (
      db.prepare('SELECT name, intrinsic_residual FROM tags').all()
    ).map((t) => [t.name, Number(t.intrinsic_residual) || 1.0]));
    return { entries: rows.map((r) => mapEntry(r, tagMap.get(r.id) ?? [])), residuals };
  }

  getCounts() {
    const db = this._db();
    const count = (sql) => Number(/** @type {{ cnt: number }} */ (db.prepare(sql).get()).cnt);
    /** @type {Record<string, number>} */ const byStatus = {};
    /** @type {Record<string, number>} */ const byKind = {};
    /** @type {Record<string, number>} */ const byTrustLevel = { human: 0, auto: 0 };
    for (const r of /** @type {Array<{ status: string, cnt: number }>} */ (db.prepare('SELECT status, COUNT(*) AS cnt FROM entries GROUP BY status').all())) byStatus[r.status] = Number(r.cnt);
    for (const r of /** @type {Array<{ kind: string, cnt: number }>} */ (db.prepare('SELECT kind, COUNT(*) AS cnt FROM entries GROUP BY kind').all())) byKind[r.kind] = Number(r.cnt);
    for (const r of /** @type {Array<{ trust_level: string, cnt: number }>} */ (db.prepare('SELECT trust_level, COUNT(*) AS cnt FROM entries GROUP BY trust_level').all())) {
      const k = r.trust_level === 'human' ? 'human' : 'auto';
      byTrustLevel[k] = (byTrustLevel[k] ?? 0) + Number(r.cnt);
    }
    return {
      total: count('SELECT COUNT(*) AS cnt FROM entries'), byStatus, byKind, byTrustLevel,
      extractWatermarks: this.countExtractWatermarks(),
      tags: count('SELECT COUNT(*) AS cnt FROM tags'), digests: count('SELECT COUNT(*) AS cnt FROM timeline_digests'),
      healthState: this.healthState, ftsMode: this.ftsMode,
    };
  }

  close() {
    if (this._closed || !this.db) return;
    this._closed = true;
    try { this.db.close(); } finally { this.db = null; }
  }
}
