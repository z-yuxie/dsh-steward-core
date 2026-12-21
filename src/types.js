// @ts-check

/** @type {readonly ['fact', 'rule', 'skill', 'pitfall', 'event']} */
export const ENTRY_KINDS = Object.freeze(['fact', 'rule', 'skill', 'pitfall', 'event']);

/** @type {readonly ['candidate', 'active', 'stale', 'disputed', 'superseded', 'archived']} */
export const ENTRY_STATUSES = Object.freeze(['candidate', 'active', 'stale', 'disputed', 'superseded', 'archived']);

/** @type {Set<EntryKind>} */
export const IMMUNE_DECAY_KINDS = new Set(['fact', 'rule', 'skill']);

export const DEFAULT_HALF_LIFE_DAYS = 30;
export const MAX_TAGS_PER_ENTRY = 30;

/** @typedef {'fact' | 'rule' | 'skill' | 'pitfall' | 'event'} EntryKind */
/** @typedef {'candidate' | 'active' | 'stale' | 'disputed' | 'superseded' | 'archived'} EntryStatus */
/** @typedef {'healthy' | 'suspect' | 'recovering' | 'corrupt'} HealthState */

/**
 * @typedef {Object} MemoryEntry
 * @property {string} id
 * @property {EntryKind} kind
 * @property {EntryStatus} status
 * @property {string} scope
 * @property {string} title
 * @property {string} content
 * @property {string} sha256
 * @property {string[]} tags
 * @property {string} sourceRef
 * @property {string | null} errorSignature
 * @property {Float32Array | null} embedding
 * @property {string | null} modelSig
 * @property {boolean} locked
 * @property {string | null} supersedesId
 * @property {number} hits
 * @property {number | null} lastHitAt
 * @property {number} createdAt
 * @property {number} updatedAt
 */

/**
 * @typedef {Object} UpsertEntryInput
 * @property {string} [id]
 * @property {EntryKind} kind
 * @property {EntryStatus} [status]
 * @property {string} [scope]
 * @property {string} title
 * @property {string} content
 * @property {string[]} [tags]
 * @property {string} [sourceRef]
 * @property {string | null} [errorSignature]
 * @property {Float32Array | number[] | Uint8Array | null} [embedding]
 * @property {string | null} [modelSig]
 * @property {boolean} [locked]
 * @property {string | null} [supersedesId]
 * @property {boolean} [preserveExistingStatus]
 */

/** @typedef {{ id: string, scope: string, period: string, summary: string, createdAt: number, updatedAt: number }} TimelineDigest */

/**
 * @typedef {Object} RecallOptions
 * @property {string} [scope]
 * @property {number} [topK]
 * @property {number} [halfLifeDays]
 * @property {boolean} [includeStale]
 * @property {number} [minScore]
 * @property {Float32Array | number[] | null} [queryEmbedding]
 * @property {string | null} [modelSig]
 * @property {boolean} [recordHits]
 * @property {number} [nowMs]
 */

/** @typedef {{ entry: MemoryEntry, score: number, rrfScore: number, geoScore: number, decayFactor: number, novelty: number, sources: string[] }} RecallResult */
/** @typedef {{ daysStale?: number, daysArchive?: number, nowMs?: number }} SleepOptions */
/** @typedef {{ staled: string[], archived: string[], residualUpdated: number, pendingCandidates: number }} SleepSummary */
/** @typedef {{ scanned: number, imported: number, deduplicated: number, skipped: number, errors: Array<{ file: string, error: string }> }} ImportSummary */
