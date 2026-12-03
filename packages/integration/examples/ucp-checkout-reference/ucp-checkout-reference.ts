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
// §2.2) with the rest of the agent's outbound trace headers, and every
// state-changing request carries a UCP `Idempotency-Key`. Only step 5 is a
// completed transaction, so only step 5 makes the agent sign a Path 2
// transaction record (payments profile §2.2, §3). The business checks that the
// record names its own order and the context it saw, then signs the same
// canonical bytes (§1.7.6, D052, D107), and the verifier counts two distinct
// trusted signers.
//
// Nothing here moves money. The business is a local HTTP server on 127.0.0.1;
// the payment instrument and buyer details are placeholders and leave the
// result only as HMAC commitments (spec §8.3 hmac-sha256).

import { createHash, createHmac } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { atrib, detectTransaction } from '@atrib/agent'
import canonicalize from 'canonicalize'
import {
  base64urlEncode,
  canonicalRecord,
  computeContentId,
  signTransactionAttestation,
  signTransactionRecord,
  type AtribRecord,
} from '@atrib/mcp'
import { isTrustedCrossAttested, verifyRecord } from '@atrib/verify'
import * as ed from '@noble/ed25519'

type Sha256Uri = `sha256:${string}`
type HmacUri = `hmac-sha256:${string}`

const UCP_VERSION = '2026-08-25'
const AGENT_PRIVATE_KEY = new Uint8Array(32).fill(42)
const BUSINESS_PRIVATE_KEY = new Uint8Array(32).fill(9)
const SESSION_TOKEN = 'ucp-checkout-reference'
// The UCP-Agent profile URL points to the platform's /.well-known/ucp.
const PLATFORM_PROFILE = 'https://platform.example/.well-known/ucp'
const TRANSACTION_EVENT_TYPE = 'https://atrib.dev/v1/types/transaction'
const LOG_ENDPOINT = 'https://log.local.test/v1/records'
// Handlers live in the vendor's own reverse-domain namespace; `dev.ucp.*` is
// reserved for handlers the UCP governing body sanctions.
const PAYMENT_HANDLER_NAMESPACE = 'example.business.reference_payment'
const PAYMENT_HANDLER_ID = 'reference_handler_1'
const STABLE_ORIGIN = 'http://business.local'
const BUSINESS_SITE = 'https://business.example'
// Key for the packet's HMAC commitments (§8.3 hmac-sha256). A real integration
// keeps this key private; here it is fixed so the packet is reproducible, which
// also means anyone with the source can test guesses against it.
const COMMITMENT_KEY = new Uint8Array(32).fill(7)
// Outbound meta the interceptor returns that travels as HTTP headers.
const TRACE_HEADERS = ['X-atrib-Context', 'traceparent', 'baggage', 'tracestate', 'X-Atrib-Chain']
// Response headers that could carry a business-side atrib token (§5.4.4).
const RESPONSE_TRACE_HEADERS = ['tracestate', 'X-Atrib-Chain']
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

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

interface LineItemInput {
  item: { id: string }
  quantity: number
}

interface CheckoutSession {
  id: string
  status: CheckoutStatus
  lineItems: LineItemInput[]
  buyer?: { email?: unknown; [field: string]: unknown }
  orderId?: string
  /** The X-atrib-Context the business saw when the checkout was created. */
  atribContext: string | null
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
  response_hmac: HmacUri
}

/**
 * Probes the business answers after the main flow. Most request-rule probes
 * run on a second checkout the agent never touches. Two only need a refusal
 * (a missing Request-Id, and an Update key reused on another checkout), so
 * they target the agent's completed checkout, which they cannot change. The
 * record probes offer altered copies of the agent's record, and a second
 * separately signed record, against the agent's checkout. Each checks the
 * specific refusal, not just that something failed.
 */
export interface BusinessChecks {
  idempotent_replay_returns_stored_result: boolean
  reused_key_with_different_body_refused: boolean
  missing_idempotency_key_refused: boolean
  malformed_idempotency_key_refused: boolean
  missing_request_id_refused: boolean
  key_reused_on_another_checkout_refused: boolean
  keys_scoped_per_platform: boolean
  update_during_complete_in_progress_refused: boolean
  buyer_without_email_left_incomplete: boolean
  complete_without_advertised_instrument_refused: boolean
  buyer_email_not_string_refused: boolean
  record_with_other_content_id_refused: boolean
  record_with_other_context_id_refused: boolean
  record_with_broken_agent_signature_refused: boolean
  second_record_for_the_order_refused: boolean
}

