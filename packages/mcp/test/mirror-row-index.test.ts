// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalRecord } from '../src/canon.js'
import { hexEncode, sha256 } from '../src/hash.js'
import { clearMirrorRowIndex, loadMirrorRowIndex } from '../src/mirror-row-index.js'
import type { AtribRecord } from '../src/types.js'

const OBSERVATION = 'https://atrib.dev/v1/types/observation'
const TOOL_CALL = 'https://atrib.dev/v1/types/tool_call'

function record(n: number, overrides: Partial<AtribRecord> = {}): AtribRecord {
  return {
    spec_version: 'atrib/1.0',
    event_type: OBSERVATION,
    timestamp: 1_700_000_000_000 + n,
    context_id: 'a'.repeat(31) + (n % 10).toString(),
    creator_key: 'K'.repeat(43),
    chain_root: 'sha256:' + 'b'.repeat(64),
    content_id: 'mcp://atrib-emit/observation',
    signature: 'S'.repeat(85) + (n % 10).toString(),
    ...overrides,
  } as AtribRecord
}

function hashOf(rec: AtribRecord): string {
  return `sha256:${hexEncode(sha256(canonicalRecord(rec)))}`
}

function envelope(rec: AtribRecord, local?: Record<string, unknown>): string {
  return JSON.stringify({
    record: rec,
    written_at: '2026-12-09T00:00:00Z',
    ...(local ? { _local: local } : {}),
  })
}

