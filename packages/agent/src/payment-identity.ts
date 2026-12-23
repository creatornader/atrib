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
  /**
   * Hashed identity keys. Two reports that share a key are the same payment.
   * Empty when the response gives no usable id.
   */
  keys: string[]
}

/** Build a key, or no key when any part is missing or empty. */
function identityKeys(...parts: unknown[]): string[] {
  return parts.every(isNonEmptyString) ? [sha256Utf8(JSON.stringify(parts))] : []
}

function urlHost(value: unknown): string | null {
  if (!isNonEmptyString(value)) return null
  try {
    return new URL(value).host.toLowerCase() || null
  } catch {
    return null
  }
}

/** ACP / UCP: merchant plus checkout id, and merchant plus order id. */
function checkoutKeys(response: Record<string, unknown>, serverUrl: string | undefined): string[] {
  const completion = isRecord(response['order']) ? response['order'] : null
  const order = completion ?? response['data']
  if (!isRecord(order)) return []
  const merchant = urlHost(order['permalink_url']) ?? urlHost(serverUrl)
  const checkoutId =
    (completion && response['id']) || order['checkout_session_id'] || order['checkout_id']
  return [
    ...identityKeys('checkout', merchant, 'checkout', checkoutId),
    ...identityKeys('checkout', merchant, 'order', order['id']),
  ]
}

/** x402 and a2a-x402 settle the same way, so they share a key. */
function x402Keys(receipt: Record<string, unknown> | null): string[] {
  return identityKeys('x402', receipt?.['network'], receipt?.['transaction'])
}

/** The receipt that made the response an x402 detection. */
function x402Receipt(
  header: string | undefined,
  response: Record<string, unknown>,
): Record<string, unknown> | null {
  const receipt = decodeReceiptHeader(header)
  return receipt && receipt['success'] !== false ? receipt : findX402McpReceipt(response)
}

/**
 * MPP: method plus reference, plus challengeId when present. In a session
 * receipt the reference names the channel, which many payments share, so it
 * also needs the challengeId, and the running total tells payments apart.
 */
function mppKeys(receipt: Record<string, unknown> | null): string[] {
  if (!receipt) return []
  const { method, reference, challengeId, acceptedCumulative } = receipt
  const isSession =
    receipt['intent'] === 'session' ||
    ['channelId', 'acceptedCumulative', 'spent'].some((field) => receipt[field] !== undefined)
  if (isSession && !isNonEmptyString(challengeId)) return []
  const qualifiers = JSON.stringify([challengeId || null, acceptedCumulative ?? null])
  return identityKeys('MPP', method, reference, qualifiers)
}

function ap2Keys(receipt: Ap2Receipt): string[] {
  const { iss, payment_id: paymentId, order_id: orderId } = receipt.claims ?? {}
  const byPayment = receipt.kind === 'payment' ? identityKeys('AP2', iss, 'payment', paymentId) : []
  return byPayment.length > 0 ? byPayment : identityKeys('AP2', iss, 'order', orderId)
}

/**
 * Drop repeats inside one response. Reports with no usable id cannot be told
 * apart, so together they count as one.
 */
function distinctPayments(reports: ObservedPayment[]): ObservedPayment[] {
  const byKey = new Map<string, ObservedPayment>()
  for (const report of reports) {
    const key = report.keys[0] ?? ''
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
        .map((receipt) => ({ contentId: receipt.contentId, keys: ap2Keys(receipt) })),
    )
  const payments = ofKind('payment')
  const checkouts = ofKind('checkout')
  if (payments.length === 0) return checkouts
  // One payment beside one checkout is one purchase, so either receipt seen
  // again later is a repeat. With more of either there is no way to pair them.
  if (payments.length === 1 && checkouts.length === 1) {
    payments[0]!.keys.push(...checkouts[0]!.keys)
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
      .map((receipt) => ({ contentId: a2aX402ContentId([receipt]), keys: x402Keys(receipt) })),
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
      payments = [{ contentId: null, keys: checkoutKeys(body, serverUrl) }]
      break
    case 'x402':
      payments = [{ contentId: null, keys: x402Keys(x402Receipt(header.x402, body)) }]
      break
    case 'MPP': {
      const receipt = header.mpp ? decodeReceiptHeader(header.mpp) : findMppMcpReceipt(body)
      payments = [{ contentId: null, keys: mppKeys(receipt) }]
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
  return [{ contentId: detection.contentId, keys: payments[0]?.keys ?? [] }]
}

/** How many identity keys one session keeps. A payment has one to three. */
export const SEEN_PAYMENT_KEY_LIMIT = 4096

/** The payments a session has recorded, oldest forgotten first. */
export class SeenPayments {
  private readonly keys = new Set<string>()

  constructor(private readonly limit = SEEN_PAYMENT_KEY_LIMIT) {}

  /** Remember a payment. Returns true when it had not been seen before. */
  add(payment: ObservedPayment): boolean {
    const isNew = !payment.keys.some((key) => this.keys.has(key))
    for (const key of payment.keys) {
      // Re-adding moves the key to the end, so a payment still being polled
      // is not the next one forgotten.
      this.keys.delete(key)
      this.keys.add(key)
    }
    for (const oldest of this.keys) {
      if (this.keys.size <= this.limit) break
      this.keys.delete(oldest)
    }
    return isNew
  }

  /** Forget a payment whose record was not signed, so a repeat can retry. */
  forget(payment: ObservedPayment): void {
    for (const key of payment.keys) this.keys.delete(key)
  }
}