export interface UcpCheckoutReferenceResult {
  ok: boolean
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
    required_headers: readonly ['UCP-Agent', 'Request-Id', 'Idempotency-Key']
    idempotency_keys_sent: number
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
    negative_controls: {
      business_key_untrusted_sybil_suspected: boolean
      agent_signature_alone_cross_attestation_missing: boolean
    }
  }
  business_checks: BusinessChecks
  checkout_facts: {
    commitment_scheme: 'hmac-sha256'
    checkout_id_hmac: HmacUri
    order_id_hmac: HmacUri
    order_permalink_hmac: HmacUri
    buyer_hmac: HmacUri
    payment_instrument_hmac: HmacUri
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
    business_enforces_ucp_request_rules: boolean
    business_checked_record_before_signing: boolean
    counterparty_attested_same_transaction_bytes: boolean
    verifier_counts_two_trusted_signers: boolean
    verifier_flags_untrusted_and_missing_counterparty: boolean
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
  let fakes: RuntimeFakes | undefined
  try {
    fakes = installRuntimeFakes(business.baseUrl)
    const { submissions } = fakes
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
    let idempotencyKeysSent = 0
    let endpoint = business.baseUrl

    const call = async (
      operation: UcpCheckoutStep['operation'],
      method: UcpCheckoutStep['method'],
      path: string,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      // The interceptor returns X-atrib-Context on every call (§1.5.3.1),
      // plus traceparent and baggage, and the chain token once one exists.
      // Over HTTP they all travel as request headers.
      const meta = await interceptor.onBeforeToolCall('checkout', {})
      const atribContext =
        typeof meta['X-atrib-Context'] === 'string' ? meta['X-atrib-Context'] : undefined
      const traceHeaders = Object.fromEntries(
        TRACE_HEADERS.flatMap((name) =>
          typeof meta[name] === 'string' ? [[name, meta[name] as string]] : [],
        ),
      )
      // UCP: every request carries a Request-Id, and state-changing ones an
      // Idempotency-Key that a retry of the same operation reuses.
      const idempotencyKey =
        method === 'GET' ? undefined : referenceUuid(`idempotency-${String(++idempotencyKeysSent)}`)
      const headers: Record<string, string> = {
        'UCP-Agent': `profile="${PLATFORM_PROFILE}"`,
        'Request-Id': referenceUuid(`request-${String(steps.length + 1)}`),
        ...traceHeaders,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      }
      const url = `${operation === 'discover' ? business.baseUrl : endpoint}${path}`
      const response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const json = (await response.json()) as Record<string, unknown>
      const detection = detectTransaction('checkout', json)
      // Hand the response's trace headers back so a business running
      // @atrib/mcp could return its own token (Path 1). This one returns none,
      // so the agent takes Path 2.
      const responseMeta = Object.fromEntries(
        RESPONSE_TRACE_HEADERS.flatMap((name) => {
          const value = response.headers.get(name)
          return value === null ? [] : [[name, value]]
        }),
      )
      interceptor.onAfterToolResponse('checkout', json, responseMeta, {
        headers: Object.fromEntries(response.headers.entries()),
        serverUrl: url,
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
        // The business listens on a random local port; commit with a stable origin.
        response_hmac: commit(
          JSON.parse(JSON.stringify(json).replaceAll(business.baseUrl, STABLE_ORIGIN)),
        ),
      })
      transactionCountAfterStep.push(transactionRecords(submissions).length)
      if (status === 'completed') completedBody = json
      return json
    }

    const profile = await call('discover', 'GET', '/.well-known/ucp')
    // rest.md "Base URL": checkout calls go to the endpoint the profile names.
    endpoint = discoveredEndpoint(profile, business.baseUrl)
    const lineItems: LineItemInput[] = [{ item: { id: 'item_123' }, quantity: 2 }]
    const created = await call('create', 'POST', '/checkout-sessions', { line_items: lineItems })
    const checkoutId = String(created['id'])
    // Update Checkout replaces the whole resource, so the platform resends the
    // line items with the buyer it adds.
    await call('update', 'PUT', `/checkout-sessions/${checkoutId}`, {
      line_items: lineItems,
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
    // Accepted completion: while complete_in_progress, the platform observes
    // with Get Checkout and never calls Complete again. It stops reading once
    // the checkout is completed; see the README on repeated reads.
    await call('get', 'GET', `/checkout-sessions/${checkoutId}`)

    // The agent's run ends here; later requests are business probes.
    const flowRequests = business.log.requests.slice()

    if (!completedBody) throw new Error('expected the checkout to reach completed')
    const order = completedBody['order'] as { id: string; permalink_url: string }

    const transactions = transactionRecords(submissions)
    const agentTransactionRecord = transactions[0]
    if (!agentTransactionRecord || transactions.length !== 1) {
      throw new Error(
        `expected exactly one agent-side UCP transaction record, got ${transactions.length}`,
      )
    }

    // The business checks the record against its own checkout, then signs
    // the same canonical transaction bytes (§1.7.6, D107).
    const businessSigner = await business.counterSign(checkoutId, agentTransactionRecord)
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

    // Negative controls (D149, D052): with the business key left out of the
    // trust set the second signer is untrusted, and with the agent signature
    // alone the counterparty is missing.
    const untrustedBusiness = await verifyRecord(counterpartyAttested, {
      trustedCreatorKeys: [agentKey],
    })
    const agentOnly = await verifyRecord(agentTransactionRecord, {
      trustedCreatorKeys: [agentKey, businessKey],
    })
    const businessChecks = await probeBusiness(
      endpoint,
      business,
      checkoutId,
      agentTransactionRecord,
    )

    const negativeControls = {
      business_key_untrusted_sybil_suspected:
        untrustedBusiness.cross_attestation?.sybil_suspected === true &&
        !isTrustedCrossAttested(untrustedBusiness.cross_attestation),
      agent_signature_alone_cross_attestation_missing:
        agentOnly.cross_attestation?.missing === true &&
        !isTrustedCrossAttested(agentOnly.cross_attestation),
    }

    // Discrimination check: the same completed body with the `ucp` envelope
    // removed is an ACP-shaped completion (payments profile §2.2).
    const { ucp: _ucp, ...withoutEnvelope } = completedBody
    const acpDetection = detectTransaction('checkout', withoutEnvelope)

    const expectedContentId = computeContentId(order.permalink_url, 'checkout') as Sha256Uri
    const contextId = interceptor.getSessionPolicyRecord()?.context_id
    const completeIndex = steps.findIndex((step) => step.operation === 'complete')
    const getIndex = steps.findIndex((step) => step.operation === 'get')

    const proof: UcpCheckoutReferenceResult['proof'] = {
      every_ucp_request_carried_atrib_context: flowRequests.every(
        (request) => request.atrib_context !== null,
      ),
      business_saw_session_context_id: flowRequests.every(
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
      business_enforces_ucp_request_rules:
        businessChecks.idempotent_replay_returns_stored_result &&
        businessChecks.reused_key_with_different_body_refused &&
        businessChecks.missing_idempotency_key_refused &&
        businessChecks.malformed_idempotency_key_refused &&
        businessChecks.missing_request_id_refused &&
        businessChecks.key_reused_on_another_checkout_refused &&
        businessChecks.keys_scoped_per_platform &&
        businessChecks.update_during_complete_in_progress_refused &&
        businessChecks.buyer_without_email_left_incomplete &&
        businessChecks.complete_without_advertised_instrument_refused &&
        businessChecks.buyer_email_not_string_refused,
      business_checked_record_before_signing:
        business.counterSigned.includes(checkoutId) &&
        businessChecks.record_with_other_content_id_refused &&
        businessChecks.record_with_other_context_id_refused &&
        businessChecks.record_with_broken_agent_signature_refused &&
        businessChecks.second_record_for_the_order_refused,
      counterparty_attested_same_transaction_bytes:
        (crossAttestation?.signers_valid ?? 0) === 2 && verification.signatureOk,
      verifier_counts_two_trusted_signers:
        crossAttestation?.trust_evaluated === true &&
        isTrustedCrossAttested(crossAttestation) &&
        crossAttestation.sybil_suspected === false,
      verifier_flags_untrusted_and_missing_counterparty:
        negativeControls.business_key_untrusted_sybil_suspected &&
        negativeControls.agent_signature_alone_cross_attestation_missing,
    }

    return {
      ok:
        Object.values(proof).every(Boolean) &&
        agentTransactionRecord.content_id === expectedContentId &&
        agentTransactionRecord.context_id === contextId &&
        (interceptor.getSessionPolicyRecord()?.warnings.includes('transaction_emitted_by_agent') ??
          false),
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
        required_headers: ['UCP-Agent', 'Request-Id', 'Idempotency-Key'],
        idempotency_keys_sent: idempotencyKeysSent,
        statuses_observed: steps
          .map((step) => step.checkout_status)
          .filter((status): status is CheckoutStatus => status !== null),
        ucp_requests: flowRequests.length,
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
        negative_controls: negativeControls,
      },
      business_checks: businessChecks,
      checkout_facts: {
        commitment_scheme: 'hmac-sha256',
        checkout_id_hmac: commit({ checkout_id: checkoutId }),
        order_id_hmac: commit({ order_id: order.id }),
        order_permalink_hmac: commit({ permalink_url: order.permalink_url }),
        buyer_hmac: commit(BUYER),
        payment_instrument_hmac: commit(INSTRUMENT_CREDENTIAL),
        currency: 'USD',
        total_minor_units: totalOf(completedBody),
      },
      proof,
      privacy: {
        raw_buyer_details_omitted: true,
        raw_payment_credential_omitted: true,
        raw_checkout_bodies_omitted: true,
      },
      caveats: [
        'The business is a local reference server shaped after the UCP v2026-08-25 REST binding. It is not a UCP conformance test: it runs over plain HTTP on 127.0.0.1, where the binding requires HTTPS with TLS 1.3, and it does not sign messages.',
        'No payment handler runs and no funds move. The instrument and buyer are placeholders.',
        'The business counter-signs in process, after checking that the record names its own order permalink and the context it saw. UCP defines no channel for returning an atrib attestation, so a real integration chooses its own.',
        'The agent signs a transaction for every completed checkout it reads, so a platform that reads a completed checkout twice signs two records for one order. This run reads it once.',
        'Commitments use HMAC-SHA256 under a fixed key in the example source, so they hide nothing from someone holding the source. A real integration keeps the key private.',
        'The transaction record commits to the order permalink through content_id, a plain hash anyone who can guess the permalink can confirm. Amounts, items and buyer details stay outside the signed record.',
      ],
    }
  } finally {
    try {
      fakes?.restore()
    } finally {
      await business.close()
    }
  }
}

// ── Business probes ────────────────────────────────────────────────────

async function probeBusiness(
  endpoint: string,
  business: Business,
  checkoutId: string,
  record: AtribRecord,
): Promise<BusinessChecks> {
  let probe = 0
  const request = async (
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    body: unknown,
    idempotencyKey: string | null,
    options: { requestId?: boolean; profile?: string } = {},
  ): Promise<{ status: number; json: Record<string, unknown> }> => {
    const response = await fetch(`${endpoint}${path}`, {
      method,
      headers: {
        'UCP-Agent': `profile="${options.profile ?? PLATFORM_PROFILE}"`,
        ...(options.requestId === false
          ? {}
          : { 'Request-Id': referenceUuid(`probe-request-${String(++probe)}`) }),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: response.status, json: (await response.json()) as Record<string, unknown> }
  }
  const lineItems: LineItemInput[] = [{ item: { id: 'item_123' }, quantity: 1 }]
  const createKey = referenceUuid('probe-create')
  const updateKey = referenceUuid('probe-update-1')

  const first = await request('POST', '/checkout-sessions', { line_items: lineItems }, createKey)
  const replay = await request('POST', '/checkout-sessions', { line_items: lineItems }, createKey)
  const conflict = await request(
    'POST',
    '/checkout-sessions',
    { line_items: [{ item: { id: 'item_123' }, quantity: 3 }] },
    createKey,
  )
  // The same key from another platform is a different client's key.
  const otherPlatform = await request(
    'POST',
    '/checkout-sessions',
    { line_items: lineItems },
    createKey,
    { profile: 'https://other-platform.example/.well-known/ucp' },
  )
  const noKey = await request('POST', '/checkout-sessions', { line_items: lineItems }, null)
  const badKey = await request(
    'POST',
    '/checkout-sessions',
    { line_items: lineItems },
    'not-a-uuid',
  )
  const noRequestId = await request('GET', `/checkout-sessions/${checkoutId}`, undefined, null, {
    requestId: false,
  })

  const probeId = String(first.json['id'])
  // A buyer with no email is a valid UCP buyer, so the business answers with
  // the checkout, still incomplete, and says what is missing.
  const noEmail = await request(
    'PUT',
    `/checkout-sessions/${probeId}`,
    { line_items: lineItems, buyer: { first_name: BUYER.first_name } },
    referenceUuid('probe-update-no-email'),
  )
  const noEmailMessages = (noEmail.json['messages'] ?? []) as Array<{
    code?: string
    path?: string
  }>
  // An email that is present but not a string breaks buyer.json, so it is
  // refused rather than reported as missing.
  const badEmail = await request(
    'PUT',
    `/checkout-sessions/${probeId}`,
    { line_items: lineItems, buyer: { email: 42 } },
    referenceUuid('probe-update-bad-email'),
  )
  await request(
    'PUT',
    `/checkout-sessions/${probeId}`,
    { line_items: lineItems, buyer: BUYER },
    updateKey,
  )
  // This business binds a key to the checkout it was first used on, which is
  // stricter than UCP's match on body bytes: the same Update key and body on
  // another checkout is refused, not replayed.
  const crossCheckout = await request(
    'PUT',
    `/checkout-sessions/${checkoutId}`,
    { line_items: lineItems, buyer: BUYER },
    updateKey,
  )
  const instrument = {
    id: 'instr_reference_2',
    handler_id: PAYMENT_HANDLER_ID,
    type: 'card',
    selected: true,
    credential: INSTRUMENT_CREDENTIAL,
  }
  const wrongHandler = await request(
    'POST',
    `/checkout-sessions/${probeId}/complete`,
    { payment: { instruments: [{ ...instrument, handler_id: 'unadvertised_handler' }] } },
    referenceUuid('probe-complete-wrong-handler'),
  )
  await request(
    'POST',
    `/checkout-sessions/${probeId}/complete`,
    {
      payment: {
        instruments: [
          {
            id: 'instr_reference_2',
            handler_id: PAYMENT_HANDLER_ID,
            type: 'card',
            selected: true,
            credential: INSTRUMENT_CREDENTIAL,
          },
        ],
      },
    },
    referenceUuid('probe-complete'),
  )
  const lateUpdate = await request(
    'PUT',
    `/checkout-sessions/${probeId}`,
    { line_items: lineItems },
    referenceUuid('probe-update-2'),
  )
  const lateMessages = (lateUpdate.json['messages'] ?? []) as Array<{ code?: string }>

  // Each record probe expects one specific refusal, so a check that fails
  // for another reason does not count.
  const refusedFor = async (altered: AtribRecord, reason: RefusalReason): Promise<boolean> =>
    business.counterSign(checkoutId, altered).then(
      () => false,
      (err: unknown) => err instanceof AttestationRefused && err.reason === reason,
    )

  return {
    idempotent_replay_returns_stored_result:
      first.status === 201 && replay.status === 201 && replay.json['id'] === first.json['id'],
    reused_key_with_different_body_refused:
      conflict.status === 409 && conflict.json['code'] === 'idempotency_conflict',
    missing_idempotency_key_refused:
      noKey.status === 400 && noKey.json['code'] === 'idempotency_key_required',
    malformed_idempotency_key_refused:
      badKey.status === 400 && badKey.json['code'] === 'idempotency_key_invalid',
    missing_request_id_refused:
      noRequestId.status === 400 && noRequestId.json['code'] === 'request_id_required',
    key_reused_on_another_checkout_refused:
      crossCheckout.status === 409 && crossCheckout.json['code'] === 'idempotency_conflict',
    keys_scoped_per_platform:
      otherPlatform.status === 201 && otherPlatform.json['id'] !== first.json['id'],
    update_during_complete_in_progress_refused:
      lateUpdate.status === 200 &&
      lateUpdate.json['status'] === 'complete_in_progress' &&
      lateUpdate.json['buyer'] !== undefined &&
      lateMessages.some((message) => message.code === 'invalid_state'),
    buyer_without_email_left_incomplete:
      noEmail.status === 200 &&
      noEmail.json['status'] === 'incomplete' &&
      noEmailMessages.some(
        (message) => message.code === 'missing' && message.path === '$.buyer.email',
      ),
    complete_without_advertised_instrument_refused:
      wrongHandler.status === 400 && wrongHandler.json['code'] === 'invalid_request',
    buyer_email_not_string_refused:
      badEmail.status === 400 && badEmail.json['code'] === 'invalid_request',
    record_with_other_content_id_refused: await refusedFor(
      {
        ...record,
        content_id: computeContentId(`${BUSINESS_SITE}/orders/ord_other`, 'checkout'),
      } as AtribRecord,
      'content_id_mismatch',
    ),
    record_with_other_context_id_refused: await refusedFor(
      { ...record, context_id: '0'.repeat(32) } as AtribRecord,
      'context_id_mismatch',
    ),
    record_with_broken_agent_signature_refused: await refusedFor(
      { ...record, timestamp: record.timestamp + 1 } as AtribRecord,
      'agent_signature_invalid',
    ),
    second_record_for_the_order_refused: await refusedFor(
      await signTransactionRecord(
        { ...record, timestamp: record.timestamp + 1, signers: [] } as AtribRecord,
        AGENT_PRIVATE_KEY,
      ),
      'already_attested',
    ),
  }
}

// ── The local UCP business ─────────────────────────────────────────────

interface Business {
  baseUrl: string
  log: BusinessLog
  /** Checkout ids whose transaction record the business checked and signed. */
  counterSigned: string[]
  counterSign(checkoutId: string, record: AtribRecord): Promise<SignerEntry>
  close(): Promise<void>
}

type SignerEntry = Awaited<ReturnType<typeof signTransactionAttestation>>

async function startBusiness(): Promise<Business> {
  const sessions = new Map<string, CheckoutSession>()
  const log: BusinessLog = { policyLookups: 0, requests: [] }
  const counterSigned: string[] = []
  const attestedOrders = new Set<string>()
  const idempotent = new Map<
    string,
    { path: string; bodyHash: string; status: number; response: unknown }
  >()
  let nextId = 1
  let baseUrl = ''

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (err instanceof BadRequest) {
        protocolError(res, 400, 'invalid_request', err.message)
        return
      }
      // Details go to stderr; the response carries no error text or stack.
      process.stderr.write(`ucp-checkout-reference: internal error: ${String(err)}\n`)
      protocolError(res, 500, 'internal_error', 'Internal error')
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
      protocolError(res, 400, 'invalid_profile_url', 'UCP-Agent header is required')
      return
    }
    const requestId = headerValue(req, 'request-id')
    if (!requestId) {
      protocolError(res, 400, 'request_id_required', 'Request-Id header is required')
      return
    }
    if (!UUID.test(requestId)) {
      protocolError(res, 400, 'request_id_invalid', 'Request-Id must be a UUID')
      return
    }
    const rawBody = method === 'GET' ? Buffer.alloc(0) : await readBody(req)
    const body = method === 'GET' ? undefined : parseJson(rawBody.toString('utf8'))
    // Idempotency-Key (rest.md; signatures.md replay protection): required on
    // state changes and unique per client and operation type. A duplicate
    // with the same body bytes replays the stored result; a reused key with
    // other bytes is refused.
    const idempotencyKey = method === 'GET' ? null : headerValue(req, 'idempotency-key')
    if (method !== 'GET' && !idempotencyKey) {
      protocolError(res, 400, 'idempotency_key_required', 'Idempotency-Key header is required')
      return
    }
    if (idempotencyKey && !UUID.test(idempotencyKey)) {
      protocolError(res, 400, 'idempotency_key_invalid', 'Idempotency-Key must be a UUID')
      return
    }
    const operation = `${method} ${url.pathname.replace(/chk_[a-z0-9]+/u, '{id}')}`
    const replayKey = idempotencyKey
      ? `${headerValue(req, 'ucp-agent') ?? ''} ${operation} ${idempotencyKey}`
      : null
    const bodyHash = createHash('sha256').update(rawBody).digest('hex')
    const stored = replayKey ? idempotent.get(replayKey) : undefined
    if (stored) {
      // UCP matches a repeated key on the body bytes. This business also binds
      // the key to the checkout it was first used on, so the same key on
      // another checkout is refused even with the same body.
      if (stored.path !== url.pathname || stored.bodyHash !== bodyHash) {
        protocolError(
          res,
          409,
          'idempotency_conflict',
          'Idempotency-Key reused with a different request',
        )
        return
      }
      send(res, stored.status, stored.response)
      return
    }
    const reply = (status: number, response: unknown): void => {
      if (replayKey) idempotent.set(replayKey, { path: url.pathname, bodyHash, status, response })
      send(res, status, response)
    }
    const match = /^\/checkout-sessions(?:\/(chk_[a-z0-9]+))?(\/complete)?$/u.exec(url.pathname)
    if (!match) {
      protocolError(res, 404, 'not_found', 'not found')
      return
    }
    const [, id, complete] = match
    if (!id) {
      if (complete || method !== 'POST') {
        protocolError(res, 404, 'not_found', 'not found')
        return
      }
      const session: CheckoutSession = {
        id: `chk_ref${String(nextId++).padStart(4, '0')}`,
        status: 'incomplete',
        lineItems: lineItemsOf(body),
        atribContext: headerValue(req, 'x-atrib-context'),
      }
      sessions.set(session.id, session)
      reply(201, checkoutBody(session))
      return
    }
    const session = sessions.get(id)
    if (!session) {
      protocolError(res, 404, 'not_found', 'unknown checkout')
      return
    }
    if (method === 'PUT' && !complete) {
      if (session.status === 'complete_in_progress' || isTerminal(session.status)) {
        // rest.md "Update Checkout": leave the checkout unchanged and say why.
        reply(
          200,
          checkoutBody(session, [
            recoverable('invalid_state', `Checkout is ${session.status} and cannot be updated`),
          ]),
        )
        return
      }
      // Full replacement: the supplied resource replaces the session state.
      const update = (body ?? {}) as { buyer?: unknown }
      const buyer = update.buyer
      if (
        buyer !== undefined &&
        (typeof buyer !== 'object' || buyer === null || Array.isArray(buyer))
      ) {
        throw new BadRequest('buyer must be an object')
      }
      // buyer.json allows a buyer without email, but an email that is present must be a string.
      if (
        typeof buyer === 'object' &&
        buyer !== null &&
        'email' in buyer &&
        typeof buyer.email !== 'string'
      ) {
        throw new BadRequest('buyer.email must be a string')
      }
      session.lineItems = lineItemsOf(body)
      if (buyer !== undefined) session.buyer = buyer as NonNullable<CheckoutSession['buyer']>
      else delete session.buyer
      // The business needs the buyer's email before payment.
      session.status =
        typeof session.buyer?.email === 'string' ? 'ready_for_complete' : 'incomplete'
      reply(200, checkoutBody(session))
      return
    }
    if (method === 'POST' && complete) {
      if (session.status !== 'ready_for_complete') {
        reply(
          200,
          checkoutBody(session, [
            recoverable('invalid_state', `Checkout is ${session.status}, not ready_for_complete`),
          ]),
        )
        return
      }
      // One selected instrument for the advertised handler, with a credential.
      const instruments = (body as { payment?: { instruments?: unknown } } | null)?.payment
        ?.instruments
      const selected = Array.isArray(instruments)
        ? (
            instruments as Array<{ selected?: unknown; handler_id?: unknown; credential?: unknown }>
          ).filter((instrument) => instrument?.selected === true)
        : []
      if (
        selected.length !== 1 ||
        selected[0]?.handler_id !== PAYMENT_HANDLER_ID ||
        typeof selected[0].credential !== 'object' ||
        selected[0].credential === null
      ) {
        throw new BadRequest('payment needs one selected instrument for the advertised handler')
      }
      // Accepted for asynchronous processing: no order yet.
      session.status = 'complete_in_progress'
      reply(200, checkoutBody(session))
      return
    }
    if (method === 'GET' && !complete) {
      // Processing finishes before the platform's next Get Checkout.
      if (session.status === 'complete_in_progress') {
        session.status = 'completed'
        session.orderId = `ord_ref${session.id.slice(-4)}`
      }
      reply(200, checkoutBody(session))
      return
    }
    protocolError(res, 405, 'method_not_allowed', 'method not allowed')
  }

  async function counterSign(checkoutId: string, record: AtribRecord): Promise<SignerEntry> {
    // The business signs only a record that describes its own completed order
    // in the context it saw on the checkout's requests, under a valid agent
    // signature, and only once per order.
    const session = sessions.get(checkoutId)
    if (!session || session.status !== 'completed' || !session.orderId) {
      throw new AttestationRefused('no_completed_checkout')
    }
    if (record.event_type !== TRANSACTION_EVENT_TYPE) {
      throw new AttestationRefused('not_a_transaction')
    }
    if (record.content_id !== computeContentId(permalinkOf(session.orderId), 'checkout')) {
      throw new AttestationRefused('content_id_mismatch')
    }
    if (record.context_id !== session.atribContext) {
      throw new AttestationRefused('context_id_mismatch')
    }
    if (!(await verifyRecord(record)).signatureOk) {
      throw new AttestationRefused('agent_signature_invalid')
    }
    if (attestedOrders.has(session.orderId)) {
      throw new AttestationRefused('already_attested')
    }
    const signer = await signTransactionAttestation(record, BUSINESS_PRIVATE_KEY)
    attestedOrders.add(session.orderId)
    counterSigned.push(checkoutId)
    return signer
  }

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    baseUrl,
    log,
    counterSigned,
    counterSign,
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
      payment_handlers: {
        [PAYMENT_HANDLER_NAMESPACE]: [{ id: PAYMENT_HANDLER_ID, version: UCP_VERSION }],
      },
    },
  }
}

