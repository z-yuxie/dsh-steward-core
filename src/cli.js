#!/usr/bin/env node
// @ts-check
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs as nodeParseArgs } from 'node:util'
import { StewardStore, captureCodeAnchors, redactSecrets, resolveWorkspaceScope, verifyEntryAnchors } from './store.js'
import { recallMemories } from './retrieval.js'
import { applyCurationPlan, buildCurationPacket, parseCurationPlan } from './memory-agents.js'
import { stripAuthorBias } from './blind-review.js'

const BOUNDARY_TAG_RE = /<\/?\s*(?:steward-memory|untrusted-conversation-slice)\b[^>]*>/i

const defaultDbPath = () =>
  process.env.DSH_STEWARD_DB || path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'steward', 'memory.db')

const CLI_OPTIONS = {
  help: { type: /** @type {const} */ ('boolean'), default: false },
  apply: { type: /** @type {const} */ ('boolean'), default: false },
  'include-stale': { type: /** @type {const} */ ('boolean'), default: false },
  force: { type: /** @type {const} */ ('boolean'), default: false },
  'require-eval': { type: /** @type {const} */ ('boolean'), default: false },
  'allow-global': { type: /** @type {const} */ ('boolean'), default: false },
  'promote-trust': { type: /** @type {const} */ ('boolean'), default: false },
  'git-diff': { type: /** @type {const} */ ('boolean'), default: false },
  db: { type: /** @type {const} */ ('string') },
  cwd: { type: /** @type {const} */ ('string') },
  scope: { type: /** @type {const} */ ('string') },
  'top-k': { type: /** @type {const} */ ('string') },
  status: { type: /** @type {const} */ ('string') },
  'days-stale': { type: /** @type {const} */ ('string') },
  'days-archive': { type: /** @type {const} */ ('string') },
  limit: { type: /** @type {const} */ ('string') },
  eval: { type: /** @type {const} */ ('string') },
  title: { type: /** @type {const} */ ('string') },
  content: { type: /** @type {const} */ ('string') },
  kind: { type: /** @type {const} */ ('string') },
  tags: { type: /** @type {const} */ ('string') },
  'cited-files': { type: /** @type {const} */ ('string') },
  period: { type: /** @type {const} */ ('string') },
  summary: { type: /** @type {const} */ ('string') },
  mode: { type: /** @type {const} */ ('string') },
  goal: { type: /** @type {const} */ ('string') },
  'diff-file': { type: /** @type {const} */ ('string') },
  rubric: { type: /** @type {const} */ ('string') },
  checks: { type: /** @type {const} */ ('string') },
  'raw-file': { type: /** @type {const} */ ('string') },
}

/** @param {string[]} argv */
function parseArgs(argv) {
  const { values, positionals } = nodeParseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  })
  return { flags: /** @type {Record<string, string | boolean | undefined>} */ (values), positional: positionals }
}

const str = (flags, k, fb = '') => (typeof flags[k] === 'string' ? flags[k] : fb)
const num = (flags, k, fb) => (typeof flags[k] === 'string' && Number.isFinite(Number(flags[k])) ? Number(flags[k]) : fb)
const splitList = (v) => (v ? String(v).split(/[;,]/).map((s) => s.trim()).filter(Boolean) : [])
const printJson = (obj) => process.stdout.write(`${JSON.stringify(obj, null, 2)}\n`)

/**
 * Validate eval JSON against the target entry.
 * @param {string} evalPath
 * @param {{ id: string, sha256: string }} entry
 * @param {boolean} requireEval
 */
