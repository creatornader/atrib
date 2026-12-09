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
 * Each file is indexed once. Appended bytes are scanned incrementally; a file
 * that shrinks or is replaced is indexed again. Mirrors are append-only: a row
 * edited in place is not noticed by the scan; reading it throws, because its
 * hash no longer matches, and its file is indexed again on the next call. The cache lives in
 * memory only and is rebuilt after a restart.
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
/** File lists whose combined view is kept; recall and summarize usually share one. */
const MAX_FILE_LISTS = 4

interface FileIndex {
  key: string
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

/** Keyed by `${source}\0${path}`. */
const files = new Map<string, FileIndex>()
interface CachedView {
  fileKeys: string[]
  /** Version of each file when the view was built. */
  versions: string
  view: MirrorRowIndex
}

/** One entry per file list, keyed by the list's file keys. */
const views = new Map<string, CachedView>()
const NO_REFS: readonly string[] = Object.freeze([])
/** Never reused, so a view cached for an earlier copy of a file cannot match a later one. */
let nextVersion = 1

interface ParsedRow {
  record: AtribRecord
  local?: MirrorRowSidecar
}

class IndexedRow implements MirrorIndexedRow {
  readonly #file: FileIndex
  readonly #path: string
  readonly #offset: number
  readonly #length: number

  constructor(
    readonly record_hash: string,
    readonly source: string,
    readonly context_id: string,
    readonly timestamp: number,
    readonly informed_by: readonly string[],
    file: FileIndex,
    path: string,
    offset: number,
    length: number,
  ) {
    this.#file = file
    this.#path = path
    this.#offset = offset
    this.#length = length
  }

  get record(): AtribRecord {
    return this.#read().record
  }

  get local(): MirrorRowSidecar | undefined {
    return this.#read().local
  }

  #read(): ParsedRow {
    // An I/O error is thrown as is; only a row that no longer matches its
    // hash marks the file for reindexing.
    const bytes = readRange(this.#path, this.#offset, this.#length)
    let parsed: ParsedRow | null
    try {
      parsed = parseRow(utf8.decode(bytes))
    } catch {
      parsed = null
    }
    if (!parsed || hashOf(parsed.record) !== this.record_hash) {
      // The file was edited in place. Index it again on the next call.
      dropFile(this.#file)
      throw new Error(`atrib: mirror row in ${this.source} changed after it was indexed`)
    }
    return parsed
  }
}

/** Parse one mirror line the way the old per-call loaders did; null when skipped. */
function parseRow(text: string): ParsedRow | null {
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
  // Throws for a sidecar that is not an object; the caller skips that row.
  return sidecar
    ? { record, local: withDerivedLocalContent(record.event_type, sidecar) }
    : { record }
}

function hashOf(record: AtribRecord): string {
  return `sha256:${flatHex(sha256(canonicalRecord(record)))}`
}

/** Forget a file's index, unless it was already replaced by a newer one. */
function dropFile(file: FileIndex): void {
  if (files.get(file.key) !== file) return
  files.delete(file.key)
  for (const [listKey, cached] of views) {
    if (cached.fileKeys.includes(file.key)) views.delete(listKey)
  }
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
    // One bad row is skipped, as the old loaders did, without losing the file.
    try {
      const parsed = parseRow(utf8.decode(buffer.subarray(from, to)))
      if (!parsed) return
      const { record } = parsed
      into.push(
        new IndexedRow(
          hashOf(record),
          file.source,
          record.context_id,
          record.timestamp,
          Array.isArray(record.informed_by) && record.informed_by.length
            ? record.informed_by
            : NO_REFS,
          file,
          file.path,
          start + from,
          to - from,
        ),
      )
    } catch {
      // Malformed row; skip.
    }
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
  const key = `${source}\0${path}`
  let stat
  try {
    stat = statSync(path)
  } catch {
    files.delete(key)
    return undefined
  }
  const cached = files.get(key)
  if (
    cached &&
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
      cached.dev === stat.dev &&
      cached.ino === stat.ino &&
      stat.size >= cached.size &&
      tailDigest(path, cached.committed) === cached.tailDigest
    const file: FileIndex = appended
      ? cached
      : {
          key,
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
          version: 0,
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
    file.version = nextVersion++
    files.set(key, file)
    return file
  } catch {
    files.delete(key)
    return undefined
  }
}

/**
 * Index the given mirror files, in order, and return every row by hash and
 * newest first. Files that cannot be read are skipped. Calls with unchanged
 * files return the same objects, so callers must not mutate them.
 */
export function loadMirrorRowIndex(mirrorFiles: readonly MirrorRowFile[]): MirrorRowIndex {
  const listKey = JSON.stringify(mirrorFiles.map(({ path, source }) => [source, path]))
  const indexed: FileIndex[] = []
  for (const { path, source } of mirrorFiles) {
    const file = indexFile(path, source)
    if (file) indexed.push(file)
  }
  const versions = indexed.map((file) => `${file.version}`).join(',')
  const cached = views.get(listKey)
  views.delete(listKey)
  if (cached && cached.versions === versions) {
    views.set(listKey, cached)
    return cached.view
  }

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
  views.set(listKey, { fileKeys: indexed.map((file) => file.key), versions, view })
  while (views.size > MAX_FILE_LISTS) views.delete(views.keys().next().value as string)
  pruneFiles(indexed)
  return view
}

/** Forget files that no cached view uses, such as mirrors deleted or rotated away. */
function pruneFiles(current: readonly FileIndex[]): void {
  const inUse = new Set(current.map((file) => file.key))
  for (const cached of views.values()) for (const key of cached.fileKeys) inUse.add(key)
  for (const key of files.keys()) if (!inUse.has(key)) files.delete(key)
}

/** Drop every cached index. For tests and for hosts that must free the memory. */
export function clearMirrorRowIndex(): void {
  files.clear()
  views.clear()
}