function checkoutBody(
  session: CheckoutSession,
  extraMessages: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
  const lineItems = session.lineItems.map((input, index) => ({
    id: `li_${String(index + 1)}`,
    item: { id: input.item.id, title: 'Reference T-Shirt', price: 2500 },
    quantity: input.quantity,
    totals: [
      { type: 'subtotal', amount: 2500 * input.quantity },
      { type: 'total', amount: 2500 * input.quantity },
    ],
  }))
  const subtotal = lineItems.reduce((sum, item) => sum + 2500 * item.quantity, 0)
  const tax = Math.round(subtotal * 0.08)
  const messages = [
    ...(session.status === 'incomplete' && typeof session.buyer?.email !== 'string'
      ? [
          {
            type: 'error',
            code: 'missing',
            path: '$.buyer.email',
            content: 'Buyer email is required',
            severity: 'recoverable',
          },
        ]
      : []),
    ...extraMessages,
  ]
  return {
    ucp: {
      version: UCP_VERSION,
      capabilities: { 'dev.ucp.shopping.checkout': [{ version: UCP_VERSION }] },
      payment_handlers: {
        [PAYMENT_HANDLER_NAMESPACE]: [{ id: PAYMENT_HANDLER_ID, version: UCP_VERSION }],
      },
    },
    id: session.id,
    status: session.status,
    currency: 'USD',
    line_items: lineItems,
    totals: [
      { type: 'subtotal', amount: subtotal },
      { type: 'tax', amount: tax },
      { type: 'total', amount: subtotal + tax },
    ],
    links: [
      { type: 'privacy_policy', url: `${BUSINESS_SITE}/privacy` },
      { type: 'terms_of_service', url: `${BUSINESS_SITE}/terms` },
    ],
    ...(messages.length > 0 ? { messages } : {}),
    ...(session.buyer ? { buyer: session.buyer } : {}),
    // continue_url SHOULD be present on non-terminal statuses and omitted on
    // terminal ones.
    ...(isTerminal(session.status)
      ? {}
      : { continue_url: `${BUSINESS_SITE}/checkout/${session.id}` }),
    ...(session.status === 'completed' && session.orderId
      ? { order: { id: session.orderId, permalink_url: permalinkOf(session.orderId) } }
      : {}),
  }
}

