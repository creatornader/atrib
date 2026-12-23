// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for graph-node's durable record archive (services/graph-node/src/persistence.ts).
 *
 * The archive is graph-node's durable copy of its records, and the
 * database is caught up from it at startup. log-node persists only the 90-byte log entries
 * per spec §2.3.1, so log-node cannot serve as the recovery source for
 * the full record content.
 *
 * Target cases per the 2026-05-06 17:13 handoff P1:
 *   1. replayArchive populates the store with N records in file order
 *   2. Torn-final-line is skipped via console.warn rather than thrown
 *   3. createArchiveAppender writes O_APPEND-correct lines that
 *      round-trip through replayArchive
 *   4. Lifecycle: open appender, write line, close appender; subsequent
 *      replay sees the line and reports total/ingested/skipped accurately
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  base64urlEncode,
  signRecord,
  getPublicKey,
  genesisChainRoot,
  canonicalRecord,
  hexEncode,
  sha256,
} from '@atrib/mcp'
import type { AtribRecord } from '@atrib/mcp'
import {
  catchUpFromArchive,
  createArchiveAppender,
  createArchivedIngest,
  replayArchive,
  type ArchiveAppender,
} from '../src/persistence.js'
import { createRecordStore } from '../src/store.js'

const TEST_KEY = new Uint8Array(32).fill(11)
const CTX = 'p'.repeat(32)

async function makeRecord(seed: number): Promise<AtribRecord> {
  const pk = await getPublicKey(TEST_KEY)
  const contentHex = seed.toString(16).padStart(64, '0')
  const unsigned = {
    spec_version: 'atrib/1.0' as const,
    content_id: `sha256:${contentHex}`,
    creator_key: base64urlEncode(pk),
    chain_root: genesisChainRoot(CTX),
    event_type: 'https://atrib.dev/v1/types/tool_call' as const,
    context_id: CTX,
    timestamp: 1_700_000_000_000 + seed,
    signature: '',
  }
  return signRecord(unsigned as AtribRecord, TEST_KEY)
}

