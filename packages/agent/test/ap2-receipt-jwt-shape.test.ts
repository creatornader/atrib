// An AP2 receipt envelope counts only when its receipt field is a compact JWS.
import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'

const b64 = (value: string): string => Buffer.from(value).toString('base64url')
const jwt = `${b64(JSON.stringify({ alg: 'ES256', typ: 'JWT' }))}.${b64('{"status":"Success"}')}.signature`

describe('AP2 receipt JWT shape', () => {
  it.each([
    ['a receipt URL', 'https://shop.example.com/receipts/881'],
    ['a file name', 'receipt.2026-12-23.pdf'],
    ['two dots', '..'],
    ['a version string', '1.2.3'],
    ['a header that is not JSON', `${b64('not json')}.${b64('{}')}.signature`],
    ['a header with no alg', `${b64('{"typ":"JWT"}')}.${b64('{}')}.signature`],
    ['a header that is a JSON array', `${b64('["alg"]')}.${b64('{}')}.signature`],
    ['an empty signature segment', `${b64('{"alg":"ES256"}')}.${b64('{}')}.`],
  ])('does not detect %s as a receipt', (_name, value) => {
    for (const field of ['payment_receipt', 'checkout_receipt']) {
      expect(
        detectTransaction('upload_expense_receipt', { status: 'success', [field]: value }).detected,
      ).toBe(false)
    }
  })

  it('still detects a compact JWS receipt', () => {
    expect(detectTransaction('pay', { status: 'success', payment_receipt: jwt })).toMatchObject({
      detected: true,
      protocol: 'AP2',
    })
    expect(detectTransaction('pay', { status: 'success', checkout_receipt: jwt })).toMatchObject({
      detected: true,
      protocol: 'AP2',
    })
  })
})