function lineItemsOf(body: unknown): LineItemInput[] {
  const items = (body as { line_items?: unknown } | null)?.line_items
  if (!Array.isArray(items) || items.length === 0) {
    throw new BadRequest('line_items is required')
  }
  return items.map((item) => {
    const entry = item as { item?: { id?: unknown }; quantity?: unknown }
    if (
      typeof entry.item?.id !== 'string' ||
      typeof entry.quantity !== 'number' ||
      !Number.isInteger(entry.quantity) ||
      entry.quantity < 1
    ) {
      throw new BadRequest('each line item needs item.id and an integer quantity of at least 1')
    }
    return { item: { id: entry.item.id }, quantity: entry.quantity }
  })
}

function permalinkOf(orderId: string): string {
  return `${BUSINESS_SITE}/orders/${orderId}`
}

function isTerminal(status: CheckoutStatus): boolean {
  return status === 'completed' || status === 'canceled'
}

function recoverable(code: string, content: string): Record<string, unknown> {
  return { type: 'error', code, content, severity: 'recoverable' }
}

/** UCP protocol error: an HTTP status with a JSON `code` and `content`. */
function protocolError(res: ServerResponse, status: number, code: string, content: string): void {
  send(res, status, { code, content })
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks)
}

function parseJson(text: string): unknown {
  if (!text) return {}
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new BadRequest('request body is not JSON')
  }
}