describe('persistence', () => {
  let dir: string
  let archivePath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'atrib-graph-persistence-'))
    archivePath = join(dir, 'nested', 'records.jsonl')
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  describe('replayArchive', () => {
    it('returns zeros when the archive file does not exist', async () => {
      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (record) => {
        ingested.push(record)
      })
      expect(result).toMatchObject({ total: 0, ingested: 0, skipped: 0 })
      expect(ingested).toHaveLength(0)
    })

    it('replays every line into the ingest callback in file order', async () => {
      const r1 = await makeRecord(1)
      const r2 = await makeRecord(2)
      const r3 = await makeRecord(3)
      const lines = [
        JSON.stringify({ record: r1, log_index: 100 }),
        JSON.stringify({ record: r2, log_index: 101 }),
        JSON.stringify({ record: r3, log_index: 102 }),
      ].join('\n') + '\n'
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, lines)

      const seen: Array<{ record: AtribRecord; logIndex?: number }> = []
      const result = await replayArchive(archivePath, (record, logIndex) => {
        seen.push({ record, logIndex })
      })

      expect(result).toMatchObject({ total: 3, ingested: 3, skipped: 0 })
      expect(seen).toHaveLength(3)
      expect(seen[0]!.record.content_id).toBe(r1.content_id)
      expect(seen[1]!.record.content_id).toBe(r2.content_id)
      expect(seen[2]!.record.content_id).toBe(r3.content_id)
      expect(seen[0]!.logIndex).toBe(100)
      expect(seen[1]!.logIndex).toBe(101)
      expect(seen[2]!.logIndex).toBe(102)
    })

    it('treats null log_index as undefined to preserve the unsigned-int contract', async () => {
      const r1 = await makeRecord(1)
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(
        archivePath,
        JSON.stringify({ record: r1, log_index: null }) + '\n',
      )

      const seen: Array<number | undefined> = []
      await replayArchive(archivePath, (_record, logIndex) => {
        seen.push(logIndex)
      })

      expect(seen).toEqual([undefined])
    })

    it('skips blank lines without counting them as malformed', async () => {
      const r1 = await makeRecord(1)
      const valid = JSON.stringify({ record: r1, log_index: 5 })
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, `\n${valid}\n\n`)

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (record) => {
        ingested.push(record)
      })

      expect(result).toMatchObject({ total: 1, ingested: 1, skipped: 0 })
      expect(ingested).toHaveLength(1)
      expect(warnSpy).not.toHaveBeenCalled()
      warnSpy.mockRestore()
    })

    it('skips a malformed JSON line via console.warn rather than throwing', async () => {
      const r1 = await makeRecord(1)
      const r2 = await makeRecord(2)
      const valid1 = JSON.stringify({ record: r1, log_index: 1 })
      const valid2 = JSON.stringify({ record: r2, log_index: 2 })
      // Truncated JSON object, half-written line that survived a crash.
      const torn = '{"record":{"spec_version":"atrib/1.0","content_id":"sha'
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, `${valid1}\n${valid2}\n${torn}\n`)

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (record) => {
        ingested.push(record)
      })
      // Assert spy state BEFORE restore, vitest's mockRestore detaches the
      // implementation and any race in clear-on-restore could mask call records.
      expect(warnSpy).toHaveBeenCalledTimes(1)
      const warnMessage = String(warnSpy.mock.calls[0]?.[0] ?? '')
      expect(warnMessage).toMatch(/replay skipped malformed line 3/)
      warnSpy.mockRestore()

      expect(result.total).toBe(3)
      expect(result.ingested).toBe(2)
      expect(result.skipped).toBe(1)
      expect(ingested).toHaveLength(2)
    })

    it('keeps a record whose text contains U+2028, which JSON does not escape', async () => {
      const record = { ...(await makeRecord(1)), note: 'one\u2028two\u2029three' } as AtribRecord
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, JSON.stringify({ record, log_index: 1 }) + '\n')

      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (r) => ingested.push(r))
      expect(result).toMatchObject({ total: 1, ingested: 1, skipped: 0 })
      expect(ingested).toEqual([record])
    })

    it('reports the offset after the last complete line, wherever chunks fall', async () => {
      // Lines longer than one 64KB read, with multi-byte text across the seams.
      const pad = 'é'.repeat(50_000)
      const records = await Promise.all([1, 2, 3].map((n) => makeRecord(n)))
      const lines = records.map((r) => JSON.stringify({ record: { ...r, pad }, log_index: 0 }))
      const complete = `${lines[0]}\n${lines[1]}\n`
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, complete + lines[2])

      const seen: number[] = []
      const push = (r: AtribRecord) => seen.push(r.timestamp)
      const result = await replayArchive(archivePath, push)
      expect(result).toMatchObject({ total: 3, ingested: 3, skipped: 0 })
      expect(result.end_offset).toBe(Buffer.byteLength(complete))

      const rest = await replayArchive(archivePath, push, result.end_offset)
      expect(rest).toMatchObject({ total: 1, ingested: 1 })
      expect(seen).toEqual([1, 2, 3, 3].map((n) => 1_700_000_000_000 + n))
    })
  })

  describe('createArchiveAppender', () => {
    it('creates parent directories if they do not exist', async () => {
      const appender = await createArchiveAppender(archivePath)
      const r1 = await makeRecord(1)
      await appender.append(r1, 7)
      await appender.close()

      const contents = await readFile(archivePath, 'utf-8')
      expect(contents.endsWith('\n')).toBe(true)
      expect(contents.trim().split('\n')).toHaveLength(1)
    })

    it('writes one LF-terminated JSON line per append, with log_index preserved', async () => {
      const appender = await createArchiveAppender(archivePath)
      const r1 = await makeRecord(1)
      const r2 = await makeRecord(2)
      await appender.append(r1, 100)
      await appender.append(r2)
      await appender.close()

      const lines = (await readFile(archivePath, 'utf-8'))
        .split('\n')
        .filter((l) => l.length)
      expect(lines).toHaveLength(2)
      const parsed1 = JSON.parse(lines[0]!)
      const parsed2 = JSON.parse(lines[1]!)
      expect(parsed1.record.content_id).toBe(r1.content_id)
      expect(parsed1.log_index).toBe(100)
      expect(parsed2.record.content_id).toBe(r2.content_id)
      expect(parsed2.log_index).toBeNull()
    })

    it('round-trips appended records through replayArchive into a real store', async () => {
      const appender = await createArchiveAppender(archivePath)
      const records = [await makeRecord(1), await makeRecord(2), await makeRecord(3)]
      await appender.append(records[0]!, 10)
      await appender.append(records[1]!, 11)
      await appender.append(records[2]!) // no logIndex
      await appender.close()

      const store = createRecordStore()
      const indexed: number[] = []
      const result = await replayArchive(archivePath, (record, logIndex) => {
        store.addRecord(record)
        indexed.push(logIndex ?? -1)
      })

      expect(result).toMatchObject({ total: 3, ingested: 3, skipped: 0 })
      expect(store.getRecordsByContextId(CTX)).toHaveLength(3)
      expect(indexed).toEqual([10, 11, -1])
    })

    it('lifecycle: open, write, close, replay sees the line', async () => {
      const r1 = await makeRecord(1)
      const appender = await createArchiveAppender(archivePath)
      await appender.append(r1, 42)
      await appender.close()

      const seen: Array<{ record: AtribRecord; logIndex?: number }> = []
      const result = await replayArchive(archivePath, (record, logIndex) => {
        seen.push({ record, logIndex })
      })

      expect(result).toMatchObject({ total: 1, ingested: 1, skipped: 0 })
      expect(seen).toHaveLength(1)
      expect(seen[0]!.record.content_id).toBe(r1.content_id)
      expect(seen[0]!.logIndex).toBe(42)
    })

    it('appends to an existing archive without truncating prior content', async () => {
      const r1 = await makeRecord(1)
      const r2 = await makeRecord(2)

      const appender1 = await createArchiveAppender(archivePath)
      await appender1.append(r1, 1)
      await appender1.close()

      const appender2 = await createArchiveAppender(archivePath)
      await appender2.append(r2, 2)
      await appender2.close()

      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (record) => {
        ingested.push(record)
      })

      expect(result.total).toBe(2)
      expect(result.ingested).toBe(2)
      expect(ingested[0]!.content_id).toBe(r1.content_id)
      expect(ingested[1]!.content_id).toBe(r2.content_id)
    })

    it('ends a torn final line, so the next record is not lost with it', async () => {
      const r1 = await makeRecord(1)
      await mkdir(dirname(archivePath), { recursive: true })
      await writeFile(archivePath, '{"record":{"spec_ver')
      const appender = await createArchiveAppender(archivePath)
      await appender.append(r1, 5)
      await appender.close()

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const ingested: AtribRecord[] = []
      const result = await replayArchive(archivePath, (r) => ingested.push(r))
      warnSpy.mockRestore()
      expect(result).toMatchObject({ total: 2, ingested: 1, skipped: 1 })
      expect(ingested).toEqual([r1])
    })
  })

  describe('catchUpFromArchive', () => {
    async function append(...entries: [AtribRecord, number?][]): Promise<void> {
      const appender = await createArchiveAppender(archivePath)
      for (const [record, logIndex] of entries) await appender.append(record, logIndex)
      await appender.close()
    }

    it('replays everything once, then only what was added', async () => {
      const [r1, r2, r3] = [await makeRecord(1), await makeRecord(2), await makeRecord(3)]
      const store = createRecordStore()
      await append([r1, 1], [r2, 2])

      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 2, ingested: 2 })
      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 0 })
      await append([r3, 3])
      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 1, ingested: 1 })
      expect(store.getRecordCount()).toBe(3)
    })

    it('applies a log_index archived after the record itself', async () => {
      const record = await makeRecord(1)
      await append([record], [record, 9])
      const store = createRecordStore()
      await catchUpFromArchive(store, archivePath)
      expect(store.getRecordCount()).toBe(1)
      expect(store.getLogIndex(hexEncode(sha256(canonicalRecord(record))))).toBe(9)
    })

    it('replays a shorter archive from the start', async () => {
      const store = createRecordStore()
      store.setArchiveOffset(1_000_000)
      await append([await makeRecord(1), 1])
      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ ingested: 1 })
      expect(store.getRecordCount()).toBe(1)
    })

    it('leaves an empty store usable when there is no archive yet', async () => {
      const store = createRecordStore()
      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 0, end_offset: 0 })
      expect(store.addRecord(await makeRecord(1))).toBe(true)
    })
  })

  describe('when storing fails', () => {
    /** A store whose nth addRecord from now throws, as SQLite does on a full disk. */
    function failingStore(failAt: number) {
      const store = createRecordStore()
      let calls = 0
      return {
        ...store,
        addRecord(...args: Parameters<typeof store.addRecord>) {
          calls += 1
          if (calls === failAt) throw new Error('database or disk is full')
          return store.addRecord(...args)
        },
      }
    }

    it('stops catching up, and finishes on the next start', async () => {
      const records = await Promise.all([1, 2, 3].map((n) => makeRecord(n)))
      const appender = await createArchiveAppender(archivePath)
      for (const record of records) await appender.append(record)
      await appender.close()

      const store = failingStore(2)
      await expect(catchUpFromArchive(store, archivePath)).rejects.toThrow('disk is full')
      expect(store.getArchiveOffset()).toBe(0)
      expect(store.getRecordCount()).toBe(0)

      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ ingested: 3 })
      expect(store.getRecordCount()).toBe(3)
    })

    it('does not store a record it could not archive, and takes it when sent again', async () => {
      const store = createRecordStore()
      const real = await createArchiveAppender(archivePath)
      let broken = true
      const appender: ArchiveAppender = {
        ...real,
        append: (...args) => (broken ? Promise.reject(new Error('ENOSPC')) : real.append(...args)),
      }
      const ingest = createArchivedIngest(store, appender, archivePath)
      const record = await makeRecord(1)

      await expect(ingest(record, 1)).rejects.toThrow('ENOSPC')
      expect(store.getRecordCount()).toBe(0)
      broken = false
      await ingest(record, 1)
      expect(store.getRecordCount()).toBe(1)
      await real.close()
      expect((await readFile(archivePath, 'utf-8')).trim().split('\n')).toHaveLength(1)
    })

    it('recovers a record archived just before a crash', async () => {
      const record = await makeRecord(1)
      const appender = await createArchiveAppender(archivePath)
      const store = failingStore(1)
      await expect(createArchivedIngest(store, appender, archivePath)(record, 1)).rejects.toThrow('disk is full')
      await appender.close()

      expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ ingested: 1 })
      expect(store.getRecordCount()).toBe(1)
    })
  })

  it('stores a record that was archived but not stored before it takes the next one', async () => {
    const store = createRecordStore()
    let full = false
    const appender = await createArchiveAppender(archivePath)
    const ingest = createArchivedIngest(
      {
        ...store,
        addRecord(...args: Parameters<typeof store.addRecord>) {
          if (full) throw new Error('database or disk is full')
          return store.addRecord(...args)
        },
      },
      appender,
      archivePath,
    )
    const [first, second, third] = await Promise.all([1, 2, 3].map((n) => makeRecord(n)))
    await ingest(first!, 1)
    full = true
    await expect(ingest(second!, 2)).rejects.toThrow('disk is full')
    await expect(ingest(second!, 2)).rejects.toThrow('disk is full')
    full = false
    await ingest(third!, 3)
    await appender.close()

    expect(store.getRecordCount()).toBe(3)
    expect((await readFile(archivePath, 'utf-8')).trim().split('\n')).toHaveLength(3)
    expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 0 })
  })

  it('stores a record whose append failed after writing it', async () => {
    const store = createRecordStore()
    const real = await createArchiveAppender(archivePath)
    let failAfterWriting = true
    const appender: ArchiveAppender = {
      ...real,
      async append(...args) {
        const size = await real.append(...args)
        if (failAfterWriting) throw new Error('EIO')
        return size
      },
    }
    const ingest = createArchivedIngest(store, appender, archivePath)
    const [first, second] = await Promise.all([1, 2].map((n) => makeRecord(n)))
    await expect(ingest(first!, 1)).rejects.toThrow('EIO')
    failAfterWriting = false
    await ingest(second!, 2)
    await real.close()
    expect(store.getRecordCount()).toBe(2)
  })

  it('catches up in batches, and continues from the last whole one', async () => {
    const records = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((n) => makeRecord(n)))
    const appender = await createArchiveAppender(archivePath)
    const ends = []
    for (const record of records) ends.push(await appender.append(record))
    await appender.close()

    const store = createRecordStore()
    let calls = 0
    const failing = {
      ...store,
      addRecord(...args: Parameters<typeof store.addRecord>) {
        calls += 1
        if (calls === 6) throw new Error('database or disk is full')
        return store.addRecord(...args)
      },
    }
    await expect(catchUpFromArchive(failing, archivePath, 2)).rejects.toThrow('disk is full')
    expect(store.getRecordCount()).toBe(4)
    expect(store.getArchiveOffset()).toBe(ends[3])

    expect(await catchUpFromArchive(store, archivePath, 2)).toMatchObject({ total: 3 })
    expect(store.getRecordCount()).toBe(7)
    expect(store.getArchiveOffset()).toBe(ends[6])
  })

  it('takes an archived record without its log index when that is not a possible one', async () => {
    const records = await Promise.all([1, 2, 3].map((n) => makeRecord(n)))
    await mkdir(dirname(archivePath), { recursive: true })
    const indexes = ['100000000000000000000', '9007199254740993', '1.5']
    await writeFile(
      archivePath,
      records.map((r, i) => `{"record":${JSON.stringify(r)},"log_index":${indexes[i]}}\n`).join(''),
    )
    const store = createRecordStore()
    expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ ingested: 3, skipped: 0 })
    for (const record of records) {
      expect(store.getLogIndex(hexEncode(sha256(canonicalRecord(record))))).toBeNull()
    }
  })

  it('ingests concurrent records so that a restart has nothing to replay', async () => {
    const store = createRecordStore()
    const appender = await createArchiveAppender(archivePath)
    const ingest = createArchivedIngest(store, appender, archivePath)
    const records = await Promise.all([1, 2, 3, 4, 5].map((n) => makeRecord(n)))
    await Promise.all([...records, records[0]!].map((record, n) => ingest(record, n)))
    await appender.close()

    expect(store.getRecordCount()).toBe(5)
    expect(store.getArchiveOffset()).toBe((await readFile(archivePath)).length)
    // Ingest has just verified these, so no read needs to.
    expect(store.getSignatureValid(hexEncode(sha256(canonicalRecord(records[0]!))))).toBe(true)
    expect(await catchUpFromArchive(store, archivePath)).toMatchObject({ total: 0 })
    const rebuilt = createRecordStore()
    expect(await catchUpFromArchive(rebuilt, archivePath)).toMatchObject({ total: 5 })
    expect(rebuilt.getRecordCount()).toBe(5)
  })
})
