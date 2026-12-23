// SPDX-License-Identifier: Apache-2.0

/**
 * Durable record archive for graph-node.
 *
 * The record store (store.ts) is a database derived from this append-only
 * file, so a lost, damaged or outdated database can be rebuilt. The full
 * signed-record content lives ONLY on this service's volume and in
 * producer-local mirror files, log-node persists only the 90-byte log
 * entries per spec §2.3.1, so log-node can't be the recovery source.
 *
 * Format: one JSON object per line, shape `{record, log_index}`. The
 * log_index is preserved alongside the record so revocation logic per
 * §1.9.3 still applies after a rebuild (the revocation registry uses
 * log_index for cutoff comparisons).
 *
 * Crash safety: a record is appended here before it enters the database, and
 * the database records how far into this file it has got. A crash between the
 * two leaves a record that the next startup replays. A mid-write crash leaves
 * at most a torn final line, which the replay skips with a warning and the
 * next append ends first, so it cannot swallow the record after it.
 *
 * Startup replays only what follows the store's archive offset, so its time
 * does not grow with the archive. A rebuild replays everything.
 *
 * Compaction: not implemented. The file grows with record count, about 0.6KB
 * per record in July 2026.
 */

import { open, mkdir, stat } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { dirname } from 'node:path'

import type { AtribRecord } from '@atrib/mcp'
import type { RecordStore } from './store.js'

const LF = 0x0a

export interface ArchiveAppender {
  /**
   * Append one record and return the size of the archive after it. One call at a
   * time: a concurrent append would make that size cover a record the caller has
   * not stored.
   */
  append(record: AtribRecord, logIndex?: number): Promise<number>
  close(): Promise<void>
}

export async function createArchiveAppender(path: string): Promise<ArchiveAppender> {
  await mkdir(dirname(path), { recursive: true })
  let midLine = await endsMidLine(path)
  const handle = await open(path, 'a')
  return {
    async append(record, logIndex) {
      const line =
        JSON.stringify({
          record,
          log_index: typeof logIndex === 'number' ? logIndex : null,
        }) + '\n'
      const separator = midLine ? '\n' : ''
      midLine = true
      await handle.appendFile(separator + line)
      midLine = false
      return (await handle.stat()).size
    },
    async close() {
      await handle.close()
    },
  }
}

/** Store one verified record. Rejects when it could not be made durable. */
export type IngestRecord = (record: AtribRecord, logIndex: number | undefined) => Promise<void>

/**
 * Ingest into the archive first and then the store, one record at a time, so
 * that the store never holds a record the archive lacks and the stored offset
 * never passes a record the store lacks.
 */
export function createArchivedIngest(
  store: RecordStore,
  appender: ArchiveAppender,
  archivePath: string,
): IngestRecord {
  let previous: Promise<void> = Promise.resolve()
  let storeIsBehind = false
  return (record, logIndex) => {
    const result = previous.then(async () => {
      if (storeIsBehind) {
        // The next offset would otherwise pass a record that was archived and
        // then failed to store.
        await catchUpFromArchive(store, archivePath)
        storeIsBehind = false
      }
      if (!store.needsRecord(record, logIndex)) return
      // Set before the append, which can fail after the record is on disk.
      storeIsBehind = true
      const offset = await appender.append(record, logIndex)
      store.transaction(() => {
        store.addRecord(record, logIndex, true)
        store.setArchiveOffset(offset)
      })
      storeIsBehind = false
    })
    previous = result.catch(() => {})
    return result
  }
}

async function endsMidLine(path: string): Promise<boolean> {
  const size = await fileSize(path)
  if (size === 0) return false
  const handle = await open(path, 'r')
  try {
    const { buffer } = await handle.read(Buffer.alloc(1), 0, 1, size - 1)
    return buffer[0] !== LF
  } finally {
    await handle.close()
  }
}

/** Size in bytes, or 0 when the file does not exist. */
async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw err
  }
}

export interface ReplayResult {
  total: number
  ingested: number
  skipped: number
  /**
   * Offset just past the last complete line. A torn final line stays after it,
   * so the next replay reads that line again.
   */
  end_offset: number
}

