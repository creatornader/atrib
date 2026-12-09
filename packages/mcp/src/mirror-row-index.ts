// SPDX-License-Identifier: Apache-2.0

/**
 * In-memory row index over local mirror files, for long-lived readers.
 *
 * Walking informed_by edges or picking a context's records needs every row's
 * record hash, context_id, timestamp and informed_by list. Reading, parsing
 * and hashing a large mirror on every call blocks a long-lived host for
 * seconds, and holding every parsed row costs about twice the mirror's size
 * in heap. This index keeps only those fields plus each row's byte position,
 * and reads the full record and its `_local` sidecar from the file when a
 * caller asks for them.
 *
 * Each file is indexed once. Appended bytes are scanned incrementally; a
 * truncation, replacement or rewrite of a file reindexes that file. The cache
 * lives in memory only and is rebuilt after a restart.
 */

import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { canonicalRecord } from './canon.js'
import { hexEncode, sha256 } from './hash.js'
import { withDerivedLocalContent } from './local-sidecar.js'
import type { OnRecordSidecar } from './middleware.js'
import type { AtribRecord } from './types.js'

/** Combined sidecar shape: every producer's `_local` payload. */
export interface MirrorRowSidecar extends OnRecordSidecar {
  content?: unknown
  producer?: string
}

/** One mirror row. `record` and `local` read the row from its file on access. */
export interface MirrorIndexedRow {
  /** sha256:<64-hex>, the form informed_by entries use. */
  readonly record_hash: string
  /** Name of the file the row was read from. */
  readonly source: string
  readonly context_id: string
  readonly timestamp: number
  readonly informed_by: readonly string[]
  readonly record: AtribRecord
  readonly local: MirrorRowSidecar | undefined
}

export interface MirrorRowIndex {
  /** Keyed by record_hash; a hash in several rows keeps the last one read. */
  byHash: Map<string, MirrorIndexedRow>
  /** Every row, newest first by timestamp; rows with equal timestamps keep file order. */
  newestFirst: MirrorIndexedRow[]
}

export interface MirrorRowFile {
  path: string
  /** Value reported as each row's `source`. */
  source: string
}

const TAIL_CHECK_BYTES = 4096
const utf8 = new TextDecoder()
const MAX_COMBINED_VIEWS = 2

interface FileIndex {
  path: string
  source: string
  dev: number
  ino: number
  /** Stat of the file when it was last scanned. */
  size: number
  mtimeMs: number
  ctimeMs: number
  /** Bytes up to and including the last newline scanned. */
  committed: number
  /** sha256 hex of up to TAIL_CHECK_BYTES bytes ending at `committed`. */
  tailDigest: string
  rows: IndexedRow[]
  /** Rows parsed from bytes after the last newline, rescanned on each change. */
  trailing: IndexedRow[]
  version: number
}

const files = new Map<string, FileIndex>()
const views = new Map<string, MirrorRowIndex>()
const internedContextIds = new Map<string, string>()

class IndexedRow implements MirrorIndexedRow {
  constructor(
    readonly record_hash: string,
    readonly source: string,
    readonly context_id: string,
    readonly timestamp: number,
    readonly informed_by: readonly string[],
    private readonly path: string,
    private readonly offset: number,
    private readonly length: number,
  ) {}

  get record(): AtribRecord {
    return this.read().record
  }

  get local(): MirrorRowSidecar | undefined {
    return this.read().local
  }

  private read(): { record: AtribRecord; local?: MirrorRowSidecar } {
    const parsed = parseRow(utf8.decode(readRange(this.path, this.offset, this.length)))
    if (
      !parsed ||
      parsed.record.context_id !== this.context_id ||
      parsed.record.timestamp !== this.timestamp
    ) {
      throw new Error(`atrib: mirror row in ${this.source} changed after it was indexed`)
    }
    return parsed
  }
}

function parseRow(text: string): { record: AtribRecord; local?: MirrorRowSidecar } | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const value = parsed as Record<string, unknown>
  // Envelope ({ record, proof, written_at, _local }) or a legacy bare record.
  const wrapped = value['record'] as AtribRecord | undefined
  const isEnvelope = Boolean(wrapped && wrapped.context_id !== undefined)
  const record = (isEnvelope ? wrapped : value) as AtribRecord
  if (!record.context_id || !record.signature || !record.timestamp) return null
  if (!isEnvelope) return { record }
  const sidecar = value['_local'] as MirrorRowSidecar | undefined
  return sidecar
    ? { record, local: withDerivedLocalContent(record.event_type, sidecar) }
    : { record }
}

function readRange(path: string, offset: number, length: number): Uint8Array {
  const buffer = new Uint8Array(length)
  const fd = openSync(path, 'r')
  try {
    let read = 0
    while (read < length) {
      const n = readSync(fd, buffer, read, length - read, offset + read)
      if (n === 0) break
      read += n
    }
    return read === length ? buffer : buffer.subarray(0, read)
  } finally {
    closeSync(fd)
  }
}

