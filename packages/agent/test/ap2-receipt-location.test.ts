// An AP2 receipt counts only at a named place in the response.
import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'

const b64 = (value: string): string => Buffer.from(value).toString('base64url')
const jwt = `${b64('{"alg":"ES256"}')}.${b64('{"status":"Success"}')}.signature`

const paymentReceipt = {
  status: 'Success',
  iss: 'example-pisp.com',
  iat: 1772020800,
  reference: 'closed-payment-mandate-hash',
  payment_id: 'pay_123',
  psp_confirmation_id: 'psp_123',
  network_confirmation_id: 'net_123',
}
const checkoutReceipt = {
  status: 'Success',
  iss: 'merchant.example',
  iat: 1772020800,
  reference: 'closed-checkout-mandate-hash',
  order_id: 'order_123',
}
const artifact = (data: Record<string, unknown>) => ({ parts: [{ kind: 'data', data }] })

describe('AP2 receipt location', () => {
  it.each([
    ['a refund', { status: 'refunded', refund_id: 're_1', original_payment: paymentReceipt }],
    [
      'a refund that keeps the receipt field name',
      { status: 'refunded', original: { payment_receipt: paymentReceipt } },
    ],
    [
      'an order history',
      { orders: [{ status: 'success', payment_receipt: jwt }, { checkout_receipt: jwt }] },
    ],
    [
      'an order history in structuredContent',
      { structuredContent: { orders: [{ 'ap2.CheckoutReceipt': checkoutReceipt }] } },
    ],
    [
      'an A2A task history',
      { kind: 'task', history: [artifact({ 'ap2.PaymentReceipt': paymentReceipt })] },
    ],
    [
      'a value nested in an artifact data part',
      { artifacts: [artifact({ refund: { 'ap2.PaymentReceipt': paymentReceipt } })] },
    ],
    ['a receipt with no named field', paymentReceipt],
    ['a refund, in the named field', { status: 'refunded', payment_receipt: paymentReceipt }],
    [
      'a refund, in the named field of structuredContent',
      { structuredContent: { status: 'refunded', checkout_receipt: checkoutReceipt } },
    ],
    [
      'an artifact data part that says it is a refund',
      { artifacts: [artifact({ status: 'refunded', 'ap2.PaymentReceipt': paymentReceipt })] },
    ],
  ])('does not detect a receipt quoted in %s', (_name, response) => {
    expect(detectTransaction('order_tool', response).detected).toBe(false)
  })

  it.each([
    ['payment_receipt at the root', { payment_receipt: paymentReceipt }],
    ['a decoded receipt beside success', { status: 'success', payment_receipt: paymentReceipt }],
    ['checkout_receipt at the root', { checkout_receipt: checkoutReceipt }],
    [
      'a receipt JWT in structuredContent',
      { content: [], structuredContent: { status: 'success', payment_receipt: jwt } },
    ],
    [
      'ap2.CheckoutReceipt in a later artifact',
      { artifacts: [{ parts: [] }, artifact({ 'ap2.CheckoutReceipt': checkoutReceipt })] },
    ],
    ['a data part payload returned directly', { 'ap2.PaymentReceipt': paymentReceipt }],
  ])('detects %s', (_name, response) => {
    expect(detectTransaction('pay', response)).toMatchObject({ detected: true, protocol: 'AP2' })
  })

  it('detects a receipt artifact after a long task history', () => {
    const response = {
      kind: 'task',
      history: Array.from({ length: 200 }, (_, i) => ({
        role: 'user',
        parts: [{ kind: 'text', text: `message ${i}` }],
      })),
      artifacts: [
        ...Array.from({ length: 200 }, () => ({ parts: [{ kind: 'text', text: 'progress' }] })),
        artifact({ 'ap2.PaymentReceipt': paymentReceipt }),
      ],
    }
    expect(detectTransaction('pay', response)).toMatchObject({ detected: true, protocol: 'AP2' })
  })

  it.each([
    [{ artifacts: null }],
    [{ artifacts: [null, 'x', { parts: 'x' }, { parts: [null, { data: null }] }] }],
    [{ structuredContent: [] }],
  ])('ignores a malformed container', (response) => {
    expect(detectTransaction('pay', response).detected).toBe(false)
  })
})
