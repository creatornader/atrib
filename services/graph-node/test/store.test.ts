// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import {
  base64urlEncode,
  canonicalRecord,
  hexEncode,
  sha256,
  signRecord,
  getPublicKey,
  genesisChainRoot,
} from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import { createRecordStore } from '../src/store.js'

const TEST_KEY = new Uint8Array(32).fill(7)
const CTX = 'a'.repeat(32)

async function makeRecord(
  overrides: { content_id?: string; timestamp?: number } = {},
): Promise<AtribRecord> {
  const pk = await getPublicKey(TEST_KEY)
  const unsigned = {
    spec_version: 'atrib/1.0' as const,
    content_id: overrides.content_id ?? `sha256:${'c'.repeat(64)}`,
    creator_key: base64urlEncode(pk),
    chain_root: genesisChainRoot(CTX),
    event_type: 'https://atrib.dev/v1/types/tool_call' as const,
    context_id: CTX,
    timestamp: overrides.timestamp ?? 1_700_000_000_000,
    signature: '',
  }
  return signRecord(unsigned as AtribRecord, TEST_KEY)
}

describe('RecordStore dedup', () => {
  it('addRecord is idempotent on the same record_hash', async () => {
    const store = createRecordStore()
    const record = await makeRecord()

    store.addRecord(record)
    store.addRecord(record)
    store.addRecord(record)

    expect(store.getRecordsByContextId(record.context_id).length).toBe(1)
  })

  it('addRecord returns true on first add and false on duplicates', async () => {
    const store = createRecordStore()
    const record = await makeRecord()

    expect(store.addRecord(record)).toBe(true)
    expect(store.addRecord(record)).toBe(false)
    expect(store.addRecord(record)).toBe(false)
  })

  it('addRecord boolean-was-new lets the caller skip side effects on dup', async () => {
    const store = createRecordStore()
    const r1 = await makeRecord({
      content_id: `sha256:${'a'.repeat(64)}`,
      timestamp: 1_700_000_000_001,
    })
    const r2 = await makeRecord({
      content_id: `sha256:${'b'.repeat(64)}`,
      timestamp: 1_700_000_000_002,
    })
    let appendCalls = 0
    const onIngest = (rec: typeof r1) => {
      const wasNew = store.addRecord(rec)
      if (wasNew) appendCalls += 1
    }

    onIngest(r1)
    onIngest(r2)
    onIngest(r1) // duplicate: should NOT append
    onIngest(r2) // duplicate: should NOT append
    onIngest(r1) // duplicate: should NOT append

    expect(appendCalls).toBe(2)
  })

  it('addRecord keeps distinct records with the same context_id', async () => {
    const store = createRecordStore()
    // Distinguish by content_id (changes record_hash). Same context_id.
    const r1 = await makeRecord({
      content_id: `sha256:${'a'.repeat(64)}`,
      timestamp: 1_700_000_000_001,
    })
    const r2 = await makeRecord({
      content_id: `sha256:${'b'.repeat(64)}`,
      timestamp: 1_700_000_000_002,
    })
    const r3 = await makeRecord({
      content_id: `sha256:${'c'.repeat(64)}`,
      timestamp: 1_700_000_000_003,
    })

    store.addRecord(r1)
    store.addRecord(r2)
    store.addRecord(r3)
    store.addRecord(r1) // replay
    store.addRecord(r2) // replay

    expect(store.getRecordsByContextId(CTX).length).toBe(3)
  })

  it('hasContext is monotonic across replays', async () => {
    const store = createRecordStore()
    const record = await makeRecord()

    expect(store.hasContext(record.context_id)).toBe(false)
    store.addRecord(record)
    expect(store.hasContext(record.context_id)).toBe(true)
    store.addRecord(record)
    expect(store.hasContext(record.context_id)).toBe(true)
  })
})

/** An unsigned record: the store does not check signatures, its callers do. */
function fakeRecord(n: number, fields: Partial<Record<string, unknown>> = {}): AtribRecord {
  const contextId = (fields['context_id'] as string | undefined) ?? CTX
  return {
    spec_version: 'atrib/1.0',
    content_id: `sha256:${n.toString(16).padStart(64, '0')}`,
    creator_key: 'alice',
    chain_root: genesisChainRoot(contextId),
    event_type: 'https://atrib.dev/v1/types/tool_call',
    context_id: contextId,
    timestamp: 1_000 + n,
    signature: 'A'.repeat(86),
    ...fields,
  } as unknown as AtribRecord
}

const digestOf = (record: AtribRecord): Uint8Array => sha256(canonicalRecord(record))
const hashOf = (record: AtribRecord): string => hexEncode(digestOf(record))

