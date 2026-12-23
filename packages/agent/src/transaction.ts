// SPDX-License-Identifier: Apache-2.0

/**
 * Transaction detection (§5.4.5).
 *
 * Detects transaction events from response shapes for ACP, UCP, x402, MPP,
 * AP2, and the a2a-x402 extension. A caller may still provide a custom
 * heuristic detector, but the default detector requires published completion
 * evidence.
 *
 * Protocol shape sources (verified 2026-09-02 against current upstream sources):
 * - ACP: github.com/agentic-commerce-protocol/agentic-commerce-protocol
 *        rfcs/rfc.agentic_checkout.md
 * - UCP: github.com/Universal-Commerce-Protocol/ucp
 *        v2026-08-25 checkout response and schema
 * - AP2: github.com/google-agentic-commerce/AP2 (v0.2). Current AP2 uses
 *        SD-JWT Mandates for authorization and signed CheckoutReceipt /
 *        PaymentReceipt JWTs for acceptance. Detection fires on successful
 *        receipt shapes, not mandate-only payloads. Mandates, including the
 *        legacy v0.1 A2A DataPart form, are authorization inputs and never
 *        completion signals.
 * - a2a-x402: github.com/google-agentic-commerce/a2a-x402. extension that
 *        layers x402 crypto payments over A2A. Detection signal is
 *        `status.message.metadata["x402.payment.status"] === "payment-completed"`
 *        with at least one `success: true` entry in
 *        `status.message.metadata["x402.payment.receipts"]`. Both shapes are
 *        reported as `protocol: 'a2a-x402'` so the extension identity is
 *        preserved in emitted observations.
 * - x402: github.com/x402-foundation/x402. response header `PAYMENT-RESPONSE` (v2)
 *        or `X-PAYMENT-RESPONSE` (v1 legacy). Value is base64-encoded JSON
 *        with shape { success: bool, transaction, network, payer, requirements }.
 *        A failed settlement uses the same header with `success: false`
 *        (specs/transports-v2/http.md), so an explicit failure is not a completion.
 *        Over MCP the same object is at result._meta["x402/payment-response"].
 * - MPP: IETF draft-ryan-httpauth-payment-01 ("The 'Payment' HTTP Authentication
 *        Scheme"), per Section 5.3. Response header is `Payment-Receipt` on a
 *        200 success after the client retries with Authorization: Payment.
 *        MCP carries the native receipt object at result._meta under
 *        `org.paymentauth/receipt`.
 *
 * x402 and MPP are different protocols that use different headers. Earlier
 * versions of this code conflated them on a fictitious shared `Payment-Receipt`
 * header. see DECISIONS.md D016 for the verification trail.
 */

import canonicalize from 'canonicalize'
import { base64urlDecode, hexEncode, sha256 } from '@atrib/mcp'

export type TransactionProtocol = 'ACP' | 'UCP' | 'x402' | 'MPP' | 'AP2' | 'a2a-x402' | 'heuristic'

export interface TransactionDetection {
  detected: boolean
  protocol: TransactionProtocol | null
  /**
   * For Path 2 content_id derivation (§5.4.5):
   * - ACP/UCP: the order permalink URL from the response (if present)
   * - x402/MPP: not available here (caller must use HTTP endpoint URL)
   * - AP2/a2a-x402: usually null because receipt identity is carried in
   *   `contentId`
   * - Heuristic: not available here (caller uses MCP server URL)
   */
  checkoutUrl: string | null
  /**
   * Optional protocol-specific content_id. AP2, a2a-x402, and MPP MCP can
   * expose stable receipt identifiers directly in the response; the detector
   * hashes the identity and returns the final content_id here. Null means the
   * caller should keep the generic §5.4.5 fallback.
   */
  contentId: string | null
}

/** One caller-composable payment detector from the payments profile. */
export type TransactionDetector = (
  toolName: string,
  response: unknown,
  headers?: Record<string, string | undefined>,
) => TransactionDetection

