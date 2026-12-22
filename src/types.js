// @ts-check

/** @type {readonly ['fact', 'rule', 'skill', 'pitfall', 'preference', 'event']} */
export const ENTRY_KINDS = Object.freeze(['fact', 'rule', 'skill', 'pitfall', 'preference', 'event']);

/** @type {readonly ['candidate', 'active', 'stale', 'disputed', 'superseded', 'archived']} */
export const ENTRY_STATUSES = Object.freeze(['candidate', 'active', 'stale', 'disputed', 'superseded', 'archived']);

/** @type {readonly ['human', 'auto']} */
export const TRUST_LEVELS = Object.freeze(['human', 'auto']);

/** @type {Set<EntryKind>} */
export const IMMUNE_DECAY_KINDS = new Set(['fact', 'rule', 'skill', 'preference']);

export const DEFAULT_HALF_LIFE_DAYS = 30;
export const MAX_TAGS_PER_ENTRY = 30;
export const MAX_ANCHORS_PER_ENTRY = 8;
export const MAX_ANCHOR_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_PROPOSAL_TITLE_CHARS = 160;
export const MAX_PROPOSAL_CONTENT_CHARS = 4000;

/** @typedef {'fact' | 'rule' | 'skill' | 'pitfall' | 'preference' | 'event'} EntryKind */
/** @typedef {'candidate' | 'active' | 'stale' | 'disputed' | 'superseded' | 'archived'} EntryStatus */
/** @typedef {'human' | 'auto'} TrustLevel */
/** @typedef {'healthy' | 'suspect' | 'recovering' | 'corrupt'} HealthState */
/** @typedef {{ path: string, sha256: string, symbol?: string }} CodeAnchor */
/** @typedef {{ path: string, reason: 'modified' | 'missing' | 'invalid', symbol?: string }} DriftedAnchor */
/** @typedef {'none' | 'fresh' | 'drifted' | 'unverified'} AnchorStatus */
/** @typedef {{ status: AnchorStatus, drifted: DriftedAnchor[] }} AnchorVerification */

/**
 * @typedef {Object} MemoryEntry
 * @property {string} id
 * @property {EntryKind} kind
 * @property {EntryStatus} status
 * @property {TrustLevel} trustLevel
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
 * @property {CodeAnchor[]} codeAnchors
 * @property {string | null} gitRev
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
 * @property {TrustLevel} [trustLevel]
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
 * @property {CodeAnchor[]} [codeAnchors]
 * @property {string | null} [gitRev]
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
 * @property {string | null} [workspaceRoot]
 * @property {boolean} [persistStaleOnDrift]
 */

/** @typedef {{ entry: MemoryEntry, score: number, rrfScore: number, geoScore: number, decayFactor: number, novelty: number, sources: string[], anchorStatus: AnchorStatus, driftedAnchors: DriftedAnchor[] }} RecallResult */
/** @typedef {{ daysStale?: number, daysArchive?: number, nowMs?: number, workspaceRoot?: string | null }} SleepOptions */
/** @typedef {{ staled: string[], archived: string[], anchorStaled: string[], residualUpdated: number, pendingCandidates: number }} SleepSummary */
/** @typedef {{ scanned: number, imported: number, deduplicated: number, skipped: number, errors: Array<{ file: string, error: string }> }} ImportSummary */