describe('RecordStore queries', () => {
  it('learns a log_index late, once, and reports the change', () => {
    const store = createRecordStore()
    const record = fakeRecord(1)
    store.addRecord(record)
    const before = store.getRevision()

    expect(store.getLogIndex(hashOf(record))).toBeNull()
    expect(store.addRecord(record, 7)).toBe(true)
    expect(store.getLogIndex(hashOf(record))).toBe(7)
    expect(store.getRevision()).toBeGreaterThan(before)

    expect(store.addRecord(record, 8)).toBe(false)
    expect(store.getLogIndex(hashOf(record))).toBe(7)
    expect(store.getRecordCount()).toBe(1)
  })

  it('says whether a record would add anything', () => {
    const store = createRecordStore()
    const record = fakeRecord(1)
    expect(store.needsRecord(record)).toBe(true)
    store.addRecord(record)
    expect(store.needsRecord(record)).toBe(false)
    expect(store.needsRecord(record, 7)).toBe(true)
    store.addRecord(record, 7)
    expect(store.needsRecord(record, 7)).toBe(false)
  })

  it('keeps nothing from a transaction that throws, counts included', () => {
    const store = createRecordStore()
    store.addRecord(fakeRecord(1))
    expect(() =>
      store.transaction(() => {
        store.addRecord(fakeRecord(2, { context_id: 'b'.repeat(32) }))
        store.setArchiveOffset(50)
        throw new Error('disk full')
      }),
    ).toThrow('disk full')
    expect([store.getRecordCount(), store.getContextCount(), store.getArchiveOffset()]).toEqual([
      1, 1, 0,
    ])
    store.transaction(() => store.addRecord(fakeRecord(3)))
    expect(store.getRecordCount()).toBe(2)
  })

  it('does not resolve a hash that is not 64 lowercase hex characters', () => {
    const store = createRecordStore()
    const record = fakeRecord(1)
    store.addRecord(record, 1)
    const hash = hashOf(record)
    for (const bad of [hash.toUpperCase(), `${hash}zz`, hash.slice(0, 62), '']) {
      expect(store.getRecordByHash(bad)).toBeNull()
      expect(store.getLogIndex(bad)).toBeNull()
    }
  })

  it('returns a record exactly as it was signed', async () => {
    const store = createRecordStore()
    const record = {
      ...(await makeRecord()),
      note: 'line\u2028sep, quote ", nul \0',
    } as AtribRecord
    store.addRecord(record, 3)

    const stored = store.getRecordByHash(hashOf(record))
    expect(stored).toEqual({ record, record_hash: `sha256:${hashOf(record)}`, log_index: 3 })
    expect(hashOf(stored!.record)).toBe(hashOf(record))
  })

  it('resolves a provenance token by hash prefix, outside the asking context', () => {
    const store = createRecordStore()
    const record = fakeRecord(1)
    store.addRecord(record)
    store.addRecord(fakeRecord(2))
    const token = base64urlEncode(digestOf(record).slice(0, 16))

    expect(store.getRecordByToken16(token)?.record_hash).toBe(`sha256:${hashOf(record)}`)
    expect(store.getRecordByToken16(token, 'b'.repeat(32))).not.toBeNull()
    expect(store.getRecordByToken16(token, CTX)).toBeNull()
  })

  it('does not resolve a token that is not the exact encoding of 16 bytes', () => {
    const store = createRecordStore()
    const record = fakeRecord(1)
    store.addRecord(record)
    const token = base64urlEncode(digestOf(record).slice(0, 16))

    expect(store.getRecordByToken16(`${token}=`)).toBeNull()
    expect(store.getRecordByToken16(token.slice(0, 20))).toBeNull()
    expect(store.getRecordByToken16('')).toBeNull()
  })

  it("windows one creator's records across contexts and counts what it cut", () => {
    const store = createRecordStore()
    for (let n = 0; n < 6; n++) {
      store.addRecord(fakeRecord(n, { context_id: (n % 2 ? 'a' : 'b').repeat(32) }))
    }
    store.addRecord(fakeRecord(3, { creator_key: 'bob' }))
    const timestamps = (query: Parameters<typeof store.getRecordsByCreatorKey>[1]) => {
      const { records, total } = store.getRecordsByCreatorKey('alice', query)
      return { timestamps: records.map((r) => r.timestamp), total }
    }

    expect(timestamps({ since: null, until: null, direction: 'newest', limit: 2 })).toEqual({
      timestamps: [1005, 1004],
      total: 6,
    })
    expect(timestamps({ since: 1001, until: 1003, direction: 'oldest', limit: 10 })).toEqual({
      timestamps: [1001, 1002, 1003],
      total: 3,
    })
    expect(store.hasCreator('alice')).toBe(true)
    expect(store.hasCreator('carol')).toBe(false)
  })

  it("summarizes a creator's sessions, including other signers' records in them", () => {
    const store = createRecordStore()
    const other = 'b'.repeat(32)
    store.addRecord(fakeRecord(1))
    store.addRecord(fakeRecord(2, { creator_key: 'bob', chain_root: `sha256:${'1'.repeat(64)}` }))
    store.addRecord(fakeRecord(3, { event_type: 'https://atrib.dev/v1/types/transaction' }))
    store.addRecord(
      fakeRecord(9, {
        context_id: other,
        event_type: 'https://example.com/custom',
        chain_root: `sha256:${'1'.repeat(64)}`,
      }),
    )
    store.addRecord(fakeRecord(20, { context_id: 'c'.repeat(32), creator_key: 'bob' }))

    expect(store.getSessionsByCreatorKey('alice')).toEqual([
      {
        context_id: other,
        first_seen: 1009,
        last_seen: 1009,
        node_count: 1,
        has_transaction: false,
        count_by_event_type: { 'https://example.com/custom': 1 },
        has_genesis: false,
      },
      {
        context_id: CTX,
        first_seen: 1001,
        last_seen: 1003,
        node_count: 3,
        has_transaction: true,
        count_by_event_type: { tool_call: 2, transaction: 1 },
        has_genesis: true,
      },
    ])
  })

  it('finds key_revocation records under either spelling of the type', () => {
    const store = createRecordStore()
    store.addRecord(fakeRecord(1))
    store.addRecord(fakeRecord(2, { event_type: 'https://atrib.dev/v1/types/key_revocation' }), 5)
    store.addRecord(fakeRecord(3, { event_type: 'key_revocation' }))

    expect(
      store.getRevocationRecords().map(({ record, log_index }) => [record.timestamp, log_index]),
    ).toEqual([
      [1002, 5],
      [1003, null],
    ])
  })
})