// The AP2 spec names the receipt types but no response field for them. These
// are the places the AP2 samples use, and atrib's extensions of them
// (payments profile §2.5).
const AP2_DATA_PART_KEYS = {
  payment: ['ap2.PaymentReceipt'],
  checkout: ['ap2.CheckoutReceipt'],
} as const
const AP2_TOOL_RESULT_KEYS = {
  payment: ['ap2.PaymentReceipt', 'payment_receipt'],
  checkout: ['ap2.CheckoutReceipt', 'checkout_receipt'],
} as const
const textEncoder = new TextEncoder()

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

export function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function detection(
  protocol: TransactionProtocol,
  checkoutUrl: string | null = null,
  contentId: string | null = null,
): TransactionDetection {
  return { detected: true, protocol, checkoutUrl, contentId }
}

function noDetection(): TransactionDetection {
  return { detected: false, protocol: null, checkoutUrl: null, contentId: null }
}

export function sha256Utf8(value: string): string {
  return `sha256:${hexEncode(sha256(textEncoder.encode(value)))}`
}

function ap2ContentId(source: string, fields: Record<string, string>): string | null {
  const canonical = canonicalize({
    protocol: 'AP2',
    version: 1,
    source,
    fields,
  })
  if (!canonical) return null
  return sha256Utf8(canonical)
}

type Ap2ReceiptKind = 'payment' | 'checkout'

/** One receipt found at a named place (payments profile §2.5). */
export interface Ap2Receipt {
  kind: Ap2ReceiptKind
  outcome: 'succeeded' | 'failed'
  /** Receipt fields, or null for a receipt JWT whose payload does not decode. */
  claims: Record<string, unknown> | null
  contentId: string | null
  /** Lower wins when several receipts could supply the content_id (D095). */
  priority: number
}

const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/

/**
 * A compact JWS has three non-empty base64url segments and a protected
 * header that is a JSON object naming its algorithm. Counting dots alone
 * also matches URLs, file names and version strings. The payload is not
 * read here and the signature is never checked.
 */
function looksLikeCompactJwt(value: unknown): value is string {
  if (!isNonEmptyString(value)) return false
  const segments = value.split('.')
  if (segments.length !== 3) return false
  if (!segments.every((segment) => BASE64URL_SEGMENT.test(segment))) return false
  try {
    const header: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(base64urlDecode(segments[0]!)),
    )
    return isRecord(header) && isNonEmptyString(header['alg'])
  } catch {
    return false
  }
}

function isAp2PaymentReceiptObject(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    value['status'] === 'Success' &&
    isString(value['iss']) &&
    typeof value['iat'] === 'number' &&
    isNonEmptyString(value['reference']) &&
    isNonEmptyString(value['payment_id']) &&
    isNonEmptyString(value['psp_confirmation_id']) &&
    isNonEmptyString(value['network_confirmation_id'])
  )
}

function isAp2CheckoutReceiptObject(value: unknown): boolean {
  if (!isRecord(value)) return false
  return (
    value['status'] === 'Success' &&
    isString(value['iss']) &&
    typeof value['iat'] === 'number' &&
    isNonEmptyString(value['reference']) &&
    isNonEmptyString(value['order_id'])
  )
}

function isSuccessStatus(status: unknown): boolean {
  return status === 'Success' || status === 'success'
}

/** Decode a compact JWS payload, or null when it is not a JSON object. */
function compactJwtClaims(jwt: string): Record<string, unknown> | null {
  try {
    const claims: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(base64urlDecode(jwt.split('.')[1]!)),
    )
    return isRecord(claims) ? claims : null
  } catch {
    return null
  }
}

