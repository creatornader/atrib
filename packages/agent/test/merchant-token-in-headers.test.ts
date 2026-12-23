// The merchant's token can arrive in the HTTP response headers (§5.4.4), and
// then the merchant has already signed the transaction.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  base64urlEncode,
  canonicalRecord,
  encodeToken,
  genesisChainRoot,
  getPublicKey,
  hexEncode,
  sha256,
  signRecord,
  type AtribRecord,
} from '@atrib/mcp'
import { atrib } from '../src/middleware.js'

const MERCHANT = new Uint8Array(32).fill(3)
const CTX = '0123456789abcdef0123456789abcdef'

async function merchantRecord(timestamp: number): Promise<AtribRecord> {
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + '0'.repeat(64),
      creator_key: base64urlEncode(await getPublicKey(MERCHANT)),
      chain_root: genesisChainRoot(CTX),
      event_type: 'https://atrib.dev/v1/types/transaction',
      context_id: CTX,
      timestamp,
      signature: '',
    } as AtribRecord,
    MERCHANT,
  )
}
const chainRootOf = (record: AtribRecord): string =>
  `sha256:${hexEncode(sha256(canonicalRecord(record)))}`

const checkout = (id: string) => ({
  id: `cs_${id}`,
  status: 'completed',
  order: { id, permalink_url: `https://shop.example/orders/${id}` },
})

let submitted: AtribRecord[]
beforeEach(() => {
  submitted = []
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    if (init?.method === 'POST') submitted.push(JSON.parse(String(init.body)) as AtribRecord)
    return new Response(JSON.stringify({ log_index: 1 }), { status: 200 })
  })
})
afterEach(() => vi.restoreAllMocks())

const agent = () => atrib({ creatorKey: base64urlEncode(new Uint8Array(32).fill(4)) })

describe('merchant token in the response headers', () => {
  it.each<[string, (token: string) => Record<string, string>]>([
    ['tracestate', (token) => ({ tracestate: `other=1,atrib=${token}` })],
    ['Tracestate', (token) => ({ Tracestate: `atrib=${token}` })],
    ['X-atrib-Chain', (token) => ({ 'X-atrib-Chain': token })],
    ['x-atrib-chain', (token) => ({ 'x-atrib-chain': token })],
    [
      'X-atrib-Chain beside a tracestate with a malformed atrib entry',
      (token) => ({ tracestate: 'atrib=not-a-token', 'X-atrib-Chain': token }),
    ],
  ])('%s: signs nothing and chains to the merchant record', async (_name, headers) => {
    const record = await merchantRecord(1)
    const interceptor = agent()
    interceptor.onAfterToolResponse('checkout', checkout('1'), undefined, {
      headers: headers(encodeToken(record)),
    })
    await interceptor.flush()
    expect(submitted).toHaveLength(0)
    expect(interceptor.getGapNodes()).toHaveLength(0)

    interceptor.onAfterToolResponse('checkout', checkout('2'), undefined)
    await interceptor.flush()
    expect(submitted.map((r) => r.chain_root)).toEqual([chainRootOf(record)])
  })

  it('reads X-atrib-Chain in _meta in the spelling the spec uses', async () => {
    const interceptor = agent()
    interceptor.onAfterToolResponse('checkout', checkout('1'), {
      'X-atrib-Chain': encodeToken(await merchantRecord(1)),
    })
    await interceptor.flush()
    expect(submitted).toHaveLength(0)
  })

  it('prefers the _meta token to a header', async () => {
    const [inMeta, inHeader] = [await merchantRecord(1), await merchantRecord(2)]
    const interceptor = agent()
    interceptor.onAfterToolResponse(
      'search',
      {},
      { atrib: encodeToken(inMeta) },
      { headers: { tracestate: `atrib=${encodeToken(inHeader)}` } },
    )
    interceptor.onAfterToolResponse('checkout', checkout('1'), undefined)
    await interceptor.flush()
    expect(submitted.map((r) => r.chain_root)).toEqual([chainRootOf(inMeta)])
  })

  it('still signs when the headers carry no valid token', async () => {
    const interceptor = agent()
    interceptor.onAfterToolResponse('checkout', checkout('1'), undefined, {
      headers: { tracestate: 'other=1', 'X-atrib-Chain': 'nope' },
    })
    await interceptor.flush()
    expect(submitted).toHaveLength(1)
  })
})
