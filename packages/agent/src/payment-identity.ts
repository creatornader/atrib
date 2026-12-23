// SPDX-License-Identifier: Apache-2.0

/**
 * Payment identity: which payments a detected response reports, and whether
 * this session already recorded them (payments profile §3, "One transaction
 * per payment").
 *
 * Protocols repeat a completion signal: a task is polled, an order webhook
 * follows the completion response, a retry returns the original result. Each
 * payment is known by the ids its protocol gives it. A payment with no usable
 * id is never treated as a repeat, because dropping a real payment is worse
 * than recording one twice.
 */

import {
  a2aX402ContentId,
  completedAp2Receipts,
  decodeReceiptHeader,
  findMppMcpReceipt,
  findX402McpReceipt,
  isNonEmptyString,
  isRecord,
  paymentHeaders,
  sha256Utf8,
} from './transaction.js'
import type { Ap2Receipt, TransactionDetection } from './transaction.js'

/** One payment reported by a response. */
export interface ObservedPayment {
  /** content_id from the receipt, or null for the generic §3 derivation. */
  contentId: string | null
  /** Hashed id of the payment or checkout itself, or null when it has none. */
  id: string | null
  /**
   * Hashed ids of the order it pays for. One order can have several payments,
   * and two merchants can use one order id, so an order key marks a repeat
   * only when the two reports do not have different ids of their own.
   */
  orderKeys: string[]
}

/** Hash an identity, or null when any part is missing or empty. */
function identityKey(...parts: unknown[]): string | null {
  return parts.every(isNonEmptyString) ? sha256Utf8(JSON.stringify(parts)) : null
}

function presentKeys(key: string | null): string[] {
  return key === null ? [] : [key]
}

function urlHost(value: unknown): string | null {
  if (!isNonEmptyString(value)) return null
  try {
    return new URL(value).host.toLowerCase() || null
  } catch {
    return null
  }
}

type PaymentIdentity = Pick<ObservedPayment, 'id' | 'orderKeys'>

/** ACP / UCP: merchant plus checkout id, and merchant plus order id. */
function checkoutIdentity(
  response: Record<string, unknown>,
  serverUrl: string | undefined,
): PaymentIdentity {
  const completion = isRecord(response['order']) ? response['order'] : null
  const order = completion ?? response['data']
  if (!isRecord(order)) return { id: null, orderKeys: [] }
  const merchant = urlHost(order['permalink_url']) ?? urlHost(serverUrl)
  const checkoutId =
    (completion && response['id']) || order['checkout_session_id'] || order['checkout_id']
  return {
    id: identityKey('checkout', merchant, 'checkout', checkoutId),
    orderKeys: presentKeys(identityKey('checkout', merchant, 'order', order['id'])),
  }
}

/** x402 and a2a-x402 settle the same way, so they share an id. */
function x402Id(receipt: Record<string, unknown> | null): string | null {
  return identityKey('x402', receipt?.['network'], receipt?.['transaction'])
}

/** The receipt that made the response an x402 detection. */
function x402Receipt(
  header: string | undefined,
  response: Record<string, unknown>,
): Record<string, unknown> | null {
  const receipt = decodeReceiptHeader(header)
  return receipt && receipt['success'] !== false ? receipt : findX402McpReceipt(response)
}

/** True for a running total that can be compared with another receipt's. */
function isRunningTotal(value: unknown): value is string | number {
  return isNonEmptyString(value) || (typeof value === 'number' && Number.isFinite(value))
}

/**
 * MPP: method plus reference, plus challengeId when present. In a session
 * receipt the reference names the channel, which many payments share, so it
 * also needs the challengeId and a running total. Either total moving is a new
 * payment: several charges can be made under one accepted voucher.
 */
function mppId(receipt: Record<string, unknown> | null): string | null {
  if (!receipt) return null
  const { method, reference } = receipt
  const challengeId = receipt['challengeId'] || null
  // A malformed challengeId can't tell two payments apart, so it gives no id.
  if (challengeId !== null && !isNonEmptyString(challengeId)) return null
  const totals = [receipt['acceptedCumulative'] ?? null, receipt['spent'] ?? null]
  const reported = totals.filter((total) => total !== null)
  const isSession =
    receipt['intent'] === 'session' || receipt['channelId'] !== undefined || reported.length > 0
  if (isSession) {
    if (challengeId === null) return null
    if (reported.length === 0 || !reported.every(isRunningTotal)) return null
  }
  return identityKey(
    'MPP',
    method,
    reference,
    JSON.stringify([
      challengeId,
      ...totals.map((total) => (total === null ? null : String(total))),
    ]),
  )
}

/** AP2: issuer plus payment id. An order id only links receipts together. */
function ap2Identity(receipt: Ap2Receipt): PaymentIdentity {
  const { iss, payment_id: paymentId, order_id: orderId } = receipt.claims ?? {}
  const id = receipt.kind === 'payment' ? identityKey('AP2', iss, 'payment', paymentId) : null
  return {
    id,
    orderKeys: id === null ? presentKeys(identityKey('AP2', iss, 'order', orderId)) : [],
  }
}

/**
 * Drop repeats inside one response. Reports with no usable id cannot be told
 * apart, so together they count as one.
 */
