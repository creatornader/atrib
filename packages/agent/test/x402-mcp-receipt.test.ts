// x402 over MCP carries its settlement in result._meta.
import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'
import { paymentsInResponse } from '../src/payment-identity.js'

const KEY = 'x402/payment-response'
const settled = { success: true, transaction: '0xabc', network: 'eip155:8453', payer: '0x1' }
const result = (receipt: unknown) => ({ content: [], _meta: { [KEY]: receipt } })
const header = (receipt: unknown) => ({
  'PAYMENT-RESPONSE': Buffer.from(JSON.stringify(receipt)).toString('base64'),
})
const keys = (response: unknown, headers?: Record<string, string>) =>
  paymentsInResponse(
    detectTransaction('paid', response, headers),
    response,
    headers,
    undefined,
  ).flatMap((payment) => payment.keys)

describe('x402 MCP receipt', () => {
  it('detects a successful settlement, bare or in its JSON-RPC envelope', () => {
    for (const response of [result(settled), { jsonrpc: '2.0', id: 1, result: result(settled) }]) {
      expect(detectTransaction('paid', response)).toMatchObject({
        detected: true,
        protocol: 'x402',
      })
    }
  })

  it.each([
    ['a failed settlement', result({ ...settled, success: false })],
    ['a value with no success field', result({ transaction: '0xabc' })],
    ['a value that is not an object', result('settled')],
    ['the same key outside _meta', { [KEY]: settled }],
  ])('does not detect %s', (_name, response) => {
    expect(detectTransaction('paid', response).detected).toBe(false)
  })

  it('has the same identity as the settlement header', () => {
    expect(keys(result(settled))).toHaveLength(1)
    expect(keys(result(settled))).toEqual(keys({}, header(settled)))
  })

  it('takes the identity from the receipt that succeeded', () => {
    const failed = header({ ...settled, success: false, transaction: '0xfailed' })
    expect(keys(result(settled), failed)).toEqual(keys(result(settled)))
  })
})