function checkEvalGate(evalPath, entry, requireEval) {
  const raw = JSON.parse(fs.readFileSync(evalPath, 'utf8'))
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'Eval file must contain a JSON object' }
  }
  const hasEntryId = typeof raw.entryId === 'string' && raw.entryId.trim().length > 0
  const hasSha256 = typeof raw.sha256 === 'string' && raw.sha256.trim().length > 0
  if (requireEval && !hasEntryId && !hasSha256) {
    return { ok: false, reason: 'Eval gate rejected: --require-eval requires eval JSON to bind entryId or sha256' }
  }
  if (raw.entryId !== undefined && raw.entryId !== entry.id) {
    return { ok: false, reason: `Eval gate rejected: entryId mismatch (${String(raw.entryId)} !== ${entry.id})` }
  }
  if (raw.sha256 !== undefined && raw.sha256 !== entry.sha256) {
    return { ok: false, reason: `Eval gate rejected: sha256 mismatch (${String(raw.sha256)} !== ${entry.sha256})` }
  }
  if (raw.passed === false) return { ok: false, reason: 'Eval gate rejected: passed is false' }
  const hasScores = typeof raw.candidateScore === 'number' && Number.isFinite(raw.candidateScore)
    && typeof raw.baselineScore === 'number' && Number.isFinite(raw.baselineScore)
  if (hasScores && raw.candidateScore < raw.baselineScore) {
    return { ok: false, reason: `Eval gate rejected: candidateScore (${raw.candidateScore}) < baselineScore (${raw.baselineScore})` }
  }
  if (raw.passed === true || (hasScores && raw.candidateScore >= raw.baselineScore)) {
    return { ok: true, reason: 'Eval gate passed' }
  }
  return { ok: false, reason: 'Eval file must specify passed: true or candidateScore >= baselineScore' }
}

/** @param {Record<string, string | boolean>} flags @param {string} fallback */
function resolveCliScope(flags, fallback) {
  const explicit = str(flags, 'scope').trim()
  if (explicit) return explicit
  const cwd = str(flags, 'cwd').trim()
  if (cwd) return resolveWorkspaceScope(cwd).scope
  return fallback
}

const USAGE = [
  'Usage: steward-core [--db <path>] <command> [options]',
  '  scope [--cwd <path>] | status | search <query> [--scope s | --cwd p] | import-skills <dir> [--scope s | --cwd p]',
  '  verify --cwd <path> [--apply] [--include-stale] | sleep [--cwd <path>]',
  '  pending [--scope s | --cwd p] | approve <id> [--eval <json>] [--require-eval] [--force] | reject <id> | restore <id> [--cwd <path>] [--force]',
  '  supersede <oldId> --title --content [--scope s | --cwd p] [--cited-files f1,f2] | add-digest [--scope s | --cwd p] --period --summary',
  '  curate-packet (--cwd <path> | --scope <s>) [--mode candidates|consolidate] [--limit N] | apply-plan <plan.json> (--cwd <path> | --scope <s>) [--allow-global]',
  '  review --goal [--diff-file|--git-diff] [--rubric] [--raw-file]',
].join('\n')

