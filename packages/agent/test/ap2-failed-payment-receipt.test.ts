// A failed AP2 payment receipt cancels detection for the payment it is about.
import { describe, it, expect } from 'vitest'
import { detectTransaction } from '../src/transaction.js'

const b64 = (value: string): string => Buffer.from(value).toString('base64url')
const jwt = (claims: Record<string, unknown>) =>
  `${b64('{"alg":"ES256"}')}.${b64(JSON.stringify(claims))}.signature`

const paid = {
  status: 'Success',
  iss: 'example-pisp.com',
  iat: 1772020800,
  reference: 'closed-payment-mandate-hash',
  payment_id: 'pay_123',
  psp_confirmation_id: 'psp_123',
  network_confirmation_id: 'net_123',
}
const declined = {
  status: 'Error',
  iss: 'example-pisp.com',
  iat: 1772020801,
  reference: 'closed-payment-mandate-hash',
  payment_id: 'pay_123',
  error: 'payment_declined',
  error_description: 'Card declined.',
}
const checkout = {
  status: 'Success',
  iss: 'merchant.example',
  iat: 1772020800,
  reference: 'closed-checkout-mandate-hash',
  order_id: 'order_123',
}
const artifact = (data: Record<string, unknown>) => ({ parts: [{ kind: 'data', data }] })
const task = (...data: Record<string, unknown>[]) => ({
  kind: 'task',
  artifacts: data.map(artifact),
})
const detected = (response: unknown) => detectTransaction('pay', response).detected

describe('failed AP2 payment receipt', () => {
  it('cancels a successful checkout receipt in the same response, in either order', () => {
    const c = { 'ap2.CheckoutReceipt': checkout }
    const p = { 'ap2.PaymentReceipt': declined }
    expect(detected(task(c, p))).toBe(false)
    expect(detected(task(p, c))).toBe(false)
    expect(detected(task({ ...c, ...p }))).toBe(false)
  })

  it('cancels a checkout receipt when the receipts are JWTs in a success envelope', () => {
    expect(
      detected({
        status: 'success',
        checkout_receipt: jwt(checkout),
        payment_receipt: jwt(declined),
      }),
    ).toBe(false)
  })

  it('does not detect a JWT whose own payload says the payment or checkout failed', () => {
    expect(detected({ status: 'success', payment_receipt: jwt(declined) })).toBe(false)
    expect(
      detected({ status: 'success', checkout_receipt: jwt({ ...checkout, status: 'Error' }) }),
    ).toBe(false)
  })

  it('still detects a receipt JWT whose payload does not decode', () => {
    const opaque = `${b64('{"alg":"ES256"}')}.${b64('not json')}.signature`
    expect(detected({ status: 'success', payment_receipt: opaque })).toBe(true)
  })

  it('cancels an earlier success for the same payment', () => {
    expect(detected(task({ 'ap2.PaymentReceipt': paid }, { 'ap2.PaymentReceipt': declined }))).toBe(
      false,
    )
  })

  it('does not cancel a later success for the same payment', () => {
    const later = { ...paid, iat: declined.iat + 60 }
    expect(
      detected(task({ 'ap2.PaymentReceipt': declined }, { 'ap2.PaymentReceipt': later })),
    ).toBe(true)
  })

  it('does not cancel a success for another payment, or its checkout', () => {
    const other = { ...paid, payment_id: 'pay_124' }
    const result = detectTransaction(
      'pay',
      task(
        { 'ap2.PaymentReceipt': declined },
        { 'ap2.CheckoutReceipt': checkout },
        { 'ap2.PaymentReceipt': other },
      ),
    )
    expect(result).toEqual(detectTransaction('pay', task({ 'ap2.PaymentReceipt': other })))
    expect(result.detected).toBe(true)
  })

  it('does not reach back from a failed attempt in the task history', () => {
    expect(
      detected({
        ...task({ 'ap2.CheckoutReceipt': checkout }),
        history: [artifact({ 'ap2.PaymentReceipt': declined })],
      }),
    ).toBe(true)
  })

  it('leaves a checkout receipt on its own detected', () => {
    expect(detected(task({ 'ap2.CheckoutReceipt': checkout }))).toBe(true)
  })

  it('does not let a failed checkout receipt cancel a successful payment', () => {
    const failedCheckout = { ...checkout, status: 'Error', error: 'x', error_description: 'x' }
    expect(
      detected(task({ 'ap2.CheckoutReceipt': failedCheckout }, { 'ap2.PaymentReceipt': paid })),
    ).toBe(true)
  })
})
