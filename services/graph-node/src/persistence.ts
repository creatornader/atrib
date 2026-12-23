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
 * Crash safety: every successful ingest appends a single LF-terminated
 * line via O_APPEND. A mid-write crash leaves at most a torn final line,
 * which the replay's per-line try/catch skips with a warning. The next
 * appender ends that line first, so it cannot swallow the record after it.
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
  append(record: AtribRecord, logIndex?: number): Promise<void>
  close(): Promise<void>
}

export async function createArchiveAppender(path: string): Promise<ArchiveAppender> {
  await mkdir(dirname(path), { recursive: true })
  const tornTail = await endsMidLine(path)
  // 'a' = O_APPEND on POSIX. Concurrent appends from a single process
  // are safe per the filesystem; we serialize via the file handle.
  const handle = await open(path, 'a')
  if (tornTail) await handle.write('\n')
  return {
    async append(record, logIndex) {
      const line =
        JSON.stringify({
          record,
          log_index: typeof logIndex === 'number' ? logIndex : null,
        }) + '\n'
      await handle.write(line)
    },
    async close() {
      await handle.close()
    },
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
 * valid record. Streams, so the file size doesn't bound graph-node's startup
 * memory.
 *
 * If the file doesn't exist (fresh cold start) returns zeros. Per-line
 * parse failures are logged and skipped, the line counter still advances
 * so the warnings are useful for spotting corruption.
 */
export async function replayArchive(
  path: string,
  ingest: (record: AtribRecord, logIndex?: number) => void,
  startOffset = 0,
): Promise<ReplayResult> {
  const result: ReplayResult = { total: 0, ingested: 0, skipped: 0, end_offset: startOffset }
  if ((await fileSize(path)) <= startOffset) return result

  const ingestLine = (bytes: Buffer): void => {
    const line = bytes.toString('utf-8').trim()
    if (!line) return
    result.total++
    try {
      const parsed = JSON.parse(line) as { record: AtribRecord; log_index: number | null }
      ingest(parsed.record, typeof parsed.log_index === 'number' ? parsed.log_index : undefined)
      result.ingested++
    } catch (err) {
      result.skipped++
      // eslint-disable-next-line no-console
      console.warn(
        `graph-node: replay skipped malformed line ${result.total}: ${(err as Error).message}`,
      )
    }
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

/** Records per transaction while catching up. */
const REPLAY_BATCH = 5_000

/**
 * Bring a store up to date with its archive, and remember how far it got.
 *
 * An offset past the end of the file means this is not the archive the store
 * was built from, so everything is replayed; records already stored are
 * recognised by hash.
 */
export async function catchUpFromArchive(store: RecordStore, path: string): Promise<ReplayResult> {
  const stored = store.getArchiveOffset()
  const startOffset = stored <= (await fileSize(path)) ? stored : 0

  let pending = 0
  store.beginBatch()
  const result = await replayArchive(
    path,
    (record, logIndex) => {
      store.addRecord(record, logIndex)
      pending += 1
      if (pending % REPLAY_BATCH === 0) {
        store.commitBatch()
        store.beginBatch()
      }
    },
    startOffset,
  )
  store.setArchiveOffset(result.end_offset)
  store.commitBatch()
  return result
}
