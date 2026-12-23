// SPDX-License-Identifier: Apache-2.0

/**
 * Hands every logged record to graph-node, and keeps each one until graph-node
 * has taken it.
 *
 * The log stores 90-byte entries and not record bodies, so a body that is lost
 * here cannot be recovered from the log. Undelivered bodies therefore wait in a
 * small SQLite file beside the entries file and survive a restart; a delivered
 * body is deleted. Nothing serves this file, so it is a queue and not the
 * record body archive that §2.12.1 keeps apart from the log.
 *
 * Nothing here is awaited by a submission (§5.3.5), and no failure here reaches
 * one.
 */

import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AtribRecord } from '@atrib/mcp'

export interface GraphOutboxOptions {
  /** graph-node's ingest URL. */
  endpoint: string
  /** The queue file. When unset, undelivered records do not survive a restart. */
  path?: string
  /** How long one delivery may take. */
  timeoutMs?: number
  /** The wait after a first failure. It doubles with each further one. */
  retryDelayMs?: number
}

export interface GraphOutboxStats {
  /** Records graph-node has not taken yet, rejected ones included. */
  pending: number
  /** Pending records graph-node refused as invalid. Retried after a restart. */
  rejected: number
  /** Whether pending records survive a restart. */
  durable: boolean
}

export interface GraphOutbox {
  enqueue(record: AtribRecord, recordHashHex: string, logIndex: number): void
  stats(): GraphOutboxStats
  /** Stop delivering. Pending records stay queued. */
  close(): Promise<void>
}

const DEFAULT_TIMEOUT_MS = 10_000
const DEFAULT_RETRY_DELAY_MS = 500
const MAX_RETRY_DELAY_MS = 30_000

interface PendingRow {
  seq: number
  record_hash: string
  log_index: number
  body: string
}

export function createGraphOutbox(options: GraphOutboxOptions): GraphOutbox {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS
  const { db, durable } = openQueue(options.path)

  const sql = {
    enqueue: db.prepare(`
      INSERT INTO pending (record_hash, log_index, body) VALUES (?, ?, ?)
      ON CONFLICT (record_hash) DO UPDATE SET rejected = 0`),
    // Least tried first, so one record that keeps failing holds up no other.
    next: db.prepare(`
      SELECT seq, record_hash, log_index, body FROM pending
      WHERE rejected = 0 ORDER BY attempts, seq LIMIT 1`),
    delivered: db.prepare('DELETE FROM pending WHERE seq = ?'),
    failed: db.prepare('UPDATE pending SET attempts = attempts + 1 WHERE seq = ?'),
    rejected: db.prepare('UPDATE pending SET rejected = 1 WHERE seq = ?'),
    stats: db.prepare('SELECT count(*) AS pending, total(rejected) AS rejected FROM pending'),
  }

  const closing = new AbortController()
  let failures = 0
  let delivering: Promise<void> | null = null
  let wakeAgain = false

  async function deliverAll(): Promise<void> {
    while (!closing.signal.aborted) {
      const row = sql.next.get() as unknown as PendingRow | undefined
      if (!row) return
      const outcome = await deliver(row)
      if (closing.signal.aborted) return
      if (outcome === 'delivered') {
        sql.delivered.run(row.seq)
        if (failures > 0) report(`graph-node is taking records again after ${failures} failures`)
        failures = 0
        continue
      }
      const label = `record ${row.record_hash.slice(0, 12)} at log index ${row.log_index}`
      if (outcome.permanent) {
        sql.rejected.run(row.seq)
        report(`graph-node refused ${label}: ${outcome.reason}`)
        continue
      }
      sql.failed.run(row.seq)
      failures += 1
      // An outage can last for hours. Report it as it doubles, not each time.
      if (Number.isInteger(Math.log2(failures))) {
        report(`could not hand over ${label}: ${outcome.reason} (failure ${failures} in a row)`)
      }
      await sleep(Math.min(retryDelayMs * 2 ** (failures - 1), MAX_RETRY_DELAY_MS), closing.signal)
    }
  }

  async function deliver(
    row: PendingRow,
  ): Promise<'delivered' | { reason: string; permanent: boolean }> {
    try {
      const response = await fetch(options.endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          // graph-node applies revocation by log index (§1.9.3).
          'x-atrib-log-index': String(row.log_index),
        },
        body: row.body,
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
    enqueue(record, recordHashHex, logIndex) {
      try {
        sql.enqueue.run(recordHashHex, logIndex, JSON.stringify(record))
      } catch (err) {
        // eslint-disable-next-line no-console
        console.error(
          `atrib-log: record ${recordHashHex.slice(0, 12)} at log index ${logIndex} will be missing from the graph, it could not be queued`,
          err,
        )
        return
      }
      wake()
    },

    stats() {
      const row = sql.stats.get() as { pending: number; rejected: number }
      return { ...row, durable }
    },

    async close() {
      closing.abort()
      await delivering
      db.close()
    },
  }
}

/** Open the queue. A log that cannot open it still runs, with one in memory. */
function openQueue(path: string | undefined): { db: DatabaseSync; durable: boolean } {
  if (path !== undefined) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      return { db: openDatabase(path), durable: true }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `atrib-log: cannot open the graph queue at ${path}, records waiting for the graph will not survive a restart`,
        err,
      )
    }
  }
  return { db: openDatabase(':memory:'), durable: false }
}

function openDatabase(path: string): DatabaseSync {
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS pending (
        seq INTEGER PRIMARY KEY,
        record_hash TEXT NOT NULL UNIQUE,
        log_index INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        rejected INTEGER NOT NULL DEFAULT 0,
        body TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS pending_order ON pending (rejected, attempts, seq);
      UPDATE pending SET rejected = 0, attempts = 0;
    `)
    return db
  } catch (err) {
    db.close()
    throw err
  }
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
