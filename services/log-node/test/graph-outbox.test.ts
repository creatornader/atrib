// SPDX-License-Identifier: Apache-2.0

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AtribRecord } from '@atrib/mcp'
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

const record = (name: string) => ({ content_id: name }) as unknown as AtribRecord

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

  it('hands over records in log order and forgets them', async () => {
    const outbox = open()
    for (const [i, name] of ['a', 'b', 'c'].entries()) outbox.enqueue(record(name), name, i)
    await vi.waitFor(() => expect(outbox.stats().pending).toBe(0))
    expect(graph.taken).toEqual(['a', 'b', 'c'])
    expect(graph.logIndexes).toEqual(['0', '1', '2'])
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
    await vi.waitFor(() => expect(graph.taken).toEqual(['a', 'b', 'c']))
    expect(outbox.stats()).toEqual({ pending: 1, rejected: 0, durable: true })
  })

  it('sets a refused record aside, and tries it again after a restart', async () => {
    graph.answer = (name) => (name === 'bad' ? 400 : 200)
    const before = open()
    before.enqueue(record('bad'), 'bad', 0)
    before.enqueue(record('a'), 'a', 1)
    await vi.waitFor(() => expect(graph.taken).toEqual(['a']))
    expect(before.stats()).toEqual({ pending: 1, rejected: 1, durable: true })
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
    await vi.waitFor(() => expect(graph.taken).toEqual([contentId]))
    await vi.waitFor(async () =>
      expect(await stats(after.url)).toMatchObject({
        tree_size: 2,
        distinct_records: 1,
        graph_handoff: { pending: 0 },
      }),
    )
  })
})
