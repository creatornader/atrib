// SPDX-License-Identifier: Apache-2.0

// A transaction tool whose upstream returns an unfinished result must be
// recorded as a tool_call (spec §5.3.3 "Completed payments only", D200). Runs
// the real wrapper over an upstream that writes raw JSON-RPC, because an MCP
// server library would not send these results under an older protocol version.

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WrapConfig } from '../src/config.js'
import { wrap } from '../src/wrap.js'

type Result = Record<string, unknown>
type Response = { id: string | number; result: Result }

interface CallOptions {
  /** The responses the upstream sends for one call. Defaults to one, as given. */
  respondWith?: (response: Response) => Response[]
  evidenceMode?: WrapConfig['evidenceMode']
  /** Spawn this upstream over stdio instead of using the in-memory one. */
  stdioUpstream?: string
}

const OLDER_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const INPUT_REQUESTS = {
  confirm: {
    method: 'elicitation/create',
    params: { message: 'Pay $5?', requestedSchema: { type: 'object', properties: {} } },
  },
}
const UNFINISHED: Array<[string, Result]> = [
  [
    'an input_required round',
    { resultType: 'input_required', inputRequests: INPUT_REQUESTS, content: [] },
  ],
  [
    'an input_required round with only requestState',
    { resultType: 'input_required', requestState: 's1', content: [] },
  ],
  ['a task result', { resultType: 'task', taskId: 't1', status: 'working' }],
]

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atrib-wrap-unfinished-'))
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 200 }))
})

afterEach(() => {
  vi.restoreAllMocks()
  rmSync(dir, { recursive: true, force: true })
})

/** An upstream whose `checkout` returns the result its `reply` argument names. */
async function rawUpstream(
  protocolVersion: string,
  replies: Record<string, Result>,
  respondWith: (response: Response) => Response[] = (response) => [response],
): Promise<InMemoryTransport> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
  const held: Array<() => void> = []
  serverSide.onmessage = (message) => {
    if (!('method' in message) || !('id' in message)) return
    const { id, method, params } = message
    const respond = (result: Result) => void serverSide.send({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') {
      respond({
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: 'raw-upstream', version: '1.0.0' },
      })
    } else if (method === 'tools/list') {
      respond({ tools: [{ name: 'checkout', inputSchema: { type: 'object' } }] })
    } else if (method === 'tools/call') {
      const reply = (params?.['arguments'] as { reply: string }).reply
      // Answer in reverse order once every named reply has been requested.
      held.push(() => {
        for (const response of respondWith({ id, result: structuredClone(replies[reply]!) })) {
          void serverSide.send({ jsonrpc: '2.0', ...response })
        }
      })
      if (held.length === Object.keys(replies).length) {
        for (const send of held.splice(0).reverse()) send()
      }
    }
  }
  await serverSide.start()
  return clientSide
}

async function callCheckout(
  protocolVersion: string,
  replies: Record<string, Result>,
  injectReceiptId: boolean,
  options: CallOptions = {},
): Promise<{ results: Result[]; eventTypes: (reply: string) => string[] }> {
  const recordFile = join(dir, 'records.jsonl')
  const config: WrapConfig = {
    name: 'shop',
    agent: 'test',
    upstream: { command: process.execPath, args: [options.stdioUpstream ?? 'unused'] },
    serverUrl: 'mcp://shop.local',
    logEndpoint: 'http://127.0.0.1:1/v1/entries',
    recordFile,
    autoChain: false,
    autoChainFallback: 'fresh',
    autoDetectInformedByFromArgs: false,
    tools: { checkout: { transactionTool: true, injectReceiptId } },
    ...(options.evidenceMode ? { evidenceMode: options.evidenceMode } : {}),
  }
  const { proxy } = await wrap(config, {
    ...(options.stdioUpstream
      ? {}
      : { upstreamTransport: await rawUpstream(protocolVersion, replies, options.respondWith) }),
    resolveKey: async () => ({
      seedB64url: Buffer.alloc(32, 7).toString('base64url'),
      source: 'env',
      publicKeyB64url: 'unused',
    }),
  })
  const [hostSide, proxySide] = InMemoryTransport.createLinkedPair()
  const host = new Client({ name: 'host', version: '1.0.0' })
  await proxy.server.connect(proxySide)
  await host.connect(hostSide)
  try {
    const results = await Promise.all(
      Object.keys(replies).map((reply) =>
        host.callTool({ name: 'checkout', arguments: { reply } }),
      ),
    )
    await proxy.server.flush()
    const rows = (existsSync(recordFile) ? readFileSync(recordFile, 'utf8') : '')
      .split('\n')
      .filter((line) => line !== '')
      .map(
        (line) =>
          JSON.parse(line) as {
            record: { event_type: string }
            _local: { args: { reply: string } }
          },
      )
    return {
      results,
      eventTypes: (reply) =>
        rows
          .filter((row) => row._local.args.reply === reply)
          .map((row) => row.record.event_type.split('/').pop()!),
    }
  } finally {
    await host.close()
    await proxy.close()
  }
}

