// The agent signs one transaction per payment, however often it is reported.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  base64urlEncode,
  encodeToken,
  genesisChainRoot,
  getPublicKey,
  signRecord,
  type AtribRecord,
} from '@atrib/mcp'
import { atrib } from '../src/middleware.js'
import { SeenPayments } from '../src/payment-identity.js'

const KEY = base64urlEncode(new Uint8Array(32).fill(42))
const TRANSACTION = 'https://atrib.dev/v1/types/transaction'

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

interface Step {
  body?: unknown
  headers?: Record<string, string>
  serverUrl?: string
  meta?: Record<string, unknown>
}

/** Feed responses to one session and return the transactions it signed. */
async function run(...steps: Step[]): Promise<AtribRecord[]> {
  const interceptor = atrib({ creatorKey: KEY, logEndpoint: 'http://localhost:1/v1/entries' })
  for (const { body = {}, headers, serverUrl, meta = {} } of steps) {
    interceptor.onAfterToolResponse('tool', body, meta, {
      ...(headers ? { headers } : {}),
      ...(serverUrl ? { serverUrl } : {}),
    })
  }
  await interceptor.flush()
  return submitted.filter((record) => record.event_type === TRANSACTION)
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url')
const x402 = (fields: Record<string, unknown>): Step => ({
  headers: { 'PAYMENT-RESPONSE': b64({ success: true, ...fields }) },
})
const mpp = (fields: Record<string, unknown>): Step => ({
  headers: { 'Payment-Receipt': b64({ status: 'success', method: 'tempo', ...fields }) },
})
const x402Task = (...receipts: Record<string, unknown>[]): Step => ({
  body: {
    kind: 'task',
    status: {
      message: {
        metadata: {
          'x402.payment.status': 'payment-completed',
          'x402.payment.receipts': receipts.map((r) => ({ success: true, ...r })),
        },
      },
    },
  },
})
const order = (n: number, permalink?: string) => ({
  id: `cs_${n}`,
  status: 'completed',
  order: { id: `ord_${n}`, ...(permalink ? { permalink_url: permalink } : {}) },
})
const paymentReceipt = (n: number) => ({
  status: 'Success',
  iss: 'example-pisp.com',
  iat: 1772020800,
  reference: `payment-mandate-hash-${n}`,
  payment_id: `pay_${n}`,
  psp_confirmation_id: `psp_${n}`,
  network_confirmation_id: `net_${n}`,
})
const checkoutReceipt = (n: number) => ({
  status: 'Success',
  iss: 'merchant.example',
  iat: 1772020800,
  reference: `checkout-mandate-hash-${n}`,
  order_id: `order_${n}`,
})
const jwt = (claims: unknown) => `${b64({ alg: 'ES256' })}.${b64(claims)}.signature`
const ap2Task = (...data: Record<string, unknown>[]): Step => ({
  body: { kind: 'task', artifacts: data.map((d) => ({ parts: [{ kind: 'data', data: d }] })) },
})
const P = (n: number) => ({ 'ap2.PaymentReceipt': paymentReceipt(n) })
const C = (n: number) => ({ 'ap2.CheckoutReceipt': checkoutReceipt(n) })

const SHOP = 'https://shop.example/orders/1'
const webhook = (data: Record<string, unknown>): Step => ({
  body: { type: 'order_update', data: { type: 'order', status: 'completed', ...data } },
})

const mppMcp = (timestamp: string, fields: Record<string, unknown> = {}): Step => ({
  body: {
    _meta: {
      'org.paymentauth/receipt': {
        status: 'success',
        method: 'tempo',
        intent: 'session',
        reference: 'ch',
        challengeId: 'c',
        timestamp,
        ...fields,
      },
    },
  },
})
const T1 = '2026-09-02T12:00:15Z'
const T2 = '2026-09-02T12:00:20Z'
const checkout = (id: string, permalink?: string) => ({ ...order(1, permalink), id })

describe('a repeated payment signs one transaction', () => {
  const tx = { network: 'eip155:8453', transaction: '0xabc' }
  it.each<[string, Step[]]>([
    ['a polled a2a-x402 task', [x402Task(tx), x402Task(tx), x402Task(tx)]],
    ['one x402 settlement over HTTP and A2A', [x402(tx), x402Task(tx)]],
    ['a retried x402 request', [x402(tx), x402({ ...tx, payer: '0x1' })]],
    [
      'an ACP completion, then its order webhooks',
      [
        { body: order(1, SHOP) },
        webhook({ id: 'ord_1', permalink_url: SHOP }),
        webhook({ id: 'ord_1', permalink_url: SHOP, adjustments: [{ type: 'refund' }] }),
      ],
    ],
    [
      'an ACP completion and a webhook that shares only the checkout id',
      [
        { body: order(1), serverUrl: 'https://shop.example/mcp' },
        { ...webhook({ id: 'x', checkout_session_id: 'cs_1' }), serverUrl: 'https://shop.example' },
      ],
    ],
    [
      'a polled UCP checkout',
      [1, 2].map(() => ({ body: { ...order(1, SHOP), ucp: { version: '2026-08-25' } } })),
    ],
    ['an MPP receipt', [mpp({ reference: '0x1' }), mpp({ reference: '0x1' })]],
    [
      'an AP2 payment receipt, decoded and as a JWT',
      [ap2Task(P(1)), { body: { status: 'success', payment_receipt: jwt(paymentReceipt(1)) } }],
    ],
    ['an AP2 checkout receipt, then its payment receipt', [ap2Task(C(1)), ap2Task(C(1), P(1))]],
    ['an AP2 payment, then its checkout receipt', [ap2Task(C(1), P(1)), ap2Task(C(1))]],
    [
      'an AP2 payment, then both receipts, then the checkout receipt',
      [ap2Task(P(1)), ap2Task(P(1), C(1)), ap2Task(C(1))],
    ],
    [
      'an ACP order webhook with no checkout id, then its completion',
      [webhook({ id: 'ord_1', permalink_url: SHOP }), { body: order(1, SHOP) }],
    ],
    [
      'an MPP session receipt with the same totals',
      [mppMcp(T1, { spent: '100' }), mppMcp(T1, { spent: '100' })],
    ],
    [
      'an MPP session total reported as a string, then as a number',
      [mppMcp(T1, { spent: '100' }), mppMcp(T1, { spent: 100 })],
    ],
  ])('%s', async (_name, steps) => {
    expect(await run(...steps)).toHaveLength(1)
  })
})

describe('different payments are kept apart', () => {
  const session = { reference: 'channel-1', channelId: 'channel-1' }
  it.each<[string, Step[]]>([
    [
      'two x402 transactions',
      [
        x402({ network: 'eip155:8453', transaction: '0x1' }),
        x402({ network: 'eip155:8453', transaction: '0x2' }),
      ],
    ],
    [
      'one transaction id on two networks',
      [
        x402({ network: 'eip155:1', transaction: '0x1' }),
        x402({ network: 'eip155:8453', transaction: '0x1' }),
      ],
    ],
    [
      'x402 settlements with an empty transaction',
      [1, 2].map(() => x402({ transaction: '', network: 'base' })),
    ],
    ['x402 settlements with no network', [1, 2].map(() => x402({ transaction: '0x1' }))],
    [
      'x402 headers that do not decode',
      [1, 2].map(() => ({ headers: { 'PAYMENT-RESPONSE': '?' } })),
    ],
    [
      'a second settlement added to an a2a-x402 task',
      [
        x402Task({ network: 'base', transaction: '0x1' }),
        x402Task({ network: 'base', transaction: '0x1' }, { network: 'base', transaction: '0x2' }),
      ],
    ],
    ['two MPP references', [mpp({ reference: '0x1' }), mpp({ reference: '0x2' })]],
    ['MPP receipts with no reference', [mpp({}), mpp({})]],
    ['MPP session receipts with no challengeId', [mpp(session), mpp(session)]],
    [
      'MPP session receipts with different challenges',
      [mpp({ ...session, challengeId: 'a' }), mpp({ ...session, challengeId: 'b' })],
    ],
    [
      'MPP session receipts whose running total moved',
      [
        mpp({ ...session, challengeId: 'a', acceptedCumulative: '10' }),
        mpp({ ...session, challengeId: 'a', acceptedCumulative: '20' }),
      ],
    ],
    [
      'one order id at two merchants behind one server',
      [
        {
          body: { ...order(1, 'https://a.example/o/1'), id: 'cs_a' },
          serverUrl: 'https://agg.example',
        },
        {
          body: { ...order(1, 'https://b.example/o/1'), id: 'cs_b' },
          serverUrl: 'https://agg.example',
        },
      ],
    ],
    ['orders with no known merchant', [{ body: order(1) }, { body: order(1) }]],
    [
      'one order id at two merchants on one permalink host',
      [
        { body: checkout('cs_a', 'https://m.example/a/1') },
        { body: checkout('cs_b', 'https://m.example/b/1') },
      ],
    ],
    [
      'one order id at two merchants behind one gateway',
      ['cs_a', 'cs_b'].map((id) => ({ body: checkout(id), serverUrl: 'https://agg.example' })),
    ],
    ['two AP2 payments for one order', [ap2Task(P(1), C(1)), ap2Task(P(2), C(1))]],
    [
      'an AP2 checkout receipt, its payment, then a second payment for that order',
      [ap2Task(C(1)), ap2Task(P(1), C(1)), ap2Task(P(2), C(1)), ap2Task(C(1))],
    ],
    [
      'MPP session receipts whose spend moved',
      [mppMcp(T1, { spent: '100' }), mppMcp(T2, { spent: '200' })],
    ],
    [
      'MPP session receipts whose spend moved under one accepted total',
      [
        mppMcp(T1, { acceptedCumulative: '500', spent: '100' }),
        mppMcp(T2, { acceptedCumulative: '500', spent: '200' }),
      ],
    ],
    ['MPP session receipts with no running total', [mppMcp(T1), mppMcp(T2)]],
    [
      'MPP session receipts whose totals are not strings or numbers',
      [mppMcp(T1, { acceptedCumulative: 10n }), mppMcp(T2, { acceptedCumulative: 20n })],
    ],
    [
      'MPP receipts whose challengeId is not a string',
      [[1], [2]].map((challengeId) => mpp({ reference: 'r', challengeId })),
    ],
    ['an AP2 payment and a checkout receipt that arrive apart', [ap2Task(P(1)), ap2Task(C(1))]],
    ['two AP2 payments', [ap2Task(P(1)), ap2Task(P(1), P(2))]],
    [
      'AP2 payments that differ only by issuer',
      [
        ap2Task(P(1)),
        ap2Task({ 'ap2.PaymentReceipt': { ...paymentReceipt(1), iss: 'other-pisp.com' } }),
      ],
    ],
    [
      'AP2 receipt JWTs with no issuer',
      [1, 2].map(() => ({
        body: { status: 'success', payment_receipt: jwt({ payment_id: 'p' }) },
      })),
    ],
  ])('%s', async (_name, steps) => {
    expect(await run(...steps)).toHaveLength(2)
  })

  it('signs each payment of one response with its own content_id', async () => {
    const records = await run(ap2Task(P(1), C(1), P(2), C(2)))
    expect(new Set(records.map((r) => r.content_id)).size).toBe(2)
    expect(records).toHaveLength(2)
  })

  it('does not count one receipt twice when a tool result repeats it', async () => {
    const body = { status: 'success', payment_receipt: jwt({ payment_id: 'p' }) }
    expect(await run({ body: { ...body, structuredContent: body } })).toHaveLength(1)
  })
})

describe('payment memory', () => {
  it('remembers a payment the merchant recorded', async () => {
    const seed = new Uint8Array(32).fill(1)
    const context = '4bf92f3577b34da6a3ce929d0e0e4736'
    const token = encodeToken(
      await signRecord(
        {
          spec_version: 'atrib/1.0',
          content_id: `sha256:${'0'.repeat(64)}`,
          creator_key: base64urlEncode(await getPublicKey(seed)),
          chain_root: genesisChainRoot(context),
          event_type: TRANSACTION,
          context_id: context,
          timestamp: 1743850000000,
          signature: '',
        } as AtribRecord,
        seed,
      ),
    )
    const body = order(1, SHOP)
    expect(await run({ body, meta: { atrib: token } }, { body })).toHaveLength(0)
  })

  it('does not carry over to another session', async () => {
    await run({ body: order(1, SHOP) })
    expect(await run({ body: order(1, SHOP) })).toHaveLength(2)
  })

  it('is bounded and forgets the payment seen longest ago', () => {
    const seen = new SeenPayments(2)
    const payment = (key: string) => ({ contentId: null, id: key, orderKeys: [] })
    expect(seen.add(payment('a'))).toBe(true)
    expect(seen.add(payment('b'))).toBe(true)
    expect(seen.add(payment('a'))).toBe(false)
    expect(seen.add(payment('c'))).toBe(true)
    expect(seen.add(payment('a'))).toBe(false)
    expect(seen.add(payment('b'))).toBe(true)
  })

  it('forgets a payment whose record was not signed', () => {
    const seen = new SeenPayments()
    const payment = { contentId: null, id: 'a', orderKeys: ['order'] }
    seen.add(payment)
    seen.forget(payment)
    expect(seen.add(payment)).toBe(true)
  })

  it('forgets the payment that was skipped as a repeat of an unsigned order', () => {
    const seen = new SeenPayments()
    const orderOnly = { contentId: null, id: null, orderKeys: ['order'] }
    const payment = { contentId: null, id: 'a', orderKeys: ['order'] }
    expect(seen.add(orderOnly)).toBe(true)
    expect(seen.add(payment)).toBe(false)
    seen.forget(orderOnly)
    expect(seen.add(payment)).toBe(true)
  })

  it('keeps an order known when a second payment for it was not signed', () => {
    const seen = new SeenPayments()
    const payment = (id: string) => ({ contentId: null, id, orderKeys: ['order'] })
    expect(seen.add(payment('a'))).toBe(true)
    expect(seen.add(payment('b'))).toBe(true)
    seen.forget(payment('b'))
    expect(seen.add({ contentId: null, id: null, orderKeys: ['order'] })).toBe(false)
    expect(seen.add(payment('b'))).toBe(true)
  })
})
