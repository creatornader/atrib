// SPDX-License-Identifier: Apache-2.0

/**
 * Hands every logged record to graph-node, and keeps each one until graph-node
 * has taken it.
 *
 * The log stores 90-byte entries and not record bodies, so a body that is lost
 * here cannot be recovered from the log. Undelivered bodies therefore wait in a
 * SQLite file beside the entries file and survive a restart; a delivered body is
 * removed. Nothing serves this file, so it is a queue and not the record body
 * archive that §2.12.1 keeps apart from the log. Its size is capped, so it can
 * never take the space that the log's own entries need.
 *
 * Nothing here is awaited by a submission (§5.3.5), and no failure here reaches
 * one.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export interface GraphOutboxOptions {
  /** graph-node's ingest URL. */
  endpoint: string
  /** The queue file. When unset, undelivered records do not survive a restart. */
  path?: string
  /** How long one delivery may take. */
  timeoutMs?: number
  /** The wait after a first failure. It doubles with each further one. */
  retryDelayMs?: number
  /** Size the queue file may reach. Later records get a few tries in memory. */
  maxBytes?: number
}

export interface GraphOutboxStats {
  /** Records graph-node has not taken yet, rejected ones included. */
  pending: number
  /** Pending records graph-node refused as invalid. Retried after a restart. */
  rejected: number
  /** When the longest waiting record was queued, or null when none waits. */
  oldest_queued_at_ms: number | null
  /**
   * Whether every record is being queued on disk. False when the file could not
   * be opened, or has failed or filled up since the start.
   */
  durable: boolean
}

export interface GraphOutbox {
  /** `body` is the record as it was submitted, which graph-node will accept too. */
  enqueue(body: string, recordHashHex: string, logIndex: number): void
  stats(): GraphOutboxStats
  /** Stop delivering. Pending records stay queued. */
  close(): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 30_000
/** Room for about 70,000 records of the usual 1KB. */
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024
/** Tries for a record that could not be queued. */
const UNQUEUED_ATTEMPTS = 3

interface QueuedRecord {
  record_hash: string
  log_index: number
  body: string
}

type Outcome = 'delivered' | { reason: string; permanent: boolean }

export function createGraphOutbox(options: GraphOutboxOptions): GraphOutbox {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const { db, opened } = openQueue(options.path, options.maxBytes ?? DEFAULT_MAX_BYTES)

  const sql = {
    enqueue: db.prepare(`
      INSERT INTO pending (record_hash, log_index, queued_at, body) VALUES (?, ?, ?, ?)
      ON CONFLICT (record_hash) DO UPDATE SET rejected = 0`),
    // Least tried first, and of those the newest, so records that keep failing
    // hold up no new one, not even after a restart.
    next: db.prepare(`
      SELECT seq, record_hash, log_index, body FROM pending
      WHERE rejected = 0 ORDER BY attempts, seq DESC LIMIT 1`),
    delivered: db.prepare('DELETE FROM pending WHERE seq = ?'),
    failed: db.prepare('UPDATE pending SET attempts = attempts + 1 WHERE seq = ?'),
    rejected: db.prepare('UPDATE pending SET rejected = 1 WHERE seq = ?'),
    stats: db.prepare(`
      SELECT count(*) AS pending, total(rejected) AS rejected, min(queued_at) AS oldest_queued_at_ms
      FROM pending`),
  }

  const closing = new AbortController()
  let failures = 0
  let delivering: Promise<void> | null = null
  let wakeAgain = false
  let queueFailed = false
  let interruptWait = new AbortController()

  async function deliverAll(): Promise<void> {
    while (!closing.signal.aborted) {
      interruptWait = new AbortController()
      const row = sql.next.get() as unknown as (QueuedRecord & { seq: number }) | undefined
      if (!row) return
      const outcome = await deliver(row)
      if (closing.signal.aborted) return
      if (outcome === 'delivered') {
        sql.delivered.run(row.seq)
        if (failures > 0) report(`graph-node is taking records again after ${failures} failures`)
        failures = 0
        continue
      }
      if (outcome.permanent) {
        sql.rejected.run(row.seq)
        report(`graph-node refused ${label(row)}: ${outcome.reason}`)
        continue
      }
      sql.failed.run(row.seq)
      failures += 1
      // An outage can last for hours. Report it as it doubles, not each time.
      if (Number.isInteger(Math.log2(failures))) {
        report(
          `could not hand over ${label(row)}: ${outcome.reason} (failure ${failures} in a row)`,
        )
      }
      // A new record ends the wait, since only this one may be failing.
      await sleep(
        Math.min(retryDelayMs * 2 ** (failures - 1), MAX_RETRY_DELAY_MS),
        AbortSignal.any([closing.signal, interruptWait.signal]),
      )
    }
  }

  /** The queue would not take this record, so give it the tries it can still get. */
  async function deliverUnqueued(record: QueuedRecord): Promise<void> {
    let outcome: Outcome = { reason: 'closing', permanent: false }
    for (let attempt = 1; attempt <= UNQUEUED_ATTEMPTS; attempt++) {
      if (closing.signal.aborted) break
      outcome = await deliver(record)
      if (outcome === 'delivered') return
      if (outcome.permanent) break
      await sleep(retryDelayMs * attempt, closing.signal)
    }
    report(
      `${label(record)} is missing from the graph until it is submitted again: ${(outcome as { reason: string }).reason}`,
    )
  }

  async function deliver(row: QueuedRecord): Promise<Outcome> {
    try {
      const response = await fetch(options.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // graph-node applies revocation by log index (§1.9.3).
          'x-atrib-log-index': String(row.log_index),
        },
        body: row.body,
        // A redirect is not graph-node taking the record.
        redirect: 'manual',
        signal: AbortSignal.any([closing.signal, AbortSignal.timeout(timeoutMs)]),
      })
      await response.arrayBuffer()
      if (response.ok) return 'delivered'
      return {
        reason: `status ${response.status}`,
        // Only what graph-node says about the record itself. Any other status,
        // 404 and 429 included, is about the service and can change.
        permanent: response.status === 400 || response.status === 413,
      }
    } catch (err) {
      return { reason: err instanceof Error ? err.message : String(err), permanent: false }
    }
  }

  function wake(): void {
    if (closing.signal.aborted) return
    if (delivering) {
      // It may already have seen an empty queue.
      wakeAgain = true
      return
    }
    delivering = deliverAll()
      .catch(async (err: unknown) => {
        queueFailed = true
        // eslint-disable-next-line no-console
        console.error('atrib-log: the graph queue failed, trying again shortly', err)
        await sleep(MAX_RETRY_DELAY_MS, closing.signal)
        wakeAgain = true
      })
      .finally(() => {
        delivering = null
        if (!wakeAgain) return
        wakeAgain = false
        wake()
      })
  }

  wake()

  return {
    enqueue(body, recordHashHex, logIndex) {
      try {
        sql.enqueue.run(recordHashHex, logIndex, Date.now(), body)
      } catch (err) {
        queueFailed = true
        // eslint-disable-next-line no-console
        console.error('atrib-log: the graph queue did not take a record', err)
        void deliverUnqueued({ record_hash: recordHashHex, log_index: logIndex, body })
        return
      }
      interruptWait.abort()
      wake()
    },

    stats() {
      const row = sql.stats.get() as Omit<GraphOutboxStats, 'durable'>
      return { ...row, durable: opened && !queueFailed }
    },

    async close() {
      closing.abort()
      await delivering
      db.close()
    },
  }
}