function ap2DecodedContentId(
  kind: Ap2ReceiptKind,
  receipt: Record<string, unknown>,
): string | null {
  if (kind === 'payment') {
    return ap2ContentId('payment_receipt', {
      iss: receipt['iss'] as string,
      reference: receipt['reference'] as string,
      payment_id: receipt['payment_id'] as string,
      psp_confirmation_id: receipt['psp_confirmation_id'] as string,
      network_confirmation_id: receipt['network_confirmation_id'] as string,
    })
  }
  return ap2ContentId('checkout_receipt', {
    iss: receipt['iss'] as string,
    reference: receipt['reference'] as string,
    order_id: receipt['order_id'] as string,
  })
}

/**
 * Read one receipt field. In the AP2 samples' tool results the object that
 * holds a receipt says `status: "success"`. A receipt JWT needs that status, unless its own
 * payload says it failed. A decoded receipt states its own success, but does
 * not count beside another status: a refund that repeats the original receipt
 * says it is a refund there.
 */
function readAp2Receipt(
  kind: Ap2ReceiptKind,
  value: unknown,
  envelope: Record<string, unknown>,
): Ap2Receipt | null {
  const decoded = isRecord(value)
  if (!decoded && !looksLikeCompactJwt(value)) return null
  const claims = decoded ? value : compactJwtClaims(value)
  const priority = (kind === 'payment' ? 10 : 30) + (decoded ? 0 : 10)

  if (claims?.['status'] === 'Error' || claims?.['status'] === 'error') {
    return { kind, outcome: 'failed', claims, contentId: null, priority }
  }
  if (decoded) {
    if (typeof envelope['status'] === 'string' && !isSuccessStatus(envelope['status'])) return null
    const complete =
      kind === 'payment' ? isAp2PaymentReceiptObject(value) : isAp2CheckoutReceiptObject(value)
    if (!complete) return null
    const contentId = ap2DecodedContentId(kind, value)
    return { kind, outcome: 'succeeded', claims, contentId, priority }
  }
  if (!isSuccessStatus(envelope['status'])) return null
  const contentId = ap2ContentId(`${kind}_receipt_jwt`, { jwt_hash: sha256Utf8(value) })
  return { kind, outcome: 'succeeded', claims, contentId, priority }
}

interface Ap2ReceiptPlace {
  fields: Record<string, unknown>
  keys: { payment: readonly string[]; checkout: readonly string[] }
}

/**
 * The places a receipt counts: a tool result (its root and
 * `structuredContent`) and the data parts of A2A artifacts. A receipt quoted
 * anywhere else, such as in a refund or an order history, is not looked at.
 */
function ap2ReceiptPlaces(response: Record<string, unknown>): Ap2ReceiptPlace[] {
  const places: Ap2ReceiptPlace[] = [{ fields: response, keys: AP2_TOOL_RESULT_KEYS }]
  const structured = response['structuredContent']
  if (isRecord(structured)) places.push({ fields: structured, keys: AP2_TOOL_RESULT_KEYS })
  const artifacts = response['artifacts']
  for (const artifact of Array.isArray(artifacts) ? artifacts : []) {
    const parts = isRecord(artifact) ? artifact['parts'] : undefined
    for (const part of Array.isArray(parts) ? parts : []) {
      const data = isRecord(part) ? part['data'] : undefined
      if (isRecord(data)) places.push({ fields: data, keys: AP2_DATA_PART_KEYS })
    }
  }
  return places
}

/** True when two payment receipts describe the same payment. */
function isSameAp2Payment(a: Ap2Receipt, b: Ap2Receipt): boolean {
  if (!a.claims || !b.claims || a.claims['iss'] !== b.claims['iss']) return false
  const id = isNonEmptyString(a.claims['payment_id']) ? 'payment_id' : 'reference'
  return isNonEmptyString(a.claims[id]) && a.claims[id] === b.claims[id]
}

function isLaterAp2Receipt(a: Ap2Receipt, b: Ap2Receipt): boolean {
  const [aTime, bTime] = [a.claims?.['iat'], b.claims?.['iat']]
  return typeof aTime === 'number' && typeof bTime === 'number' && aTime > bTime
}

