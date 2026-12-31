// SPDX-License-Identifier: Apache-2.0

import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { base64urlEncode, genesisChainRoot, getPublicKey, signRecord } from '@atrib/mcp'
import { createGraphOutbox, type GraphOutboxOptions } from '../src/graph-outbox.js'
import { startLogServer } from '../src/index.js'

const KEY = new Uint8Array(32).fill(42)
const CONTEXT = 'd'.repeat(32)

/** A stand-in for graph-node: answers each record with `answer(name, nth try)`. */
class FakeGraph {
  readonly tries: string[] = []
  readonly taken: string[] = []
  readonly logIndexes: string[] = []
  answer: (name: string, attempt: number) => number = () => 200
  private server: Server | undefined
  private port = 0

  get endpoint(): string {
    return `http://127.0.0.1:${this.port}/v1/ingest`
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: Buffer) => (body += chunk.toString()))
      req.on('end', () => {
        const name = (JSON.parse(body) as { content_id: string }).content_id
        this.tries.push(name)
        res.statusCode = this.answer(name, this.tries.filter((t) => t === name).length)
        if (res.statusCode === 200) {
          this.taken.push(name)
          this.logIndexes.push(String(req.headers['x-atrib-log-index']))
        }
        res.end('{}')
      })
    })
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve))
    this.port = (this.server.address() as AddressInfo).port
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = undefined
    server?.closeAllConnections()
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  }
}

const record = (name: string) => JSON.stringify({ content_id: name })