/** Open the queue. A log that cannot open it still runs, with one in memory. */
function openQueue(
  path: string | undefined,
  maxBytes: number,
): { db: DatabaseSync; opened: boolean } {
  if (path !== undefined) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      return { db: openDatabase(path, maxBytes), opened: true }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `atrib-log: cannot open the graph queue at ${path}, records waiting for the graph will not survive a restart`,
        err,
      )
    }
  }
  return { db: openDatabase(':memory:', maxBytes), opened: false }
}

function openDatabase(path: string, maxBytes: number): DatabaseSync {
  const db = new DatabaseSync(path)
  const pragma = (name: string) => Object.values(db.prepare(`PRAGMA ${name}`).get() ?? {})[0]
  try {
    if (pragma('quick_check(1)') !== 'ok') throw new Error('the file is damaged')
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS pending (
        seq INTEGER PRIMARY KEY,
        record_hash TEXT NOT NULL UNIQUE,
        log_index INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0,
        queued_at INTEGER NOT NULL,
        body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending_order ON pending (rejected, attempts, seq);
      UPDATE pending SET rejected = 0, attempts = 0;
    `)
    // Fails here, where it can be handled, if another version made the file.
    db.prepare('SELECT seq, record_hash, log_index, queued_at, body FROM pending')
    db.exec(`PRAGMA max_page_count = ${Math.floor(maxBytes / Number(pragma('page_size')))}`)
    return db
  } catch (err) {
    db.close()
    throw err
  }
}

function label(record: QueuedRecord): string {
  return `record ${record.record_hash.slice(0, 12)} at log index ${record.log_index}`
}

function report(message: string): void {
  // eslint-disable-next-line no-console
  console.warn(`atrib-log: ${message}`)
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done)
  })
}