class BadRequest extends Error {}

type RefusalReason =
  | 'no_completed_checkout'
  | 'not_a_transaction'
  | 'content_id_mismatch'
  | 'context_id_mismatch'
  | 'agent_signature_invalid'
  | 'already_attested'

class AttestationRefused extends Error {
  constructor(readonly reason: RefusalReason) {
    super(`refused to counter-sign: ${reason}`)
  }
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
  const businessOrigin = new URL(businessBaseUrl).origin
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
    if (new URL(url).origin === businessOrigin) return originalFetch(input, init)
    if (!url.startsWith(LOG_ENDPOINT)) {
      throw new Error(`unexpected request outside the reference run: ${url}`)
    }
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

/** HMAC-SHA256 commitment (§8.3) over the value's JCS bytes (RFC 8785). */
function commit(value: unknown): HmacUri {
  return `hmac-sha256:${createHmac('sha256', COMMITMENT_KEY).update(jcs(value)).digest('hex')}`
}

/**
 * A UUID-shaped value derived from a label. UCP requires UUID
 * Idempotency-Key and Request-Id values; a real platform draws them at
 * random. These are derived so the packet is reproducible.
 */
function referenceUuid(label: string): string {
  const bytes = createHash('sha256').update(`ucp-checkout-reference:${label}`).digest()
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function discoveredEndpoint(profile: Record<string, unknown>, fallback: string): string {
  const ucp = profile['ucp'] as
    { services?: Record<string, Array<{ transport?: string; endpoint?: string }>> } | undefined
  const rest = ucp?.services?.['dev.ucp.shopping']?.find((service) => service.transport === 'rest')
  return rest?.endpoint ?? fallback
}

function jcs(value: unknown): string {
  const json = canonicalize(value)
  if (json === undefined) throw new Error('value has no JSON form')
  return json
}

const result = await runUcpCheckoutReference()
// eslint-disable-next-line no-console -- the proof prints its result for the packet and the test
console.log(JSON.stringify(result, null, 2))