/**
 * The receipts that show a completed payment, best content_id source first.
 *
 * A failed payment receipt cancels a success for the same payment, unless the
 * success is later. It also cancels every checkout receipt in the response
 * when no payment receipt succeeded: a checkout receipt carries no field that
 * names its payment, so arriving together is the only link between them.
 */
export function completedAp2Receipts(response: Record<string, unknown>): Ap2Receipt[] {
  const receipts: Ap2Receipt[] = []
  for (const { fields, keys } of ap2ReceiptPlaces(response)) {
    for (const kind of ['payment', 'checkout'] as const) {
      for (const key of keys[kind]) {
        const receipt = readAp2Receipt(kind, fields[key], fields)
        if (receipt) receipts.push(receipt)
      }
    }
  }
  const failed = receipts.filter((r) => r.kind === 'payment' && r.outcome === 'failed')
  const succeeded = receipts
    .filter((r) => r.outcome === 'succeeded')
    .sort((a, b) => a.priority - b.priority)
  const payments = succeeded.filter(
    (r) =>
      r.kind === 'payment' &&
      !failed.some((f) => isSameAp2Payment(f, r) && !isLaterAp2Receipt(r, f)),
  )
  if (failed.length > 0 && payments.length === 0) return []
  return [...payments, ...succeeded.filter((r) => r.kind === 'checkout')]
}

export function a2aX402ContentId(receipts: unknown): string | null {
  if (!Array.isArray(receipts)) return null
  for (const receipt of receipts) {
    if (!isRecord(receipt) || receipt['success'] !== true) continue
    const transaction = receipt['transaction']
    if (!isNonEmptyString(transaction)) continue
    const fields: Record<string, string> = { transaction }
    if (isNonEmptyString(receipt['network'])) fields['network'] = receipt['network']
    if (isNonEmptyString(receipt['payer'])) fields['payer'] = receipt['payer']
    const canonical = canonicalize({
      protocol: 'a2a-x402',
      version: 1,
      source: 'x402_receipt',
      fields,
    })
    return canonical ? sha256Utf8(canonical) : null
  }
  return null
}

interface MppMcpReceipt {
  method: string
  timestamp: string
  challengeId: string
  reference?: string
}

const RFC3339_TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):(\d{2}))$/

function isMppReceiptTimestamp(value: string): boolean {
  const parts = RFC3339_TIMESTAMP.exec(value)
  if (!parts || parts[0] !== value) return false
  const year = Number(parts[1])
  const month = Number(parts[2])
  const day = Number(parts[3])
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return (
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= (monthDays[month - 1] ?? 0) &&
    Number(parts[4]) <= 23 &&
    Number(parts[5]) <= 59 &&
    Number(parts[6]) <= 59 &&
    Number(parts[7] ?? 0) <= 23 &&
    Number(parts[8] ?? 0) <= 59
  )
}

function isMppMcpReceipt(value: unknown): value is MppMcpReceipt & Record<string, unknown> {
  if (!isRecord(value)) return false
  if (value['status'] !== 'success') return false
  if (!isNonEmptyString(value['method']) || !isNonEmptyString(value['challengeId'])) return false
  if (!isNonEmptyString(value['timestamp']) || !isMppReceiptTimestamp(value['timestamp'])) {
    return false
  }
  return value['reference'] === undefined || isNonEmptyString(value['reference'])
}

function mppMcpContentId(receipt: MppMcpReceipt): string | null {
  const fields: Record<string, string> = {
    method: receipt.method,
    challenge_id: receipt.challengeId,
    timestamp: receipt.timestamp,
  }
  if (receipt.reference !== undefined) fields['reference'] = receipt.reference
  const canonical = canonicalize({
    protocol: 'MPP',
    version: 1,
    source: 'mcp_receipt',
    fields,
  })
  return canonical ? sha256Utf8(canonical) : null
}