/**
 * Read the archive from `startOffset` line by line and call `ingest` for each
 * record, with the offset up to which every complete line has then been read.
 * Streams, so the file size doesn't bound graph-node's startup memory.
 *
 * If the file doesn't exist (fresh cold start) returns zeros. Lines that do not
 * hold a record are logged and skipped, the line counter still advances so the
 * warnings are useful for spotting corruption. An error from `ingest` is not a
 * bad line and ends the replay.
 */
export async function replayArchive(
  path: string,
  ingest: (record: AtribRecord, logIndex: number | undefined, endOffset: number) => void,
  startOffset = 0,
): Promise<ReplayResult> {
  const result: ReplayResult = { total: 0, ingested: 0, skipped: 0, end_offset: startOffset }
  if ((await fileSize(path)) <= startOffset) return result

  const ingestLine = (bytes: Buffer): void => {
    const line = bytes.toString('utf-8').trim()
    if (!line) return
    result.total++
    let entry: ArchiveEntry
    try {
      entry = parseEntry(line)
    } catch (err) {
      result.skipped++
      // eslint-disable-next-line no-console
      console.warn(
        `graph-node: replay skipped malformed line ${result.total}: ${(err as Error).message}`,
      )
      return
    }
    ingest(entry.record, entry.logIndex, result.end_offset)
    result.ingested++
  }

  // Split on LF bytes rather than with readline, which gives no byte offsets
  // and also breaks lines at U+2028 and U+2029. JSON leaves those two
  // unescaped, so a record containing one would be lost.
  let partial: Buffer[] = []
  for await (const chunk of createReadStream(path, { start: startOffset })) {
    const bytes = chunk as Buffer
    let lineStart = 0
    for (let lf = bytes.indexOf(LF); lf !== -1; lf = bytes.indexOf(LF, lineStart)) {
      const line = Buffer.concat([...partial, bytes.subarray(lineStart, lf)])
      result.end_offset += line.length + 1
      ingestLine(line)
      partial = []
      lineStart = lf + 1
    }
    if (lineStart < bytes.length) partial.push(bytes.subarray(lineStart))
  }
  if (partial.length > 0) ingestLine(Buffer.concat(partial))
  return result
}

interface ArchiveEntry {
  record: AtribRecord
  logIndex: number | undefined
}

function isLogIndex(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function parseEntry(line: string): ArchiveEntry {
  const { record, log_index } = JSON.parse(line) as { record?: AtribRecord; log_index?: unknown }
  if (
    typeof record?.context_id !== 'string' ||
    typeof record.creator_key !== 'string' ||
    typeof record.event_type !== 'string' ||
    typeof record.chain_root !== 'string' ||
    !Number.isSafeInteger(record.timestamp)
  ) {
    throw new Error('not a signed record')
  }
  // Older versions archived any all-digit x-atrib-log-index header, including
  // numbers too large to be an index.
  return { record, logIndex: isLogIndex(log_index) ? log_index : undefined }
}

/** Records per transaction while catching up. */
const REPLAY_BATCH = 2_000

/**
 * Bring a store up to date with its archive. Each batch is stored together with
 * the offset it reaches, so an interrupted catch-up resumes where it stopped.
 *
 * An offset past the end of the file means this is not the archive the store
 * was built from, so everything is replayed; records already stored are
 * recognised by hash.
 */
export async function catchUpFromArchive(
  store: RecordStore,
  path: string,
  batchSize = REPLAY_BATCH,
): Promise<ReplayResult> {
  const stored = store.getArchiveOffset()
  const startOffset = stored <= (await fileSize(path)) ? stored : 0

  let batch: ArchiveEntry[] = []
  const flush = (offset: number): void => {
    store.transaction(() => {
      for (const { record, logIndex } of batch) store.addRecord(record, logIndex)
      store.setArchiveOffset(offset)
    })
    batch = []
  }
  const result = await replayArchive(
    path,
    (record, logIndex, endOffset) => {
      batch.push({ record, logIndex })
      if (batch.length === batchSize) flush(endOffset)
    },
    startOffset,
  )
  if (batch.length > 0 || result.end_offset !== stored) flush(result.end_offset)
  return result
}