describe('RecordStore on disk', () => {
  let dir: string
  let path: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'atrib-graph-store-'))
    path = join(dir, 'records.sqlite')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('keeps records, counts and the archive offset across a restart', () => {
    const first = createRecordStore({ path })
    first.addRecord(fakeRecord(1), 4)
    first.addRecord(fakeRecord(2, { context_id: 'b'.repeat(32) }))
    first.setArchiveOffset(1234)
    first.close()

    const second = createRecordStore({ path })
    expect(second.getRecordCount()).toBe(2)
    expect(second.getContextCount()).toBe(2)
    expect(second.getArchiveOffset()).toBe(1234)
    expect(second.getLogIndex(hashOf(fakeRecord(1)))).toBe(4)
    expect(second.addRecord(fakeRecord(1))).toBe(false)
    second.close()
  })

  it.each([
    [
      'is not a database',
      () => writeFile(path, 'not a database, and longer than a header'.repeat(9)),
    ],
    [
      'was written by another schema version',
      () => {
        const store = createRecordStore({ path })
        store.addRecord(fakeRecord(7))
        store.setArchiveOffset(99)
        store.close()
        const db = new DatabaseSync(path)
        db.exec('PRAGMA user_version = 999')
        db.close()
      },
    ],
  ])('starts empty when the file %s', async (_name, damage) => {
    await damage()
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})

    const store = createRecordStore({ path })
    expect(error).toHaveBeenCalledOnce()
    expect(store.getRecordCount()).toBe(0)
    expect(store.getArchiveOffset()).toBe(0)
    expect(store.addRecord(fakeRecord(1))).toBe(true)
    store.close()
  })

  it('creates the directory it is told to use', () => {
    const store = createRecordStore({ path: join(dir, 'new', 'records.sqlite') })
    expect(store.addRecord(fakeRecord(1))).toBe(true)
    store.close()
  })

  it('leaves the file alone when it fails to open for another reason', () => {
    // A directory cannot be opened as a database, and is not a damaged one.
    expect(() => createRecordStore({ path: dir })).toThrow(/unable to open/)
  })

  it('does not hold its records in the heap', () => {
    // The property D201 is about. Held as objects, these records cost over 3KB
    // each, about 30MB in all.
    setFlagsFromString('--expose_gc')
    const gc = runInNewContext('gc') as () => void
    const store = createRecordStore({ path })
    store.addRecord(fakeRecord(0))
    gc()
    const before = process.memoryUsage().heapUsed

    store.transaction(() => {
    for (let n = 1; n <= 10_000; n++) {
      store.addRecord(fakeRecord(n, { context_id: n.toString(16).padStart(32, '0') }), n)
    }
    })
    gc()

    expect(process.memoryUsage().heapUsed - before).toBeLessThan(5 * 1024 * 1024)
    expect(store.getRecordCount()).toBe(10_001)
    store.close()
  })
})
