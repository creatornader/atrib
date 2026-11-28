// SPDX-License-Identifier: Apache-2.0

// UCP checkout reference: a local business speaks the UCP v2026-08-25 REST
// checkout binding over real HTTP, an agent drives one checkout through it with
// `@atrib/agent`, and the business counter-signs the agent's transaction record.
//
// Flow:
//   1. GET  /.well-known/ucp                      discover the business profile
//   2. POST /checkout-sessions                    create  -> status incomplete
//   3. PUT  /checkout-sessions/{id}               update  -> status ready_for_complete
//   4. POST /checkout-sessions/{id}/complete      accept  -> status complete_in_progress
//   5. GET  /checkout-sessions/{id}               observe -> status completed + order
//
// Every request carries `X-atrib-Context` (spec §1.5.3.1; payments profile
// §2.2). Only step 5 is a completed transaction, so only step 5 makes the agent
// sign a Path 2 transaction record (payments profile §2.2, §3). The business
// then signs the same canonical bytes (§1.7.6, D052, D107) and the verifier
// counts two distinct trusted signers.
//
// Nothing here moves money. The business is a local HTTP server on 127.0.0.1;
// the payment instrument and buyer details are placeholders and leave the
// result only as hashes.

import { createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { atrib, detectTransaction } from '@atrib/agent'
import {
  base64urlEncode,
  canonicalRecord,
  computeContentId,
  signTransactionAttestation,
  type AtribRecord,
} from '@atrib/mcp'
import { verifyRecord } from '@atrib/verify'
import * as ed from '@noble/ed25519'

type Sha256Uri = `sha256:${string}`

const UCP_VERSION = '2026-08-25'
const AGENT_PRIVATE_KEY = new Uint8Array(32).fill(42)
const BUSINESS_PRIVATE_KEY = new Uint8Array(32).fill(9)
const SESSION_TOKEN = 'ucp-checkout-reference'
const PLATFORM_PROFILE = 'https://platform.example/profile'
const TRANSACTION_EVENT_TYPE = 'https://atrib.dev/v1/types/transaction'
const LOG_ENDPOINT = 'https://log.local.test/v1/records'
const PAYMENT_HANDLER_ID = 'reference_handler_1'
const STABLE_ORIGIN = 'http://business.local'

// Placeholder buyer and instrument data. These never appear in the result.
const BUYER = { email: 'buyer@example.com', first_name: 'Ada', last_name: 'Buyer' }
const INSTRUMENT_CREDENTIAL = { type: 'PAYMENT_GATEWAY', token: 'reference-payment-token-0001' }

type CheckoutStatus =
  | 'incomplete'
  | 'requires_escalation'
  | 'ready_for_complete'
  | 'complete_in_progress'
  | 'completed'
  | 'canceled'

interface CheckoutSession {
  id: string
  status: CheckoutStatus
  buyer?: typeof BUYER
  orderId?: string
}

interface BusinessLog {
  policyLookups: number
  requests: Array<{
    method: string
    path: string
    atrib_context: string | null
    ucp_agent: string | null
  }>
}

export interface UcpCheckoutStep {
  operation: 'discover' | 'create' | 'update' | 'complete' | 'get'
  method: 'GET' | 'POST' | 'PUT'
  path: string
  http_status: number
  checkout_status: CheckoutStatus | null
  order_present: boolean
  detected_protocol: 'UCP' | 'ACP' | null
  atrib_context_sent: boolean
  response_hash: Sha256Uri
}

export interface UcpCheckoutReferenceResult {
  ok: true
  strategy: 'ucp-checkout-reference-v1'
  scope: {
    ucp_version: typeof UCP_VERSION
    binding: 'rest'
    business: 'local-http-server'
    real_funds_moved: false
    payment_handler: 'placeholder'
  }
  open_protocol_surface: {
    discovery: '/.well-known/ucp'
    operations: readonly [
      'POST /checkout-sessions',
      'PUT /checkout-sessions/{id}',
      'POST /checkout-sessions/{id}/complete',
      'GET /checkout-sessions/{id}',
    ]
    required_headers: readonly ['UCP-Agent']
    statuses_observed: CheckoutStatus[]
    ucp_requests: number
    atrib_policy_lookups: number
  }
  atrib_product_surface: {
    agent_package: '@atrib/agent'
    verify_package: '@atrib/verify'
    detector: 'ucp.version envelope + status completed + order.id'
    context_header: 'X-atrib-Context'
    event_type: typeof TRANSACTION_EVENT_TYPE
  }
  steps: UcpCheckoutStep[]
  signed_records: {
    agent_transaction_record_hash: Sha256Uri
    counterparty_attested_transaction_hash: Sha256Uri
    transaction_content_id: Sha256Uri
    transaction_content_id_matches_order_permalink: boolean
    transaction_context_matches_session: boolean
    transaction_warning_recorded: boolean
    transaction_records_signed: number
    agent_signer_count: number
    counterparty_attested_signer_count: number
    verifier: {
      valid: boolean
      signature_ok: boolean
      cross_attestation_signers_count: number
      cross_attestation_signers_valid: number
      cross_attestation_missing: boolean
      cross_attestation_signers_trusted: number
      cross_attestation_sybil_suspected: boolean
    }
  }
  checkout_facts: {
    checkout_id_hash: Sha256Uri
    order_id_hash: Sha256Uri
    order_permalink_hash: Sha256Uri
    buyer_hash: Sha256Uri
    payment_instrument_hash: Sha256Uri
    currency: 'USD'
    total_minor_units: number
  }
  proof: {
    every_ucp_request_carried_atrib_context: boolean
    business_saw_session_context_id: boolean
    no_record_before_completion: boolean
    complete_in_progress_not_treated_as_transaction: boolean
    completed_checkout_detected_as_ucp: boolean
    same_body_without_ucp_envelope_detected_as_acp: boolean
    one_transaction_record_signed: boolean
    counterparty_attested_same_transaction_bytes: boolean
    verifier_counts_two_trusted_signers: boolean
  }
  privacy: {
    raw_buyer_details_omitted: true
    raw_payment_credential_omitted: true
    raw_checkout_bodies_omitted: true
  }
  caveats: string[]
}

export async function runUcpCheckoutReference(): Promise<UcpCheckoutReferenceResult> {
  const business = await startBusiness()
  const fakes = installRuntimeFakes(business.baseUrl)
  try {
    const interceptor = atrib({
      creatorKey: base64urlEncode(AGENT_PRIVATE_KEY),
      sessionToken: SESSION_TOKEN,
      merchantDomain: business.baseUrl,
      serverUrls: [business.baseUrl],
      logEndpoint: LOG_ENDPOINT,
    })

    const steps: UcpCheckoutStep[] = []
    const transactionCountAfterStep: number[] = []
    let completedBody: Record<string, unknown> | undefined

    const call = async (
      operation: UcpCheckoutStep['operation'],
      method: UcpCheckoutStep['method'],
      path: string,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      // §1.5.3.1: the interceptor hands back X-atrib-Context for every call
      // to a URL in serverUrls.
      const meta = await interceptor.onBeforeToolCall('checkout', {})
      const atribContext =
        typeof meta['X-atrib-Context'] === 'string' ? meta['X-atrib-Context'] : undefined
      const headers: Record<string, string> = {
        'UCP-Agent': `profile="${PLATFORM_PROFILE}"`,
        ...(atribContext ? { 'X-atrib-Context': atribContext } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      }
      const response = await fetch(`${business.baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const json = (await response.json()) as Record<string, unknown>
      const detection = detectTransaction('checkout', json)
      interceptor.onAfterToolResponse('checkout', json, undefined, {
        serverUrl: `${business.baseUrl}${path}`,
      })
      await interceptor.flush()
      const status = typeof json['status'] === 'string' ? (json['status'] as CheckoutStatus) : null
      steps.push({
        operation,
        method,
        path: path.replace(/chk_[a-z0-9]+/u, '{id}'),
        http_status: response.status,
        checkout_status: status,
        order_present: typeof json['order'] === 'object' && json['order'] !== null,
        detected_protocol:
          detection.detected && (detection.protocol === 'UCP' || detection.protocol === 'ACP')
            ? detection.protocol
            : null,
        atrib_context_sent: atribContext !== undefined,
        // The business listens on a random local port; hash with a stable origin.
        response_hash: hashJson(
          JSON.parse(JSON.stringify(json).replaceAll(business.baseUrl, STABLE_ORIGIN)),
        ),
      })
      transactionCountAfterStep.push(transactionRecords(fakes.submissions).length)
      if (status === 'completed') completedBody = json
      return json
    }

    await call('discover', 'GET', '/.well-known/ucp')
    const created = await call('create', 'POST', '/checkout-sessions', {
      line_items: [{ item: { id: 'item_123' }, quantity: 2 }],
    })
    const checkoutId = String(created['id'])
    await call('update', 'PUT', `/checkout-sessions/${checkoutId}`, {
      id: checkoutId,
      buyer: BUYER,
    })
    await call('complete', 'POST', `/checkout-sessions/${checkoutId}/complete`, {
      payment: {
        instruments: [
          {
            id: 'instr_reference_1',
            handler_id: PAYMENT_HANDLER_ID,
            type: 'card',
            selected: true,
            credential: INSTRUMENT_CREDENTIAL,
          },
        ],
      },
    })
    // §Accepted completion: while complete_in_progress, the platform observes
    // with Get Checkout and never calls Complete again.
    await call('get', 'GET', `/checkout-sessions/${checkoutId}`)

    if (!completedBody) throw new Error('expected the checkout to reach completed')
    const order = completedBody['order'] as { id: string; permalink_url: string }

    const transactions = transactionRecords(fakes.submissions)
    const agentTransactionRecord = transactions[0]
    if (!agentTransactionRecord || transactions.length !== 1) {
      throw new Error(
        `expected exactly one agent-side UCP transaction record, got ${transactions.length}`,
      )
    }

    // The business signs the same canonical transaction bytes (§1.7.6, D107).
    const businessSigner = await signTransactionAttestation(
      agentTransactionRecord,
      BUSINESS_PRIVATE_KEY,
    )
    const counterpartyAttested = {
      ...agentTransactionRecord,
      signers: [...(agentTransactionRecord.signers ?? []), businessSigner],
    } as AtribRecord

    const agentKey = base64urlEncode(await ed.getPublicKeyAsync(AGENT_PRIVATE_KEY))
    const businessKey = base64urlEncode(await ed.getPublicKeyAsync(BUSINESS_PRIVATE_KEY))
    const verification = await verifyRecord(counterpartyAttested, {
      trustedCreatorKeys: [agentKey, businessKey],
    })
    const crossAttestation = verification.cross_attestation

    // Discrimination check: the same completed body with the `ucp` envelope
    // removed is an ACP-shaped completion (payments profile §2.2).
    const { ucp: _ucp, ...withoutEnvelope } = completedBody
    const acpDetection = detectTransaction('checkout', withoutEnvelope)

    const expectedContentId = computeContentId(order.permalink_url, 'checkout') as Sha256Uri
    const contextId = interceptor.getSessionPolicyRecord()?.context_id
    const completeIndex = steps.findIndex((step) => step.operation === 'complete')
    const getIndex = steps.findIndex((step) => step.operation === 'get')

    return {
      ok: true,
      strategy: 'ucp-checkout-reference-v1',
      scope: {
        ucp_version: UCP_VERSION,
        binding: 'rest',
        business: 'local-http-server',
        real_funds_moved: false,
        payment_handler: 'placeholder',
      },
      open_protocol_surface: {
        discovery: '/.well-known/ucp',
        operations: [
          'POST /checkout-sessions',
          'PUT /checkout-sessions/{id}',
          'POST /checkout-sessions/{id}/complete',
          'GET /checkout-sessions/{id}',
        ],
        required_headers: ['UCP-Agent'],
        statuses_observed: steps
          .map((step) => step.checkout_status)
          .filter((status): status is CheckoutStatus => status !== null),
        ucp_requests: business.log.requests.length,
        atrib_policy_lookups: business.log.policyLookups,
      },
      atrib_product_surface: {
        agent_package: '@atrib/agent',
        verify_package: '@atrib/verify',
        detector: 'ucp.version envelope + status completed + order.id',
        context_header: 'X-atrib-Context',
        event_type: TRANSACTION_EVENT_TYPE,
      },
      steps,
      signed_records: {
        agent_transaction_record_hash: recordHash(agentTransactionRecord),
        counterparty_attested_transaction_hash: recordHash(counterpartyAttested),
        transaction_content_id: agentTransactionRecord.content_id as Sha256Uri,
        transaction_content_id_matches_order_permalink:
          agentTransactionRecord.content_id === expectedContentId,
        transaction_context_matches_session: agentTransactionRecord.context_id === contextId,
        transaction_warning_recorded:
          interceptor.getSessionPolicyRecord()?.warnings.includes('transaction_emitted_by_agent') ??
          false,
        transaction_records_signed: transactions.length,
        agent_signer_count: agentTransactionRecord.signers?.length ?? 0,
        counterparty_attested_signer_count: counterpartyAttested.signers?.length ?? 0,
        verifier: {
          valid: verification.valid,
          signature_ok: verification.signatureOk,
          cross_attestation_signers_count: crossAttestation?.signers_count ?? 0,
          cross_attestation_signers_valid: crossAttestation?.signers_valid ?? 0,
          cross_attestation_missing: crossAttestation?.missing ?? true,
          cross_attestation_signers_trusted: crossAttestation?.signers_trusted ?? 0,
          cross_attestation_sybil_suspected: crossAttestation?.sybil_suspected ?? true,
        },
      },
      checkout_facts: {
        checkout_id_hash: hashJson({ checkout_id: checkoutId }),
        order_id_hash: hashJson({ order_id: order.id }),
        order_permalink_hash: hashJson({ permalink_url: order.permalink_url }),
        buyer_hash: hashJson(BUYER),
        payment_instrument_hash: hashJson(INSTRUMENT_CREDENTIAL),
        currency: 'USD',
        total_minor_units: totalOf(completedBody),
      },
      proof: {
        every_ucp_request_carried_atrib_context: business.log.requests.every(
          (request) => request.atrib_context !== null,
        ),
        business_saw_session_context_id: business.log.requests.every(
          (request) => request.atrib_context === contextId,
        ),
        no_record_before_completion: transactionCountAfterStep
          .slice(0, getIndex)
          .every((count) => count === 0),
        complete_in_progress_not_treated_as_transaction:
          steps[completeIndex]?.checkout_status === 'complete_in_progress' &&
          steps[completeIndex]?.detected_protocol === null &&
          transactionCountAfterStep[completeIndex] === 0,
        completed_checkout_detected_as_ucp: steps[getIndex]?.detected_protocol === 'UCP',
        same_body_without_ucp_envelope_detected_as_acp:
          acpDetection.detected && acpDetection.protocol === 'ACP',
        one_transaction_record_signed: transactions.length === 1,
        counterparty_attested_same_transaction_bytes:
          (crossAttestation?.signers_valid ?? 0) === 2 && verification.signatureOk,
        verifier_counts_two_trusted_signers:
          crossAttestation?.trust_evaluated === true &&
          (crossAttestation?.signers_trusted ?? 0) >= 2 &&
          crossAttestation?.sybil_suspected === false,
      },
      privacy: {
        raw_buyer_details_omitted: true,
        raw_payment_credential_omitted: true,
        raw_checkout_bodies_omitted: true,
      },
      caveats: [
        'The business is a local reference server that follows the UCP v2026-08-25 REST examples; it is not a UCP conformance test.',
        'No payment handler runs and no funds move. The instrument and buyer are placeholders.',
        'The business counter-signs in process. UCP defines no channel for returning an atrib attestation, so a real integration chooses its own.',
        'The transaction record commits to the order permalink through content_id. Amounts, items and buyer details stay outside the signed record.',
      ],
    }
  } finally {
    fakes.restore()
    await business.close()
  }
}

// ── The local UCP business ─────────────────────────────────────────────

async function startBusiness(): Promise<{
  baseUrl: string
  log: BusinessLog
  close(): Promise<void>
}> {
  const sessions = new Map<string, CheckoutSession>()
  const log: BusinessLog = { policyLookups: 0, requests: [] }
  let nextId = 1
  let baseUrl = ''

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      send(res, 500, { error: String(err) })
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', baseUrl)
    const method = req.method ?? 'GET'
    if (url.pathname === '/.well-known/atrib-policy.json') {
      // The agent looks for the business's atrib attribution policy (spec §4).
      // This reference business publishes none; the agent proceeds without one.
      log.policyLookups++
      send(res, 404, { error: 'no atrib policy published' })
      return
    }
    log.requests.push({
      method,
      path: url.pathname,
      atrib_context: headerValue(req, 'x-atrib-context'),
      ucp_agent: headerValue(req, 'ucp-agent'),
    })
    if (method === 'GET' && url.pathname === '/.well-known/ucp') {
      send(res, 200, businessProfile(baseUrl))
      return
    }
    if (!headerValue(req, 'ucp-agent')) {
      send(res, 400, { error: 'UCP-Agent header is required' })
      return
    }
    const body = method === 'GET' ? undefined : await readJson(req)
    const match = /^\/checkout-sessions(?:\/(chk_[a-z0-9]+))?(\/complete)?$/u.exec(url.pathname)
    if (!match) {
      send(res, 404, { error: 'not found' })
      return
    }
    const [, id, complete] = match
    if (!id && method === 'POST') {
      const session: CheckoutSession = {
        id: `chk_ref${String(nextId++).padStart(4, '0')}`,
        status: 'incomplete',
      }
      sessions.set(session.id, session)
      send(res, 201, checkoutBody(session))
      return
    }
    const session = id ? sessions.get(id) : undefined
    if (!session) {
      send(res, 404, { error: 'unknown checkout' })
      return
    }
    if (method === 'PUT' && !complete) {
      const update = body as { buyer?: typeof BUYER }
      if (update.buyer) session.buyer = update.buyer
      session.status = session.buyer ? 'ready_for_complete' : 'incomplete'
      send(res, 200, checkoutBody(session))
      return
    }
    if (method === 'POST' && complete) {
      if (session.status !== 'ready_for_complete') {
        send(res, 200, checkoutBody(session))
        return
      }
      // Accepted for asynchronous processing: no order yet.
      session.status = 'complete_in_progress'
      send(res, 200, checkoutBody(session))
      // Processing finishes before the platform's next Get Checkout.
      session.status = 'completed'
      session.orderId = `ord_ref${session.id.slice(-4)}`
      return
    }
    if (method === 'GET' && !complete) {
      send(res, 200, checkoutBody(session))
      return
    }
    send(res, 405, { error: 'method not allowed' })
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    log,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

function businessProfile(baseUrl: string) {
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        'dev.ucp.shopping': [
          {
            version: UCP_VERSION,
            spec: `https://ucp.dev/${UCP_VERSION}/specification/overview`,
            transport: 'rest',
            schema: `https://ucp.dev/${UCP_VERSION}/services/shopping/rest.openapi.json`,
            endpoint: baseUrl,
          },
        ],
      },
      capabilities: {
        'dev.ucp.shopping.checkout': [
          {
            version: UCP_VERSION,
            spec: `https://ucp.dev/${UCP_VERSION}/specification/shopping/checkout`,
            schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/checkout.json`,
          },
        ],
      },
      payment_handlers: {},
    },
  }
}

function checkoutBody(session: CheckoutSession): Record<string, unknown> {
  const lineItems = [
    {
      id: 'li_1',
      item: { id: 'item_123', title: 'Reference T-Shirt', price: 2500 },
      quantity: 2,
      totals: [
        { type: 'subtotal', amount: 5000 },
        { type: 'total', amount: 5000 },
      ],
    },
  ]
  return {
    ucp: {
      version: UCP_VERSION,
      capabilities: { 'dev.ucp.shopping.checkout': [{ version: UCP_VERSION }] },
      payment_handlers: {
        'dev.ucp.common.payment': [{ id: PAYMENT_HANDLER_ID, version: UCP_VERSION }],
      },
    },
    id: session.id,
    status: session.status,
    currency: 'USD',
    line_items: lineItems,
    totals: [
      { type: 'subtotal', amount: 5000 },
      { type: 'tax', amount: 400 },
      { type: 'total', amount: 5400 },
    ],
    ...(session.status === 'incomplete' && !session.buyer
      ? {
          messages: [
            {
              type: 'error',
              code: 'missing',
              path: '$.buyer.email',
              content: 'Buyer email is required',
              severity: 'recoverable',
            },
          ],
        }
      : {}),
    ...(session.buyer ? { buyer: session.buyer } : {}),
    ...(session.status === 'completed' && session.orderId
      ? {
          order: {
            id: session.orderId,
            permalink_url: `https://business.example/orders/${session.orderId}`,
          },
        }
      : {}),
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  const text = Buffer.concat(chunks).toString('utf8')
  return text ? JSON.parse(text) : {}
}

function headerValue(req: IncomingMessage, name: string): string | null {
  const value = req.headers[name]
  if (Array.isArray(value)) return value[0] ?? null
  return value ?? null
}

// ── Runtime fakes ──────────────────────────────────────────────────────

interface RuntimeFakes {
  submissions: AtribRecord[]
  restore(): void
}

/**
 * Capture log submissions in memory and make record timestamps and session
 * ids deterministic. Requests to the local business pass through to the real
 * fetch.
 */
function installRuntimeFakes(businessBaseUrl: string): RuntimeFakes {
  const submissions: AtribRecord[] = []
  const originalFetch = globalThis.fetch
  const originalNow = Date.now
  const originalGetRandomValues = globalThis.crypto.getRandomValues.bind(globalThis.crypto)
  // One fixed clock reading. The HTTP stack also reads Date.now, a varying
  // number of times, so a ticking fake would make record bytes differ by run.
  const now = 1_790_000_000_000
  let randomByte = 0x20
  Date.now = () => now
  Object.defineProperty(globalThis.crypto, 'getRandomValues', {
    configurable: true,
    value: <T extends ArrayBufferView>(array: T): T => {
      const view = new Uint8Array(array.buffer, array.byteOffset, array.byteLength)
      for (let index = 0; index < view.length; index++) {
        view[index] = (randomByte + index) & 0xff
      }
      randomByte = (randomByte + view.length) & 0xff
      return array
    },
  })
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.startsWith(businessBaseUrl)) return originalFetch(input, init)
    const bodyText = typeof init?.body === 'string' ? init.body : undefined
    if (bodyText) submissions.push(JSON.parse(bodyText) as AtribRecord)
    return new Response(
      JSON.stringify({
        log_index: submissions.length,
        checkpoint: 'log.local.test/v1\n2\nrootHashBase64\n',
        inclusion_proof: [],
        leaf_hash: 'leafHashBase64',
      }),
      { status: 200 },
    )
  }
  return {
    submissions,
    restore() {
      globalThis.fetch = originalFetch
      Date.now = originalNow
      Object.defineProperty(globalThis.crypto, 'getRandomValues', {
        configurable: true,
        value: originalGetRandomValues,
      })
    },
  }
}

// ── Helpers ────────────────────────────────────────────────────────────

function transactionRecords(submissions: AtribRecord[]): AtribRecord[] {
  return submissions.filter((record) => record.event_type === TRANSACTION_EVENT_TYPE)
}

function totalOf(body: Record<string, unknown>): number {
  const totals = body['totals'] as Array<{ type: string; amount: number }>
  return totals.find((total) => total.type === 'total')?.amount ?? 0
}

function recordHash(record: AtribRecord): Sha256Uri {
  return `sha256:${createHash('sha256').update(canonicalRecord(record)).digest('hex')}`
}

function hashJson(value: unknown): Sha256Uri {
  return `sha256:${createHash('sha256').update(stableJson(value)).digest('hex')}`
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, sortJson(item)]),
    )
  }
  return value
}

const result = await runUcpCheckoutReference()
// eslint-disable-next-line no-console -- the proof prints its result for the packet and the test
console.log(JSON.stringify(result, null, 2))