describe('mirror row index', () => {
  let dir: string
  let fileA: string
  let fileB: string

  beforeEach(() => {
    clearMirrorRowIndex()
    dir = mkdtempSync(join(tmpdir(), 'atrib-row-index-'))
    fileA = join(dir, 'a.jsonl')
    fileB = join(dir, 'b.jsonl')
  })

  afterEach(() => {
    clearMirrorRowIndex()
    rmSync(dir, { recursive: true, force: true })
  })

  const load = () =>
    loadMirrorRowIndex([
      { path: fileA, source: 'a.jsonl' },
      { path: fileB, source: 'b.jsonl' },
    ])

  it('indexes envelope and bare rows, skips malformed lines, and reads rows on access', () => {
    const r1 = record(1, { informed_by: ['sha256:' + 'c'.repeat(64)] })
    const r2 = record(2)
    const r3 = record(3, { event_type: TOOL_CALL })
    writeFileSync(
      fileA,
      [
        envelope(r1, { producer: 'atrib-emit', content: { what: 'first' } }),
        'not json',
        JSON.stringify({ record: { no: 'context' } }),
        JSON.stringify(r2),
        envelope(r3, { toolName: 'search', args: { q: 'x' } }),
        '',
      ].join('\n'),
    )
    const { byHash, newestFirst } = load()
    expect(newestFirst.map((row) => row.record_hash)).toEqual([hashOf(r3), hashOf(r2), hashOf(r1)])
    const first = byHash.get(hashOf(r1))!
    expect(first.source).toBe('a.jsonl')
    expect(first.context_id).toBe(r1.context_id)
    expect(first.timestamp).toBe(r1.timestamp)
    expect(first.informed_by).toEqual(r1.informed_by)
    expect(first.record).toEqual(r1)
    expect(first.local).toEqual({ producer: 'atrib-emit', content: { what: 'first' } })
    expect(byHash.get(hashOf(r2))!.local).toBeUndefined()
    expect(byHash.get(hashOf(r2))!.informed_by).toEqual([])
    // A tool_call sidecar gets derived `content`, as the old loaders gave it.
    expect(byHash.get(hashOf(r3))!.local).toMatchObject({
      toolName: 'search',
      content: { tool_name: 'search', args: { q: 'x' } },
    })
  })

  it('returns the same view while files are unchanged', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n')
    expect(load()).toBe(load())
  })

  it('scans only appended rows and keeps the rows it already indexed', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n' + envelope(record(2)) + '\n')
    const before = load()
    const kept = before.byHash.get(hashOf(record(1)))
    appendFileSync(fileA, envelope(record(3)) + '\n')
    const after = load()
    expect(after).not.toBe(before)
    expect(after.newestFirst).toHaveLength(3)
    expect(after.byHash.get(hashOf(record(1)))).toBe(kept)
    expect(after.byHash.get(hashOf(record(3)))!.record).toEqual(record(3))
  })

  it('includes a final row without a newline and indexes it once it is completed', () => {
    const line = envelope(record(2))
    writeFileSync(fileA, envelope(record(1)) + '\n' + line.slice(0, 20))
    expect(load().newestFirst).toHaveLength(1)
    appendFileSync(fileA, line.slice(20))
    expect(load().newestFirst.map((row) => row.record_hash)).toEqual([
      hashOf(record(2)),
      hashOf(record(1)),
    ])
    appendFileSync(fileA, '\n' + envelope(record(3)) + '\n')
    expect(load().newestFirst).toHaveLength(3)
  })

  it('reindexes a file that was truncated or rewritten', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n' + envelope(record(2)) + '\n')
    expect(load().newestFirst).toHaveLength(2)
    writeFileSync(fileA, envelope(record(5)) + '\n')
    expect(load().newestFirst.map((row) => row.record_hash)).toEqual([hashOf(record(5))])
    // Rewritten to a longer file whose earlier bytes differ.
    writeFileSync(
      fileA,
      envelope(record(7)) + '\n' + envelope(record(8)) + '\n' + envelope(record(9)) + '\n',
    )
    expect(load().newestFirst.map((row) => row.record_hash)).toEqual([
      hashOf(record(9)),
      hashOf(record(8)),
      hashOf(record(7)),
    ])
  })

  it('keeps every copy in newestFirst and the last copy read in byHash', () => {
    const shared = record(4)
    writeFileSync(fileA, envelope(shared, { producer: 'first' }) + '\n')
    writeFileSync(
      fileB,
      envelope(record(4)) + '\n' + envelope(shared, { producer: 'second' }) + '\n',
    )
    const { byHash, newestFirst } = load()
    expect(newestFirst.map((row) => row.source)).toEqual(['a.jsonl', 'b.jsonl', 'b.jsonl'])
    expect(byHash.get(hashOf(shared))!.local).toEqual({ producer: 'second' })
  })

  it('skips a file that is missing and picks it up once it exists', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n')
    expect(load().newestFirst).toHaveLength(1)
    writeFileSync(fileB, envelope(record(2)) + '\n')
    expect(load().newestFirst).toHaveLength(2)
    rmSync(fileB)
    expect(load().newestFirst).toHaveLength(1)
  })

  it('refuses to return a row that changed in place after it was indexed', () => {
    const rec = record(1)
    writeFileSync(fileA, envelope(rec) + '\n')
    const row = load().byHash.get(hashOf(rec))!
    writeFileSync(fileA, envelope(record(2)) + '\n')
    expect(() => row.record).toThrow(/changed after it was indexed/)
  })
  it('does not return an old view after a file is deleted and written again', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n' + envelope(record(2)) + '\n')
    const first = load()
    rmSync(fileA)
    expect(load().newestFirst).toHaveLength(0)
    writeFileSync(
      fileA,
      envelope(record(5)) + '\n' + envelope(record(6)) + '\n' + envelope(record(7)) + '\n',
    )
    const again = load()
    expect(again).not.toBe(first)
    expect(again.newestFirst.map((row) => row.record_hash)).toEqual([
      hashOf(record(7)),
      hashOf(record(6)),
      hashOf(record(5)),
    ])
  })

  it('skips a row whose sidecar is not an object and keeps the rest of the file', () => {
    writeFileSync(
      fileA,
      [
        envelope(record(1)),
        JSON.stringify({ record: record(2), _local: 7 }),
        envelope(record(3)),
        '',
      ].join('\n'),
    )
    expect(load().newestFirst.map((row) => row.record_hash)).toEqual([
      hashOf(record(3)),
      hashOf(record(1)),
    ])
  })

  it('refuses a row edited in place outside the checked tail, and indexes the file again', () => {
    const filler = 'f'.repeat(5000)
    const original = record(1, { content_id: 'mcp://atrib-emit/observation#a' })
    const edited = record(1, { content_id: 'mcp://atrib-emit/observation#b' })
    const tail = envelope(record(2), { producer: filler }) + '\n'
    writeFileSync(fileA, envelope(original) + '\n' + tail)
    const row = load().byHash.get(hashOf(original))!
    // Same length, edited near the start, then grown: looks like an append.
    writeFileSync(fileA, envelope(edited) + '\n' + tail + envelope(record(3)) + '\n')
    expect(() => row.record).toThrow(/changed after it was indexed/)
    const hashes = load().newestFirst.map((r) => r.record_hash)
    expect(hashes).toContain(hashOf(edited))
    expect(hashes).not.toContain(hashOf(original))
  })

  it('keeps one cached view per file list, so two callers do not evict each other', () => {
    writeFileSync(fileA, envelope(record(1)) + '\n')
    writeFileSync(fileB, envelope(record(2)) + '\n')
    const listA = [{ path: fileA, source: 'a.jsonl' }]
    const listB = [{ path: fileB, source: 'b.jsonl' }]
    loadMirrorRowIndex(listA)
    const viewB = loadMirrorRowIndex(listB)
    for (const n of [3, 4, 5]) {
      appendFileSync(fileA, envelope(record(n)) + '\n')
      loadMirrorRowIndex(listA)
    }
    expect(loadMirrorRowIndex(listB)).toBe(viewB)
    expect(loadMirrorRowIndex(listA).newestFirst).toHaveLength(4)
  })

  it('keeps informed_by as written, including entries that are not strings', () => {
    const rec = record(1, { informed_by: ['sha256:' + 'd'.repeat(64), 42 as unknown as string] })
    writeFileSync(fileA, envelope(rec) + '\n')
    expect(load().byHash.get(hashOf(rec))!.informed_by).toEqual(rec.informed_by)
  })
})
