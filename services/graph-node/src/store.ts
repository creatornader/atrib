// SPDX-License-Identifier: Apache-2.0

/**
 * Record store for the graph query service, kept in SQLite.
 *
 * Records and their indexes live in a database file, so the memory this
 * service needs depends on the requests it is serving, not on how many records
 * it holds. Until December 2026 every record and index was held in JavaScript
 * objects at about 3.3KB of heap each, which tied the machine size to the size
 * of the log (D201 in DECISIONS.md).
 *
 * The database is derived. The JSONL archive (persistence.ts) stays the durable
 * copy, and a database that is missing, or found damaged or in another format
 * when it is opened, is rebuilt from it.
 *
 * `createRecordStore()` with no path keeps the same database in memory. Tests
 * and embedders use that form, so they exercise the same queries as production.
 */

import { mkdirSync, rmSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { canonicalRecord, sha256, hexEncode, base64urlEncode, genesisChainRoot } from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import type { GapNode } from './graph-builder.js'

export interface StoredRecordReference {
  record: AtribRecord
  record_hash: string
  log_index: number | null
}

export interface CreatorRecordsQuery {
  /** Inclusive lower bound on the record timestamp. */
  since: number | null
  /** Inclusive upper bound on the record timestamp. */
  until: number | null
  /** Which end of the window to keep when more than `limit` records match. */
  direction: 'newest' | 'oldest'
  limit: number
}

export interface RecordStore {
  /**
   * Add a record. logIndex is optional; when supplied (typically by
   * log-node fanout via the x-atrib-log-index header), revocation
   * semantics per §1.9.3 require it. When omitted, revocation cannot
   * be applied to records signed by this creator_key.
   *
   * Pass `signatureValid` when the caller has just run `verifyRecord`; without
   * it the first read of the record checks.
   *
   * Returns `true` when the store learned something: a new record, or the
   * log_index of one it held without. Returns `false` for a plain duplicate.
   */
  addRecord(record: AtribRecord, logIndex?: number, signatureValid?: boolean): boolean
  /** Whether `addRecord` with the same arguments would return `true`. */
  needsRecord(record: AtribRecord, logIndex?: number): boolean
  /**
   * The outcome of `verifyRecord` for a stored record, or null when it has not
   * been checked since this database was built.
   */
  getSignatureValid(recordHashHex: string): boolean | null
  setSignatureValid(recordHashHex: string, valid: boolean): void
  addGapNode(gapNode: GapNode): void
  getRecordsByContextId(contextId: string): AtribRecord[]
  getGapNodesByContextId(contextId: string): GapNode[]
  getSessionsByCreatorKey(creatorKey: string): SessionSummary[]
  /** Whether any stored record was signed by this key. */
  hasCreator(creatorKey: string): boolean
  /**
   * One creator's records across all contexts within a time window, sorted from
   * the requested end, plus how many matched before the limit.
   */
  getRecordsByCreatorKey(
    creatorKey: string,
    query: CreatorRecordsQuery,
  ): { records: AtribRecord[]; total: number }
  hasContext(contextId: string): boolean
  /**
   * Every key_revocation record, across all contexts. A key revoked in one
   * session is retired everywhere (§1.9), so the revocation registry needs all
   * of them; it needs no other record.
   */
  getRevocationRecords(): { record: AtribRecord; log_index: number | null }[]
  /** Count of distinct records in the store. O(1). */
  getRecordCount(): number
  /**
   * Count of distinct context_ids in the store. O(1); reported by /v1/stats so
   * operators can see session breadth alongside record volume.
   */
  getContextCount(): number
  /**
   * Changes whenever anything a response could depend on changes: a new record,
   * a gap node, or a log_index learned late. For cache invalidation.
   */
  getRevision(): number
  /** Changes when a key_revocation record is added or learns its log_index. */
  getRevocationRevision(): number
  /** log_index for a specific record_hash, or null if unknown. */
  getLogIndex(recordHashHex: string): number | null
  /** Stored record for a specific record_hash, or null if absent. */
  getRecordByHash(recordHashHex: string): StoredRecordReference | null
  /** Stored record whose first 16 hash bytes match a provenance token. */
  getRecordByToken16(token16: string, excludeContextId?: string): StoredRecordReference | null
  /** Run `write` as one transaction: all of its writes are kept, or none. */
  transaction(write: () => void): void
  /**
   * How many bytes of the archive are known to be in this store. Startup
   * replays only what follows.
   */
  getArchiveOffset(): number
  setArchiveOffset(offset: number): void
  close(): void
}

export interface SessionSummary {
  context_id: string
  first_seen: number
  last_seen: number
  node_count: number
  has_transaction: boolean
  /**
   * Per-event-type record counts within the context_id. Surfaces session
   * composition (e.g., 568 tool_call, 469 annotation, 196 observation, 51
   * revision). Zero-count types are omitted to keep responses compact.
   * Mirrors log-node's by-creator helper which has carried this since
   * inception. Specified as OPTIONAL in §3.4.4; implementations MAY include.
   */
  count_by_event_type: Record<string, number>
  /**
   * True when the context_id contains a genesis record (chain_root =
   * SHA-256(context_id) per §1.2.3). Distinguishes "session that started
   * here" from "single record that landed alone with no chain root."
   */
  has_genesis: boolean
}

export interface RecordStoreOptions {
  /** Database file. Omit to keep the database in memory. */
  path?: string
}

/**
 * Bump when the schema changes, or when `verifyRecord` starts rejecting records
 * it used to accept (stored outcomes would be stale). The database is then
 * rebuilt.
 */
const SCHEMA_VERSION = 1

/** Page cache ceiling, in KiB. This bounds SQLite's memory at any store size. */
const CACHE_KIB = 32 * 1024

const EVENT_TYPE_PREFIX = 'https://atrib.dev/v1/types/'

const REVOCATION_TYPE_LIST = ['key_revocation', `${EVENT_TYPE_PREFIX}key_revocation`]
const REVOCATION_TYPES = `('${REVOCATION_TYPE_LIST.join("', '")}')`

// records_by_context covers the session summary query, so listing a creator's
// sessions never reads record bodies. record_hash needs no separate token
// index: a provenance token is the first 16 bytes of the hash, so its lookup is
// a range on the unique index.
const SCHEMA = `
  CREATE TABLE records (
    seq INTEGER PRIMARY KEY,
    record_hash BLOB NOT NULL UNIQUE,
    context_id TEXT NOT NULL,
    creator_key TEXT NOT NULL,
    event_type TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    is_genesis INTEGER NOT NULL,
    log_index INTEGER,
    signature_valid INTEGER,
    body TEXT NOT NULL
  ) STRICT;
  CREATE INDEX records_by_context ON records (context_id, event_type, timestamp, is_genesis);
  CREATE INDEX records_by_creator ON records (creator_key, timestamp, context_id);
  CREATE INDEX revocation_records ON records (seq) WHERE event_type IN ${REVOCATION_TYPES};
  CREATE TABLE meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT;
`

interface StoredRow {
  record_hash: Uint8Array
  log_index: number | null
  body: string
}

/**
 * Open a store. A database file that is damaged, or that another schema version
 * wrote, is replaced by an empty one: the caller replays the archive from
 * `getArchiveOffset()`, which is then 0. Any other failure, such as a full
 * disk, is thrown and leaves the file alone.
 */
export function createRecordStore(options: RecordStoreOptions = {}): RecordStore {
  const { path } = options
  if (path === undefined) return bindStore(openDatabase(':memory:'))
  mkdirSync(dirname(path), { recursive: true })
  try {
    return bindStore(openDatabase(path))
  } catch (err) {
    if (!isUnusable(err)) throw err
    // eslint-disable-next-line no-console
    console.error(
      `atrib-graph: rebuilding the record database at ${path}: ${(err as Error).message}`,
    )
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${path}${suffix}`, { force: true })
    return bindStore(openDatabase(path))
  }
}

class SchemaVersionError extends Error {}

const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26

function isUnusable(err: unknown): boolean {
  if (err instanceof SchemaVersionError) return true
  const { errcode } = err as { errcode?: number }
  // The low byte is the primary code; the rest only refines it.
  return errcode !== undefined && [SQLITE_CORRUPT, SQLITE_NOTADB].includes(errcode & 0xff)
}

function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    // synchronous=NORMAL can lose the last commits to a host crash, never
    // corrupt the file. Those records are in the archive after the stored
    // offset, so the next startup replays them.
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA cache_size = -${CACHE_KIB};
    `)
    const version = (db.prepare('PRAGMA user_version').get() as { user_version: number })
      .user_version
    if (version === 0) {
      db.exec(`BEGIN; ${SCHEMA} PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
    } else if (version !== SCHEMA_VERSION) {
      throw new SchemaVersionError(`schema version ${version}, expected ${SCHEMA_VERSION}`)
    }
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function bindStore(db: DatabaseSync): RecordStore {
  const sql = {
    insert: db.prepare(`
      INSERT INTO records
        (record_hash, context_id, creator_key, event_type, timestamp, is_genesis, log_index,
         signature_valid, body)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (record_hash) DO NOTHING`),
    learnLogIndex: db.prepare(
      'UPDATE records SET log_index = ? WHERE record_hash = ? AND log_index IS NULL',
    ),
    signatureValid: db.prepare('SELECT signature_valid FROM records WHERE record_hash = ?'),
    setSignatureValid: db.prepare('UPDATE records SET signature_valid = ? WHERE record_hash = ?'),
    contextExists: db.prepare('SELECT 1 FROM records WHERE context_id = ? LIMIT 1'),
    creatorExists: db.prepare('SELECT 1 FROM records WHERE creator_key = ? LIMIT 1'),
    byContext: db.prepare('SELECT body FROM records WHERE context_id = ? ORDER BY seq'),
    byHash: db.prepare('SELECT record_hash, log_index, body FROM records WHERE record_hash = ?'),
    logIndex: db.prepare('SELECT log_index FROM records WHERE record_hash = ?'),
    byToken: db.prepare(`
      SELECT record_hash, log_index, body FROM records
      WHERE record_hash BETWEEN ? AND ? AND context_id IS NOT ?
      ORDER BY seq LIMIT 1`),
    revocations: db.prepare(`
      SELECT log_index, body FROM records
      WHERE event_type IN ${REVOCATION_TYPES} ORDER BY seq`),
    creatorContexts: db.prepare(
      'SELECT context_id, min(seq) AS first FROM records WHERE creator_key = ? GROUP BY context_id ORDER BY first',
    ),
    contextSummary: db.prepare(`
      SELECT event_type, count(*) AS n, min(timestamp) AS first_seen,
             max(timestamp) AS last_seen, max(is_genesis) AS has_genesis
      FROM records WHERE context_id = ? GROUP BY event_type`),
    creatorCount: db.prepare(`
      SELECT count(*) AS n FROM records
      WHERE creator_key = ? AND timestamp BETWEEN ? AND ?`),
    creatorNewest: db.prepare(`
      SELECT body FROM records WHERE creator_key = ? AND timestamp BETWEEN ? AND ?
      ORDER BY timestamp DESC, seq DESC LIMIT ?`),
    creatorOldest: db.prepare(`
      SELECT body FROM records WHERE creator_key = ? AND timestamp BETWEEN ? AND ?
      ORDER BY timestamp, seq LIMIT ?`),
    getMeta: db.prepare('SELECT value FROM meta WHERE key = ?'),
    setMeta: db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
    ),
  }

  // Counted once at open and kept current here, so /v1/stats stays O(1).
  let recordCount = 0
  let contextCount = 0
  let revision = 0
  let revocationRevision = 0
  const recount = (): void => {
    recordCount = count(db, 'SELECT count(*) AS n FROM records')
    contextCount = count(db, 'SELECT count(DISTINCT context_id) AS n FROM records')
  }
  recount()

  // Gap nodes are not signed records and were never archived, so they last as
  // long as the process.
  const gapsByContext = new Map<string, GapNode[]>()

  return {
    addRecord(record: AtribRecord, logIndex?: number, signatureValid?: boolean): boolean {
      const digest = sha256(canonicalRecord(record))
      const isNewContext = sql.contextExists.get(record.context_id) === undefined
      const inserted = sql.insert.run(
        digest,
        record.context_id,
        record.creator_key,
        record.event_type,
        record.timestamp,
        record.chain_root === genesisChainRoot(record.context_id) ? 1 : 0,
        logIndex ?? null,
        signatureValid === undefined ? null : Number(signatureValid),
        JSON.stringify(record),
      )
      if (inserted.changes === 0) {
        // Already stored. If it came without a log_index and now has one (a
        // backfill, or a fanout after a direct ingest), keep the index.
        if (logIndex === undefined || sql.learnLogIndex.run(logIndex, digest).changes === 0) {
          return false
        }
        revision += 1
        if (REVOCATION_TYPE_LIST.includes(record.event_type)) revocationRevision += 1
        return true
      }
      recordCount += 1
      if (isNewContext) contextCount += 1
      revision += 1
      if (REVOCATION_TYPE_LIST.includes(record.event_type)) revocationRevision += 1
      return true
    },

    needsRecord(record: AtribRecord, logIndex?: number): boolean {
      const row = sql.logIndex.get(sha256(canonicalRecord(record))) as
        { log_index: number | null } | undefined
      return row === undefined || (row.log_index === null && logIndex !== undefined)
    },

    getSignatureValid(recordHashHex: string): boolean | null {
      const hash = hashBytes(recordHashHex)
      const row =
        hash && (sql.signatureValid.get(hash) as { signature_valid: number | null } | undefined)
      return row ? (row.signature_valid === null ? null : row.signature_valid === 1) : null
    },

    setSignatureValid(recordHashHex: string, valid: boolean): void {
      const hash = hashBytes(recordHashHex)
      if (hash) sql.setSignatureValid.run(Number(valid), hash)
    },

    addGapNode(gapNode: GapNode): void {
      const list = gapsByContext.get(gapNode.context_id) ?? []
      list.push(gapNode)
      gapsByContext.set(gapNode.context_id, list)
      revision += 1
    },

    getRecordsByContextId(contextId: string): AtribRecord[] {
      return parseBodies(sql.byContext, contextId)
    },

    getGapNodesByContextId(contextId: string): GapNode[] {
      return gapsByContext.get(contextId) ?? []
    },

    getSessionsByCreatorKey(creatorKey: string): SessionSummary[] {
      const contexts = sql.creatorContexts.all(creatorKey) as unknown as { context_id: string }[]
      return contexts
        .map(({ context_id }) =>
          summarizeSession(
            context_id,
            sql.contextSummary.all(context_id) as unknown as SummaryRow[],
            gapsByContext.get(context_id)?.length ?? 0,
          ),
        )
        .sort((a, b) => b.last_seen - a.last_seen)
    },

    hasCreator(creatorKey: string): boolean {
      return sql.creatorExists.get(creatorKey) !== undefined
    },

    getRecordsByCreatorKey(
      creatorKey: string,
      { since, until, direction, limit }: CreatorRecordsQuery,
    ): { records: AtribRecord[]; total: number } {
      const window = [
        creatorKey,
        since ?? Number.MIN_SAFE_INTEGER,
        until ?? Number.MAX_SAFE_INTEGER,
      ] as const
      const { n: total } = sql.creatorCount.get(...window) as { n: number }
      const statement = direction === 'oldest' ? sql.creatorOldest : sql.creatorNewest
      return { records: parseBodies(statement, ...window, limit), total }
    },

    hasContext(contextId: string): boolean {
      return sql.contextExists.get(contextId) !== undefined || gapsByContext.has(contextId)
    },

    getRevocationRecords(): { record: AtribRecord; log_index: number | null }[] {
      const rows = sql.revocations.all() as unknown as Omit<StoredRow, 'record_hash'>[]
      return rows.map(({ body, log_index }) => ({
        record: JSON.parse(body) as AtribRecord,
        log_index,
      }))
    },

    getRecordCount(): number {
      return recordCount
    },

    getContextCount(): number {
      return contextCount
    },

    getRevision(): number {
      return revision
    },

    getRevocationRevision(): number {
      return revocationRevision
    },

    getLogIndex(recordHashHex: string): number | null {
      const hash = hashBytes(recordHashHex)
      const row = hash && (sql.logIndex.get(hash) as { log_index: number | null } | undefined)
      return row?.log_index ?? null
    },

    getRecordByHash(recordHashHex: string): StoredRecordReference | null {
      const hash = hashBytes(recordHashHex)
      return hash && toReference(sql.byHash.get(hash))
    },

    getRecordByToken16(token16: string, excludeContextId?: string): StoredRecordReference | null {
      const prefix = Buffer.from(token16, 'base64url')
      // Reject anything that is not the exact encoding of 16 bytes: the decoder
      // is lenient, and a lenient match would resolve a malformed token.
      if (prefix.length !== 16 || base64urlEncode(prefix) !== token16) return null
      const from = Buffer.concat([prefix, Buffer.alloc(16, 0x00)])
      const to = Buffer.concat([prefix, Buffer.alloc(16, 0xff)])
      return toReference(sql.byToken.get(from, to, excludeContextId ?? null))
    },

    transaction(write: () => void): void {
      db.exec('BEGIN')
      try {
        write()
        db.exec('COMMIT')
      } catch (err) {
        // SQLite has already rolled back after some errors, a full disk for one.
        if (db.isTransaction) db.exec('ROLLBACK')
        recount()
        throw err
      }
    },

    getArchiveOffset(): number {
      const row = sql.getMeta.get('archive_offset') as { value: number } | undefined
      return row?.value ?? 0
    },

    setArchiveOffset(offset: number): void {
      sql.setMeta.run('archive_offset', offset)
    },

    close(): void {
      db.close()
    },
  }
}

/**
 * Decode a record hash, or null when it is not 64 lowercase hex characters. The
 * hex decoder accepts uppercase and stops at the first bad character, and
 * references inside records are not checked at ingest.
 */
function hashBytes(hex: string): Buffer | null {
  return /^[0-9a-f]{64}$/.test(hex) ? Buffer.from(hex, 'hex') : null
}

function count(db: DatabaseSync, query: string): number {
  return (db.prepare(query).get() as { n: number }).n
}

/** Parse row by row, so the raw text of a large result is never all in memory. */
function parseBodies(statement: StatementSync, ...params: SQLInputValue[]): AtribRecord[] {
  const records: AtribRecord[] = []
  for (const row of statement.iterate(...params)) {
    records.push(JSON.parse((row as unknown as { body: string }).body) as AtribRecord)
  }
  return records
}

function toReference(row: unknown): StoredRecordReference | null {
  if (row === undefined) return null
  const { record_hash, log_index, body } = row as StoredRow
  return {
    record: JSON.parse(body) as AtribRecord,
    record_hash: `sha256:${hexEncode(record_hash)}`,
    log_index,
  }
}

interface SummaryRow {
  event_type: string
  n: number
  first_seen: number
  last_seen: number
  has_genesis: number
}

function summarizeSession(
  contextId: string,
  rows: SummaryRow[],
  gapNodeCount: number,
): SessionSummary {
  let firstSeen = Infinity
  let lastSeen = -Infinity
  let nodeCount = gapNodeCount
  let hasGenesis = false
  const countByEventType: Record<string, number> = {}
  for (const row of rows) {
    firstSeen = Math.min(firstSeen, row.first_seen)
    lastSeen = Math.max(lastSeen, row.last_seen)
    nodeCount += row.n
    if (row.has_genesis === 1) hasGenesis = true
    const label = row.event_type.startsWith(EVENT_TYPE_PREFIX)
      ? row.event_type.slice(EVENT_TYPE_PREFIX.length)
      : row.event_type
    countByEventType[label] = (countByEventType[label] ?? 0) + row.n
  }
  return {
    context_id: contextId,
    first_seen: firstSeen,
    last_seen: lastSeen,
    node_count: nodeCount,
    has_transaction: (countByEventType['transaction'] ?? 0) > 0,
    count_by_event_type: countByEventType,
    has_genesis: hasGenesis,
  }
}