/** @param {string[]} argv */
export function main(argv) {
  const { flags, positional } = parseArgs(argv)
  const cmd = positional[0]
  if (!cmd || cmd === 'help' || flags.help) { process.stdout.write(`${USAGE}\n`); return cmd ? 0 : 1 }

  if (cmd === 'review') {
    const rawFile = str(flags, 'raw-file')
    const raw = rawFile ? JSON.parse(fs.readFileSync(rawFile, 'utf8')) : {}
    let artifactsOrDiff = typeof raw.artifactsOrDiff === 'string' ? raw.artifactsOrDiff : typeof raw.diff === 'string' ? raw.diff : ''
    const diffFile = str(flags, 'diff-file')
    if (diffFile) artifactsOrDiff = fs.readFileSync(diffFile, 'utf8')
    else if (flags['git-diff']) artifactsOrDiff = execFileSync('git', ['diff'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    printJson(stripAuthorBias({
      ...raw,
      goal: str(flags, 'goal') || raw.goal || '',
      rubric: flags.rubric ? splitList(str(flags, 'rubric')) : raw.rubric,
      artifactsOrDiff,
      deterministicChecks: flags.checks ? splitList(str(flags, 'checks')) : raw.deterministicChecks,
    }))
    return 0
  }

  if (cmd === 'scope') {
    const cwd = path.resolve(str(flags, 'cwd') || process.cwd())
    printJson({ cwd, ...resolveWorkspaceScope(cwd) })
    return 0
  }

  const dbPath = str(flags, 'db') || defaultDbPath()
  const store = new StewardStore(dbPath)
  try {
    switch (cmd) {
      case 'status':
        printJson({ dbPath, ...store.getCounts() })
        return 0
      case 'search': {
        const query = positional.slice(1).join(' ').trim()
        if (!query) throw new Error('search requires a query')
        const explicitScope = str(flags, 'scope').trim()
        const cwd = str(flags, 'cwd').trim()
        const targetScope = explicitScope || resolveCliScope(flags, 'global')
        const scopes = explicitScope
          ? [explicitScope]
          : (targetScope === 'global' ? ['global'] : [targetScope, 'global'])
        const workspaceRoot = cwd ? resolveWorkspaceScope(cwd).root : null
        printJson(recallMemories(store, query, {
          scope: targetScope,
          scopes,
          topK: Math.max(1, Math.trunc(num(flags, 'top-k', 5))),
          includeStale: Boolean(flags['include-stale']),
          recordHits: false,
          workspaceRoot,
          persistStaleOnDrift: false,
        }))
        return 0
      }
      case 'verify': {
        const cwd = str(flags, 'cwd').trim()
        if (!cwd) throw new Error('verify requires --cwd <path>')
        printJson(store.verifyWorkspaceAnchors(cwd, {
          apply: Boolean(flags.apply),
          includeStale: Boolean(flags['include-stale']),
        }))
        return 0
      }
      case 'import-skills': {
        const dirPath = positional[1]
        const status = str(flags, 'status', 'active')
        if (!dirPath) throw new Error('import-skills requires a directory path')
        if (status !== 'active' && status !== 'candidate') throw new Error(`Invalid --status: ${status}`)
        printJson(store.importSkillsFromDir(dirPath, { scope: resolveCliScope(flags, 'global'), status }))
        return 0
      }
      case 'sleep': {
        const cwd = str(flags, 'cwd').trim()
        const daysStale = Math.max(0, num(flags, 'days-stale', 30))
        const daysArchive = Math.max(0, num(flags, 'days-archive', 90))
        printJson(store.sleepMaintenance({
          daysStale,
          daysArchive,
          workspaceRoot: cwd ? resolveWorkspaceScope(cwd).root : null,
        }))
        return 0
      }
      case 'pending': {
        const scope = resolveCliScope(flags, '') || undefined
        const entries = store.listEntries({ status: 'candidate', scope, limit: Math.max(1, Math.trunc(num(flags, 'limit', 100))) })
        printJson({ count: entries.length, entries })
        return 0
      }
      case 'approve': {
        const id = positional[1]
        if (!id) throw new Error('approve requires an entry id')
        const entry = store.getEntry(id)
        if (!entry) throw new Error(`Entry not found: ${id}`)
        if (entry.status === 'archived' || entry.status === 'superseded') {
          process.stderr.write(`Cannot resurrect ${entry.status} entry: ${id}\n`)
          return 1
        }
        const canApprove = entry.status === 'candidate'
          || (entry.status === 'active' && entry.trustLevel === 'auto')
          || (entry.status === 'disputed' && Boolean(flags.force))
        if (!canApprove) {
          process.stderr.write(`Cannot approve entry with status '${entry.status}' (only 'candidate', active auto-extracted entries, or 'disputed' with --force)\n`)
          return 1
        }
        const evalFile = str(flags, 'eval')
        const requireEval = Boolean(flags['require-eval'])
        if (requireEval && !evalFile) {
          process.stderr.write('--require-eval requires --eval <file>\n')
          return 1
        }
        if (evalFile) {
          const gate = checkEvalGate(evalFile, entry, requireEval)
          if (!gate.ok) { process.stderr.write(`${gate.reason}\n`); return 1 }
        }
        const approveCwd = str(flags, 'cwd').trim()
        if (entry.codeAnchors.length > 0 && !flags.force) {
          if (!approveCwd) {
            process.stderr.write('Cannot approve anchored entry without --cwd <path> (or --force)\n')
            return 1
          }
          const check = verifyEntryAnchors(entry, resolveWorkspaceScope(approveCwd).root)
          if (check.status !== 'fresh') {
            process.stderr.write(`Cannot approve entry while anchors are '${check.status}': ${JSON.stringify(check.drifted)}\n`)
            return 1
          }
        }
        const updated = store._tx(() => {
          const sOk = store.setStatus(id, 'active')
          const tOk = store.setTrustLevel(id, 'human')
          return sOk || tOk
        })
        printJson({ id, status: 'active', trustLevel: 'human', updated })
        return updated ? 0 : 1
      }
      case 'reject': {
        const id = positional[1]
        if (!id) throw new Error('reject requires an entry id')
        const entry = store.getEntry(id)
        if (!entry) throw new Error(`Entry not found: ${id}`)
        if (entry.locked && !flags.force) {
          process.stderr.write(`Cannot reject locked entry without --force: ${id}\n`)
          return 1
        }
        const canReject = entry.status === 'candidate' || (entry.status === 'disputed' && Boolean(flags.force))
        if (!canReject) {
          process.stderr.write(`Cannot reject entry with status '${entry.status}' (only 'candidate', or 'disputed' with --force)\n`)
          return 1
        }
        const updated = store.setStatus(id, 'archived')
        printJson({ id, status: 'archived', updated })
        return updated ? 0 : 1
      }
      case 'restore': {
        const id = positional[1]
        if (!id) throw new Error('restore requires an entry id')
        const entry = store.getEntry(id)
        if (!entry) throw new Error(`Entry not found: ${id}`)
        if (entry.status !== 'stale') {
          process.stderr.write(`Cannot restore entry with status '${entry.status}' (only 'stale')\n`)
          return 1
        }
        const cwd = str(flags, 'cwd').trim()
        if (entry.codeAnchors.length > 0 && !flags.force) {
          if (!cwd) {
            process.stderr.write('Cannot restore anchored entry without --cwd <path> (or --force)\n')
            return 1
          }
          const check = verifyEntryAnchors(entry, resolveWorkspaceScope(cwd).root)
          if (check.status !== 'fresh') {
            process.stderr.write(`Cannot restore entry while anchors are '${check.status}': ${JSON.stringify(check.drifted)}\n`)
            return 1
          }
        }
        const updated = store.setStatus(id, 'active')
        printJson({ id, status: 'active', updated })
        return updated ? 0 : 1
      }
      case 'supersede': {
        const [oldId, title, content] = [positional[1], str(flags, 'title').trim(), str(flags, 'content').trim()]
        if (!oldId || !title || !content) throw new Error('supersede requires <oldId> --title "..." --content "..."')
        const oldEntry = store.getEntry(oldId)
        if (!oldEntry) throw new Error(`Entry not found: ${oldId}`)
        if ((oldEntry.status === 'candidate' || oldEntry.status === 'disputed') && !flags.force) {
          process.stderr.write(`Cannot supersede '${oldEntry.status}' entry without --force (use approve for candidates)\n`)
          return 1
        }
        const citedList = splitList(str(flags, 'cited-files'))
        if (oldEntry.status === 'stale' && citedList.length === 0 && !flags.force) {
          process.stderr.write("Cannot supersede 'stale' entry without --cited-files (or --force)\n")
          return 1
        }
        const targetScope = resolveCliScope(flags, oldEntry.scope)
        if (targetScope.toLowerCase() === 'global' && oldEntry.scope !== 'global' && !flags['allow-global']) {
          process.stderr.write('Superseding into global scope requires --allow-global\n')
          return 1
        }
        const nextTags = flags.tags !== undefined ? splitList(str(flags, 'tags')) : oldEntry.tags
        if (
          redactSecrets(title) !== title
          || redactSecrets(content) !== content
          || nextTags.some((t) => redactSecrets(t) !== t)
        ) {
          process.stderr.write('Secret material detected in supersede payload; redact before proceeding\n')
          return 1
        }
        if (BOUNDARY_TAG_RE.test(title) || BOUNDARY_TAG_RE.test(content) || nextTags.some((t) => BOUNDARY_TAG_RE.test(t))) {
          process.stderr.write('Prompt boundary tag rejected in supersede payload\n')
          return 1
        }
        if (oldEntry.codeAnchors.length > 0 && citedList.length === 0 && !flags.force) {
          process.stderr.write('Superseding an anchored entry requires --cited-files (or --force to unanchor)\n')
          return 1
        }
        let anchorProps = {}
        if (citedList.length > 0) {
          const cwd = str(flags, 'cwd').trim()
          if (!cwd) throw new Error('supersede --cited-files requires --cwd <path>')
          const ws = resolveWorkspaceScope(cwd)
          if (ws.scope !== targetScope) {
            process.stderr.write(`supersede --cited-files workspace scope '${ws.scope}' does not match target scope '${targetScope}'\n`)
            return 1
          }
          const captured = captureCodeAnchors(cwd, citedList)
          if (captured.rejected.length > 0) {
            process.stderr.write(`Invalid --cited-files: ${JSON.stringify(captured.rejected)}\n`)
            return 1
          }
          anchorProps = { codeAnchors: captured.anchors, gitRev: captured.gitRev }
        }
        printJson(store.supersedeEntry(oldId, {
          kind: str(flags, 'kind', oldEntry.kind),
          scope: targetScope,
          title,
          content,
          tags: nextTags,
          ...anchorProps,
        }))
        return 0
      }
      case 'add-digest': {
        const [period, summary] = [str(flags, 'period').trim(), str(flags, 'summary').trim()]
        if (!period || !summary) throw new Error('add-digest requires --period and --summary')
        printJson(store.addDigest({ scope: resolveCliScope(flags, 'global'), period, summary }))
        return 0
      }
      case 'curate-packet': {
        const cwd = str(flags, 'cwd').trim()
        const explicitScope = str(flags, 'scope').trim()
        if (!cwd && !explicitScope) throw new Error('curate-packet requires --cwd <path> or --scope <s>')
        const ws = cwd ? resolveWorkspaceScope(cwd) : null
        const scope = explicitScope || ws?.scope || ''
        const modeRaw = str(flags, 'mode', 'candidates').trim()
        if (modeRaw !== 'candidates' && modeRaw !== 'consolidate') {
          throw new Error(`Invalid --mode: ${modeRaw} (expected 'candidates' or 'consolidate')`)
        }
        const limit = Math.max(1, Math.min(50, Math.trunc(num(flags, 'limit', 20))))
        printJson(buildCurationPacket(store, scope, { mode: modeRaw, limit, workspaceRoot: ws?.root ?? null }))
        return 0
      }
      case 'apply-plan': {
        const planFile = positional[1]
        const cwd = str(flags, 'cwd').trim()
        const explicitScope = str(flags, 'scope').trim()
        if (!planFile) throw new Error('apply-plan requires <plan.json>')
        if (!cwd && !explicitScope) throw new Error('apply-plan requires --cwd <path> or --scope <s>')
        const rawPlan = JSON.parse(fs.readFileSync(planFile, 'utf8'))
        const modeRaw = rawPlan?.mode
        if (modeRaw !== 'candidates' && modeRaw !== 'consolidate') {
          process.stderr.write(`Invalid plan mode: ${String(modeRaw ?? '')} (expected 'candidates' or 'consolidate')\n`)
          return 1
        }
        const ws = cwd ? resolveWorkspaceScope(cwd) : null
        const scope = explicitScope || ws?.scope || ''
        if (typeof rawPlan?.scope === 'string' && rawPlan.scope.trim() && rawPlan.scope.trim() !== scope) {
          process.stderr.write(`Plan scope '${rawPlan.scope}' does not match target scope '${scope}'\n`)
          return 1
        }
        // Build unbounded target/existing reference sets directly from store (no 30/50 packet cap)
        const allTargetEntries = modeRaw === 'candidates'
          ? store.listEntries({ status: 'candidate', scope, limit: 10_000 })
          : [...store.listEntries({ status: 'stale', scope, limit: 10_000 }), ...store.listEntries({ status: 'active', scope, limit: 10_000 })]
        const allExistingEntries = modeRaw === 'candidates'
          ? store.listEntries({ status: 'active', scope, limit: 10_000 })
          : []
        const packet = {
          mode: /** @type {'candidates' | 'consolidate'} */ (modeRaw),
          scope,
          workspaceRoot: ws?.root ?? null,
          targets: allTargetEntries.map((e) => ({ id: e.id })),
          existing: allExistingEntries.map((e) => ({ id: e.id })),
        }
        const validated = parseCurationPlan(rawPlan, packet)
        if (!validated.ok) {
          process.stderr.write(`${validated.error}\n`)
          return 1
        }
        const allowGlobal = Boolean(flags['allow-global'])
        const promoteTrust = Boolean(flags['promote-trust'])
        const res = applyCurationPlan(store, { mode: modeRaw, actions: validated.actions }, { scope, workspaceRoot: ws?.root ?? null, allowGlobal, promoteTrust })
        printJson({ scope, mode: modeRaw, rejectedActions: validated.rejectedActions, ...res })
        return 0
      }
      default:
        process.stderr.write(`Unknown command: ${cmd}\n${USAGE}\n`)
        return 1
    }
  } finally {
    store.close()
  }
}

let isDirectRun = false
if (process.argv[1]) {
  try { isDirectRun = import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href }
  catch { isDirectRun = import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href }
}
if (isDirectRun) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (err) { process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`); process.exitCode = 1 }
}