function distinctPayments(reports: ObservedPayment[]): ObservedPayment[] {
  const byKey = new Map<string, ObservedPayment>()
  for (const report of reports) {
    const key = report.id ?? report.orderKeys[0] ?? ''
    if (!byKey.has(key)) byKey.set(key, report)
  }
  return [...byKey.values()]
}

function ap2Payments(response: Record<string, unknown>): ObservedPayment[] {
  const receipts = completedAp2Receipts(response)
  const ofKind = (kind: Ap2Receipt['kind']): ObservedPayment[] =>
    distinctPayments(
      receipts
        .filter((receipt) => receipt.kind === kind)
        .map((receipt) => ({ contentId: receipt.contentId, ...ap2Identity(receipt) })),
    )
  const payments = ofKind('payment')
  const checkouts = ofKind('checkout')
  if (payments.length === 0) return checkouts
  // One payment beside one checkout is one purchase, so either receipt seen
  // again later is a repeat. With more of either there is no way to pair them.
  if (payments.length === 1 && checkouts.length === 1) {
    payments[0]!.orderKeys.push(...checkouts[0]!.orderKeys)
  }
  return payments
}

function a2aX402Payments(response: Record<string, unknown>): ObservedPayment[] {
  const status = response['status']
  const message = isRecord(status) ? status['message'] : undefined
  const metadata = isRecord(message) ? message['metadata'] : undefined
  const receipts = isRecord(metadata) ? metadata['x402.payment.receipts'] : undefined
  if (!Array.isArray(receipts)) return []
  return distinctPayments(
    receipts
      .filter((receipt): receipt is Record<string, unknown> => isRecord(receipt))
      .filter((receipt) => receipt['success'] === true)
      .map((receipt) => ({
        contentId: a2aX402ContentId([receipt]),
        id: x402Id(receipt),
        orderKeys: [],
      })),
  )
}

/** The payments a detected response reports. Always at least one. */
export function paymentsInResponse(
  detection: TransactionDetection,
  response: unknown,
  headers: Record<string, string | undefined> | undefined,
  serverUrl: string | undefined,
): ObservedPayment[] {
  const body = isRecord(response) ? response : {}
  const header = paymentHeaders(headers)
  let payments: ObservedPayment[] = []
  switch (detection.protocol) {
    case 'ACP':
    case 'UCP':
      payments = [{ contentId: null, ...checkoutIdentity(body, serverUrl) }]
      break
    case 'x402':
      payments = [{ contentId: null, id: x402Id(x402Receipt(header.x402, body)), orderKeys: [] }]
      break
    case 'MPP': {
      const receipt = header.mpp ? decodeReceiptHeader(header.mpp) : findMppMcpReceipt(body)
      payments = [{ contentId: null, id: mppId(receipt), orderKeys: [] }]
      break
    }
    case 'AP2':
      payments = ap2Payments(body)
      break
    case 'a2a-x402':
      payments = a2aX402Payments(body)
      break
  }
  if (payments.length > 1) return payments
  // A single payment keeps the content_id its detector chose.
  const { id = null, orderKeys = [] } = payments[0] ?? {}
  return [{ contentId: detection.contentId, id, orderKeys }]
}

/** How many identity keys one session keeps. A payment has one to three. */
export const SEEN_PAYMENT_KEY_LIMIT = 4096

/** The payments a session has recorded, oldest forgotten first. */
export class SeenPayments {
  /**
   * Every key seen, with the payment id it stands for: itself for a payment
   * id, and for an order key the first payment id reported with it, or null
   * while none has been.
   */
  private readonly keys = new Map<string, string | null>()

  constructor(private readonly limit = SEEN_PAYMENT_KEY_LIMIT) {}

  /** Remember a payment. Returns true when it had not been seen before. */
  add({ id, orderKeys }: ObservedPayment): boolean {
    const isNew = !(
      (id !== null && this.keys.has(id)) ||
      orderKeys.some((key) => this.isSameOrderPayment(key, id))
    )
    if (id !== null) this.remember(id, id)
    for (const key of orderKeys) this.remember(key, this.keys.get(key) ?? id)
    for (const oldest of this.keys.keys()) {
      if (this.keys.size <= this.limit) break
      this.keys.delete(oldest)
    }
    return isNew
  }

  /** Forget a payment whose record was not signed, so a repeat can retry. */
  forget({ id, orderKeys }: ObservedPayment): void {
    if (id !== null) this.keys.delete(id)
    for (const key of orderKeys) {
      const owner = this.keys.get(key) ?? null
      // Another payment recorded this order first, so the order stays known.
      if (id !== null && owner !== null && owner !== id) continue
      this.keys.delete(key)
      // A payment id that joined this order was skipped as its repeat.
      if (owner !== null) this.keys.delete(owner)
    }
  }

  /** An order seen before, unless both reports name a different payment. */
  private isSameOrderPayment(orderKey: string, id: string | null): boolean {
    const owner = this.keys.get(orderKey)
    return owner !== undefined && (id === null || owner === null || owner === id)
  }

  /**
   * Store a key at the end, so a payment still being polled is not the next
   * one forgotten.
   */
  private remember(key: string, id: string | null): void {
    this.keys.delete(key)
    this.keys.set(key, id)
  }
}