function tailDigest(path: string, end: number): string {
  const start = Math.max(0, end - TAIL_CHECK_BYTES)
  return hexEncode(sha256(readRange(path, start, end - start)))
}

const HEX_BYTES = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

/**
 * Hex of a digest as one flat string. hexEncode builds its result by
 * concatenation, which V8 keeps as a tree of about 64 string pieces; held
 * for every row of a large mirror, those trees cost about 2 KB a row.
 */
function flatHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => HEX_BYTES[byte]).join('')
}

function intern(contextId: string): string {
  const existing = internedContextIds.get(contextId)
  if (existing !== undefined) return existing
  internedContextIds.set(contextId, contextId)
  return contextId
}

/** Index the rows in `buffer`, which holds the file's bytes from `start`. */
function scanRows(
  file: FileIndex,
  buffer: Uint8Array,
  start: number,
): { rows: IndexedRow[]; trailing: IndexedRow[]; committed: number } {
  const rows: IndexedRow[] = []
  const trailing: IndexedRow[] = []
  let pos = 0
  const addRow = (from: number, to: number, into: IndexedRow[]) => {
    if (to <= from) return
    const parsed = parseRow(utf8.decode(buffer.subarray(from, to)))
    if (!parsed) return
    const { record } = parsed
    const informedBy = Array.isArray(record.informed_by)
      ? record.informed_by.filter((ref): ref is string => typeof ref === 'string')
      : []
    into.push(
      new IndexedRow(
        `sha256:${flatHex(sha256(canonicalRecord(record)))}`,
        file.source,
        intern(record.context_id),
        record.timestamp,
        informedBy,
        file.path,
        start + from,
        to - from,
      ),
    )
  }
  for (;;) {
    const newline = buffer.indexOf(10, pos)
    if (newline === -1) break
    addRow(pos, newline, rows)
    pos = newline + 1
  }
  addRow(pos, buffer.length, trailing)
  return { rows, trailing, committed: start + pos }
}

/** Bring one file's index up to date; undefined when it cannot be read. */
function indexFile(path: string, source: string): FileIndex | undefined {
  let stat
  try {
    stat = statSync(path)
  } catch {
    files.delete(path)
    return undefined
  }
  const cached = files.get(path)
  if (
    cached &&
    cached.source === source &&
    cached.dev === stat.dev &&
    cached.ino === stat.ino &&
    cached.size === stat.size &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.ctimeMs === stat.ctimeMs
  ) {
    return cached
  }
  try {
    const appended =
      cached &&
      cached.source === source &&
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      stat.size >= cached.size &&
      tailDigest(path, cached.committed) === cached.tailDigest
    const file: FileIndex = appended
      ? cached
      : {
          path,
          source,
          dev: stat.dev,
          ino: stat.ino,
          size: 0,
          mtimeMs: 0,
          ctimeMs: 0,
          committed: 0,
          tailDigest: '',
          rows: [],
          trailing: [],
          version: (cached?.version ?? 0) + 1,
        }
    const start = file.committed
    const scanned = scanRows(file, readRange(path, start, stat.size - start), start)
    for (const row of scanned.rows) file.rows.push(row)
    file.trailing = scanned.trailing
    file.committed = scanned.committed
    file.tailDigest = tailDigest(path, file.committed)
    file.size = stat.size
    file.mtimeMs = stat.mtimeMs
    file.ctimeMs = stat.ctimeMs
    file.version += 1
    files.set(path, file)
    return file
  } catch {
    files.delete(path)
    return undefined
  }
}

/**
 * Index the given mirror files, in order, and return every row by hash and
 * newest first. Unreadable files are skipped. Calls with unchanged files
 * return the same objects, so callers must not mutate them.
 */
export function loadMirrorRowIndex(mirrorFiles: readonly MirrorRowFile[]): MirrorRowIndex {
  const indexed: FileIndex[] = []
  for (const { path, source } of mirrorFiles) {
    const file = indexFile(path, source)
    if (file) indexed.push(file)
  }
  const key = indexed.map((file) => `${file.path}\0${file.version}`).join('\n')
  const cached = views.get(key)
  if (cached) return cached

  const byHash = new Map<string, MirrorIndexedRow>()
  const all: MirrorIndexedRow[] = []
  for (const file of indexed) {
    for (const row of file.rows) {
      byHash.set(row.record_hash, row)
      all.push(row)
    }
    for (const row of file.trailing) {
      byHash.set(row.record_hash, row)
      all.push(row)
    }
  }
  all.sort((a, b) => b.timestamp - a.timestamp)
  const view = { byHash, newestFirst: all }
  if (views.size >= MAX_COMBINED_VIEWS) views.clear()
  views.set(key, view)
  return view
}

/** Drop every cached index. For tests and for hosts that must free the memory. */
export function clearMirrorRowIndex(): void {
  files.clear()
  views.clear()
  internedContextIds.clear()
}
