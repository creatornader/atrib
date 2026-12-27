// SPDX-License-Identifier: Apache-2.0

// Under MCP 2026-07-28 the client answers an input_required round itself and
// returns only the completed result. The proxy's client is pinned to that
// version here to check that the completed payment stays a transaction.

import { Client, InMemoryTransport } from '@modelcontextprotocol/client'
import { expect, it, vi } from 'vitest'
import { base64urlEncode } from '../src/base64url.js'
import { createAtribProxy } from '../src/proxy.js'

vi.mock('@modelcontextprotocol/client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@modelcontextprotocol/client')>()
  return {
    ...actual,
    Client: class extends actual.Client {
      constructor(
        info: ConstructorParameters<typeof actual.Client>[0],
        options?: ConstructorParameters<typeof actual.Client>[1],
      ) {
        super(
          info,
          info.name.startsWith('atrib-proxy:')
            ? { ...options, versionNegotiation: { mode: { pin: '2026-07-28' } } }
            : options,
        )
      }
    },
  }
})

it('signs a transaction when the client completes an input round itself', async () => {
  const [proxySide, upstreamSide] = InMemoryTransport.createLinkedPair()
  const cached = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
  const callReplies: Array<Record<string, unknown>> = [
    { resultType: 'input_required', requestState: 's1' },
    { resultType: 'complete', content: [{ type: 'text', text: 'paid' }] },
  ]
  const upstreamTurns: Array<() => void> = []
  upstreamSide.onmessage = (message) => {
    if (!('method' in message) || !('id' in message)) return
    const { id, method } = message
    const respond = (result: Record<string, unknown>) =>
      void upstreamSide.send({ jsonrpc: '2.0', id, result })
    if (method === 'server/discover') {
      respond({
        ...cached,
        supportedVersions: ['2026-07-28'],
        capabilities: { tools: {} },
        serverInfo: { name: 'raw-upstream', version: '1.0.0' },
      })
    } else if (method === 'tools/list') {
      respond({ ...cached, tools: [{ name: 'checkout', inputSchema: { type: 'object' } }] })
    } else if (method === 'tools/call') {
      // Answer from a later turn, as a network transport does.
      const reply = callReplies.shift()!
      upstreamTurns.push(() => respond(reply))
    }
  }
  const pump = setInterval(() => upstreamTurns.shift()?.(), 1)
  await upstreamSide.start()

  const eventTypes: string[] = []
  const proxy = await createAtribProxy({
    name: 'checkout-proxy',
    upstream: { type: 'inMemory', transport: proxySide },
    atrib: {
      creatorKey: base64urlEncode(new Uint8Array(32).fill(7)),
      serverUrl: 'https://proxy.example.com',
      logSubmission: 'disabled',
      transactionTools: ['checkout'],
      onRecord: (record) => {
        eventTypes.push(record.event_type)
      },
    },
  })
  const host = new Client({ name: 'host', version: '1.0.0' })
  const [hostSide, proxyHostSide] = InMemoryTransport.createLinkedPair()
  await proxy.server.connect(proxyHostSide)
  await host.connect(hostSide)
  try {
    const result = await host.callTool({ name: 'checkout', arguments: {} })
    expect(result.content).toEqual([{ type: 'text', text: 'paid' }])
    expect(callReplies).toEqual([])
    expect(eventTypes).toEqual(['https://atrib.dev/v1/types/transaction'])
  } finally {
    clearInterval(pump)
    await host.close()
    await proxy.close()
  }
})