describe('graph outbox', () => {
  let dir: string
  let path: string
  let graph: FakeGraph
  const cleanups: Array<() => Promise<void>> = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'atrib-outbox-'))
    path = join(dir, 'nested', 'queue.sqlite')
    graph = new FakeGraph()
    await graph.start()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0)) await cleanup()
    await graph.stop()
    await rm(dir, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function open(options: Partial<GraphOutboxOptions> = {}) {
    const outbox = createGraphOutbox({
      endpoint: graph.endpoint,
      path,
      retryDelayMs: 1,
      ...options,
    })
    let closed = false
    const close = async (): Promise<void> => {
      if (!closed) await outbox.close()
      closed = true
    }
    cleanups.push(close)
    return { ...outbox, close }
  }

  it('hands over records with their log index and forgets them', async () => {
    const outbox = open()
    for (const [i, name] of ['a', 'b', 'c'].entries()) outbox.enqueue(record(name), name, i)
    await vi.waitFor(() => expect(outbox.stats().pending).toBe(0))
    const sent = graph.taken.map((name, i) => `${name} ${graph.logIndexes[i]}`)
    expect(sent.sort()).toEqual(['a 0', 'b 1', 'c 2'])
  })

  it('keeps trying for as long as the graph is failing', async () => {
    graph.answer = (_, attempt) => (attempt < 9 ? 503 : 200)
    const outbox = open({ retryDelayMs: 0.01 })
    outbox.enqueue(record('a'), 'a', 0)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
    expect(graph.tries).toHaveLength(9)
  })

  it('keeps undelivered records across a restart', async () => {
    await graph.stop()
    const before = open()
    before.enqueue(record('a'), 'a', 5)
    before.enqueue(record('b'), 'b', 6)
    await before.close()

    await graph.start()
    const after = open()
    await vi.waitFor(() => expect(after.stats().pending).toBe(0))
    expect(graph.taken.sort()).toEqual(['a', 'b'])
    expect(graph.logIndexes.sort()).toEqual(['5', '6'])
  })

  it('does not let one failing record hold up the others', async () => {
    graph.answer = (name) => (name === 'stuck' ? 500 : 200)
    const outbox = open()
    outbox.enqueue(record('stuck'), 'stuck', 0)
    for (const name of ['a', 'b', 'c']) outbox.enqueue(record(name), name, 1)
    await vi.waitFor(() =>
      expect(outbox.stats()).toMatchObject({ pending: 1, rejected: 0, durable: true }),
    )
    expect([...graph.taken].sort()).toEqual(['a', 'b', 'c'])
  })

  it('sends a new record first when older ones have not been tried yet', async () => {
    graph.answer = (name) => (name === 'new' ? 200 : 500)
    const outbox = open({ retryDelayMs: 10_000 })
    for (let i = 0; i < 8; i++) outbox.enqueue(record(`stuck${i}`), `stuck${i}`, i)
    outbox.enqueue(record('new'), 'new', 8)
    await vi.waitFor(() => expect(graph.taken).toEqual(['new']))
    expect(graph.tries.length).toBeLessThanOrEqual(2)
  })

  it('does not take a redirect for a delivery', async () => {
    graph.answer = (_, attempt) => (attempt < 3 ? 302 : 200)
    const outbox = open()
    outbox.enqueue(record('a'), 'a', 0)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
    expect(graph.tries).toHaveLength(3)
  })

  it('tries a new record at once while another keeps failing', async () => {
    graph.answer = (name) => (name === 'stuck' ? 500 : 200)
    const outbox = open({ retryDelayMs: 10_000 })
    outbox.enqueue(record('stuck'), 'stuck', 0)
    await vi.waitFor(() => expect(graph.tries).toEqual(['stuck']))
    await new Promise((resolve) => setTimeout(resolve, 20))
    outbox.enqueue(record('a'), 'a', 1)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
  })

  it('still tries to hand over a record that its full queue would not take', async () => {
    graph.answer = (name) => (name.startsWith('stuck') ? 500 : 200)
    const outbox = open({ maxBytes: 64 * 1024, retryDelayMs: 10_000 })
    for (let i = 0; outbox.stats().durable; i++) {
      outbox.enqueue(record(`stuck${i}`.padEnd(4_000)), `stuck${i}`, i)
    }
    outbox.enqueue(record('a'.padEnd(4_000)), 'a', 99)
    await vi.waitFor(() => expect(graph.taken.map((name) => name.trim())).toEqual(['a']))
  })

  it('sets a refused record aside, and tries it again after a restart', async () => {
    graph.answer = (name) => (name === 'bad' ? 400 : 200)
    const before = open()
    before.enqueue(record('bad'), 'bad', 0)
    before.enqueue(record('a'), 'a', 1)
    // The graph takes a record before the outbox has written that down, so wait for the outbox.
    await vi.waitFor(() =>
      expect(before.stats()).toMatchObject({ pending: 1, rejected: 1, durable: true }),
    )
    expect(graph.taken).toEqual(['a'])
    expect(graph.tries.filter((t) => t === 'bad')).toHaveLength(1)
    await before.close()

    graph.answer = () => 200
    const after = open()
    await vi.waitFor(() => expect(after.stats().pending).toBe(0))
    expect(graph.taken).toEqual(['a', 'bad'])
  })

  it('keeps a record when the graph answers 404, which says nothing about the record', async () => {
    graph.answer = (_, attempt) => (attempt < 3 ? 404 : 200)
    const outbox = open()
    outbox.enqueue(record('a'), 'a', 0)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
  })

  it('queues a record once however often it is submitted', async () => {
    graph.answer = () => 503
    const outbox = open({ retryDelayMs: 10_000 })
    for (let i = 0; i < 3; i++) outbox.enqueue(record('a'), 'a', 0)
    expect(outbox.stats().pending).toBe(1)
  })

  it('closes promptly while it waits to retry', async () => {
    graph.answer = () => 503
    const outbox = open({ retryDelayMs: 10_000 })
    outbox.enqueue(record('a'), 'a', 0)
    await vi.waitFor(() => expect(graph.tries).toHaveLength(1))
    const started = Date.now()
    await outbox.close()
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  it('runs without a durable queue, and leaves the file, when it cannot be opened', async () => {
    const broken = join(dir, 'broken.sqlite')
    await writeFile(broken, 'not a database, and long enough to be read as one'.repeat(20))
    const outbox = open({ path: broken })
    outbox.enqueue(record('a'), 'a', 0)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
    expect(outbox.stats().durable).toBe(false)
    expect((await readFile(broken, 'utf-8')).startsWith('not a database')).toBe(true)
  })

  it('does not trust a queue file with any page damaged', async () => {
    graph.answer = () => 503
    const before = open({ retryDelayMs: 10_000 })
    // Few and large: each one waits for the disk, which is slow in CI.
    for (let i = 0; i < 5; i++) before.enqueue(record(`${i}`.padEnd(2_000)), `${i}`, i)
    await before.close()
    const intact = await readFile(path)
    for (let page = 1; page < intact.length / 4096; page++) {
      const damaged = Buffer.from(intact).fill(0xab, page * 4096, (page + 1) * 4096)
      await writeFile(path, damaged)
      const after = open()
      expect(after.stats(), `page ${page}`).toMatchObject({ pending: 0, durable: false })
      await after.close()
      expect(await readFile(path)).toEqual(damaged)
    }
  })

  it('does not use a queue file that another version made', async () => {
    await mkdir(dirname(path), { recursive: true })
    const other = new DatabaseSync(path)
    other.exec(`CREATE TABLE pending (seq INTEGER PRIMARY KEY, record_hash TEXT UNIQUE,
      log_index INTEGER, attempts INTEGER, rejected INTEGER, body TEXT)`)
    other.close()
    await expectNewQueueInMemory()
  })

  async function expectNewQueueInMemory(): Promise<void> {
    graph.answer = () => 200
    const outbox = open()
    expect(outbox.stats()).toMatchObject({ pending: 0, durable: false })
    outbox.enqueue(record('new'), 'new', 99)
    await vi.waitFor(() => expect(graph.taken).toEqual(['new']))
  }

  it('delivers, after a restart, what the log accepted while the graph was down', async () => {
    const publicKey = base64urlEncode(await getPublicKey(KEY))
    const contentId = `sha256:${'e'.repeat(64)}`
    const signed = await signRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: contentId,
        creator_key: publicKey,
        chain_root: genesisChainRoot(CONTEXT),
        event_type: 'https://atrib.dev/v1/types/tool_call',
        context_id: CONTEXT,
        timestamp: Date.now(),
        signature: '',
      },
      KEY,
    )
    await graph.stop()
    const start = () =>
      startLogServer({
        persistencePath: join(dir, 'entries.bin'),
        graphFanoutEndpoint: graph.endpoint,
        graphFanoutRetryDelayMs: 1,
      })
    const stats = async (url: string) => (await fetch(`${url}/v1/stats`)).json()

    const before = await start()
    cleanups.push(() => before.close().catch(() => {}))
    for (let i = 0; i < 2; i++) {
      const res = await fetch(`${before.url}/v1/entries`, {
        method: 'POST',
        body: JSON.stringify(signed),
      })
      expect(res.status).toBe(200)
    }
    expect(await stats(before.url)).toMatchObject({
      tree_size: 1,
      distinct_records: 1,
      graph_handoff: { pending: 1, rejected: 0, durable: true },
    })
    await before.close()

    // Older versions could append one record twice. The graph holds it once.
    const entries = join(dir, 'entries.bin')
    const entry = await readFile(entries)
    await writeFile(entries, Buffer.concat([entry, entry]))

    await graph.start()
    const after = await start()
    cleanups.push(() => after.close())
    // Each time, wait until the outbox has written the delivery down, or it forgets the resubmitted record too.
    const handedOver = () =>
      vi.waitFor(async () =>
        expect(await stats(after.url)).toMatchObject({ graph_handoff: { pending: 0 } }),
      )
    await vi.waitFor(() => expect(graph.taken).toEqual([contentId]))
    await handedOver()
    // Resubmitting hands a record over again, first by the entry in the tree and
    // then by the cached proof. That is how a gap in the graph is refilled.
    for (const times of [2, 3]) {
      await fetch(`${after.url}/v1/entries`, { method: 'POST', body: JSON.stringify(signed) })
      await vi.waitFor(() => expect(graph.taken).toHaveLength(times))
      await handedOver()
    }
    expect(graph.logIndexes).toEqual(['0', '0', '0'])
    expect(await stats(after.url)).toMatchObject({
      tree_size: 2,
      distinct_records: 1,
      graph_handoff: { pending: 0 },
    })
  })
})