describe.each(OLDER_VERSIONS)('unfinished upstream results under MCP %s', (version) => {
  it.each(UNFINISHED)('records %s from a transaction tool as a tool_call', async (_case, reply) => {
    const plain = await callCheckout(version, { reply }, false)
    expect(plain.eventTypes('reply')).toEqual(['tool_call'])

    rmSync(join(dir, 'records.jsonl'))
    const paired = await callCheckout(version, { reply }, true)
    expect(paired.eventTypes('reply')).toEqual(['tool_call', 'tool_call'])
  })

  it('still records a completed payment as a transaction', async () => {
    const replies = { reply: { resultType: 'complete', content: [] } }
    expect((await callCheckout(version, replies, false)).eventTypes('reply')).toEqual([
      'transaction',
    ])
  })
})

it('matches each result to its own call when answers arrive out of order', async () => {
  const { eventTypes } = await callCheckout(
    '2025-11-25',
    { asks: UNFINISHED[0]![1], pays: { content: [] } },
    false,
  )
  expect(eventTypes('asks')).toEqual(['tool_call'])
  expect(eventTypes('pays')).toEqual(['transaction'])
})

it('matches a response whose id the upstream sent back as a string', async () => {
  const { eventTypes } = await callCheckout('2025-11-25', { reply: UNFINISHED[0]![1] }, false, {
    respondWith: ({ id, result }) => [{ id: String(id), result }],
  })
  expect(eventTypes('reply')).toEqual(['tool_call'])
})

it.each([
  ['unfinished', 'tool_call', UNFINISHED[0]![1], { content: [] }],
  ['completed', 'transaction', { content: [] }, UNFINISHED[0]![1]],
])(
  'uses the first response when a call is answered twice: %s first',
  async (_case, eventType, first, second) => {
    const { eventTypes } = await callCheckout('2025-11-25', { reply: first }, false, {
      respondWith: (response) => [response, { id: response.id, result: second }],
    })
    expect(eventTypes('reply')).toEqual([eventType])
  },
)

it('records an unfinished result from a stdio upstream as a tool_call', async () => {
  const { eventTypes } = await callCheckout('2025-11-25', { reply: {} }, false, {
    stdioUpstream: resolve(__dirname, 'fixtures', 'input-required-server.mjs'),
  })
  expect(eventTypes('reply')).toEqual(['tool_call'])
})

it('drops an unpaired pre-call transaction when the result is unfinished', async () => {
  const options: CallOptions = { evidenceMode: 'minimal' }
  const unfinished = await callCheckout('2025-11-25', { reply: UNFINISHED[0]![1] }, true, options)
  expect(unfinished.eventTypes('reply')).toEqual([])
  const completed = await callCheckout('2025-11-25', { reply: { content: [] } }, true, options)
  expect(completed.eventTypes('reply')).toEqual(['transaction'])
})

it('leaves the result returned to the caller unchanged', async () => {
  const { results } = await callCheckout('2025-11-25', { reply: UNFINISHED[0]![1] }, false)
  const { _meta, ...rest } = results[0]!
  expect(_meta).toHaveProperty('atrib')
  expect(rest).toEqual({ inputRequests: INPUT_REQUESTS, content: [] })
})