/** One `_meta` entry of an MCP result, bare or inside its JSON-RPC envelope. */
function mcpResultMetadata(response: Record<string, unknown>, key: string): unknown[] {
  return [response, response['result']].map((result) => {
    const metadata = isRecord(result) ? result['_meta'] : undefined
    return isRecord(metadata) ? metadata[key] : undefined
  })
}

export function findMppMcpReceipt(
  response: Record<string, unknown>,
): (MppMcpReceipt & Record<string, unknown>) | null {
  return mcpResultMetadata(response, 'org.paymentauth/receipt').find(isMppMcpReceipt) ?? null
}

/** The successful x402 settlement in an MCP result's metadata, if any. */
export function findX402McpReceipt(
  response: Record<string, unknown>,
): Record<string, unknown> | null {
  const receipts = mcpResultMetadata(response, 'x402/payment-response').filter(isRecord)
  return receipts.find((receipt) => receipt['success'] === true) ?? null
}

/**
 * The payment headers a response can carry. x402 has a v2 and a v1 name.
 * Header names are case-insensitive (RFC 7230), so match them in lower case.
 */
export function paymentHeaders(headers: Record<string, string | undefined> | undefined): {
  x402: string | undefined
  mpp: string | undefined
} {
  const lower: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(headers ?? {})) {
    if (typeof v === 'string') lower[k.toLowerCase()] = v
  }
  return {
    x402: lower['payment-response'] || lower['x-payment-response'],
    mpp: lower['payment-receipt'],
  }
}

/** Decode a base64 or base64url JSON object, or null when it is not one. */
export function decodeReceiptHeader(value: string | undefined): Record<string, unknown> | null {
  if (!value) return null
  try {
    const base64url = value.trim().replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    const decoded: unknown = JSON.parse(new TextDecoder().decode(base64urlDecode(base64url)))
    return isRecord(decoded) ? decoded : null
  } catch {
    return null
  }
}

/**
 * True when an x402 settlement header says the payment completed. A failed
 * settlement carries the same header with `success: false`. A value that does
 * not decode keeps the header-presence rule (D016), so a misconfigured server
 * does not lose a real payment.
 */
function isX402Settlement(value: string | undefined): boolean {
  return !!value && decodeReceiptHeader(value)?.['success'] !== false
}

/**
 * Detect whether a tool call response contains a transaction signal (§5.4.5).
 */
export function detectTransaction(
  toolName: string,
  response: unknown,
  headers?: Record<string, string | undefined>,
): TransactionDetection {
  const resp = response as Record<string, unknown> | null | undefined

  // ACP / UCP completion response shape:
  //   { id: "...", status: "completed", order: { id, permalink_url? }, ... }
  // UCP also has a top-level `ucp` envelope with a versioned metadata
  // object, including capability and payment-handler maps in v2026-08-25.
  // Both shapes are produced by POST /checkout_sessions/{id}/complete (ACP)
  // or POST /checkout-sessions/{id}/complete (UCP).
  if (resp) {
    const status = resp['status'] as string | undefined
    const order = resp['order'] as Record<string, unknown> | undefined
    const ucpEnvelope = resp['ucp'] as Record<string, unknown> | undefined
    const isUcp = !!ucpEnvelope && typeof ucpEnvelope['version'] === 'string'
    if (status === 'completed' && order && isNonEmptyString(order['id'])) {
      const checkoutUrl =
        typeof order['permalink_url'] === 'string' ? (order['permalink_url'] as string) : null
      return detection(isUcp ? 'UCP' : 'ACP', checkoutUrl)
    }

    // A recognized UCP response owns the checkout classification decision.
    // In particular, v2026-08-25 uses `complete_in_progress` for asynchronous
    // completion before an order exists. Do not let a generic tool-name
    // heuristic turn that nonterminal response into a transaction.
    if (isUcp) return noDetection()

    // ACP webhook events are lifecycle notifications. Only a terminal Order
    // with a stable id closes a transaction. ACP sets an Order's
    // `status: "completed"` when every fulfillment is delivered, so this is a
    // late signal for an order that was placed earlier.
    if (resp['type'] === 'order_create' || resp['type'] === 'order_update') {
      const data = resp['data'] as Record<string, unknown> | undefined
      if (
        data?.['type'] === 'order' &&
        data['status'] === 'completed' &&
        isNonEmptyString(data['id'])
      ) {
        const checkoutUrl = isNonEmptyString(data['permalink_url']) ? data['permalink_url'] : null
        return detection('ACP', checkoutUrl)
      }
    }
  }

  // x402 and MPP: distinct protocols, distinct response headers, and distinct
  // `_meta` keys on an MCP result.
  //
  //   x402 v2  →  PAYMENT-RESPONSE       (renamed from v1 X-PAYMENT-RESPONSE)
  //   MPP      →  Payment-Receipt        (per draft-ryan-httpauth-payment-01 §5.3)
  const header = paymentHeaders(headers)
  if (isX402Settlement(header.x402)) return detection('x402')
  if (header.mpp) return detection('MPP')
  if (resp && findX402McpReceipt(resp)) return detection('x402')

  // AP2 v0.2. Successful CheckoutReceipt / PaymentReceipt is the close signal,
  // unless a PaymentReceipt in the same response says the payment failed.
  // Mandates authorize the action and are kept out of transaction detection.
  // Sources:
  // - docs/ap2/specification.md: Checkout/Payment Receipt returned on completion
  // - code/sdk/schemas/ap2/payment_receipt.json
  // - code/sdk/schemas/ap2/checkout_receipt.json
  // Shapes:
  // - { status: "success", payment_receipt: "<signed JWT>" }
  // - { status: "success", checkout_receipt: "<signed JWT>" }
  // - { artifacts: [{ parts: [{ kind: "data", data: { "ap2.PaymentReceipt": { status: "Success", ... } } }] }] }
  if (resp) {
    const mppReceipt = findMppMcpReceipt(resp)
    if (isMppMcpReceipt(mppReceipt)) {
      return detection('MPP', null, mppMcpContentId(mppReceipt))
    }
  }

  if (resp) {
    const [receipt] = completedAp2Receipts(resp)
    if (receipt) {
      return detection('AP2', null, receipt.contentId)
    }
  }

  // AP2 mandates in every version are authorization inputs, never completion
  // signals. Do not add mandate-only compatibility fallbacks here.
  if (resp) {
    // a2a-x402 extension. payment-completed via A2A task status metadata.
    // Source: github.com/google-agentic-commerce/a2a-x402 spec/v0.1/spec.md
    // Shape: { kind: "task", status: { message: { metadata: { "x402.payment.status": "payment-completed", "x402.payment.receipts": [{success, transaction, ...}] } } } }
    // Guard on kind === "task" to prevent false positives from responses
    // that incidentally contain matching metadata keys.
    if (resp['kind'] === 'task') {
      const status = resp['status'] as Record<string, unknown> | undefined
      const statusMessage = status?.['message'] as Record<string, unknown> | undefined
      const metadata = statusMessage?.['metadata'] as Record<string, unknown> | undefined
      if (metadata && metadata['x402.payment.status'] === 'payment-completed') {
        const receipts = metadata['x402.payment.receipts']
        if (Array.isArray(receipts)) {
          const accepted = receipts.some(
            (r) => isRecord(r) && (r as Record<string, unknown>)['success'] === true,
          )
          if (accepted) {
            return detection('a2a-x402', null, a2aX402ContentId(receipts))
          }
        }
      }
    }
  }

  // Tool names are not completion evidence. Caller-provided detectors can
  // still return `heuristic`, but the default detector never does so.
  void toolName

  return noDetection()
}
