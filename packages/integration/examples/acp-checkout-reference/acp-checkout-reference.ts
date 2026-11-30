// SPDX-License-Identifier: Apache-2.0

// ACP checkout reference: a local merchant speaks the Agentic Commerce
// Protocol 2026-04-17 checkout API over real HTTP, an agent drives one
// checkout through it with `@atrib/agent`, and the merchant counter-signs the
// agent's transaction record.
//
// Flow:
//   1. GET  /.well-known/acp.json               discover -> api_base_url
//   2. POST {api}/checkout_sessions             create   -> not_ready_for_payment
//   3. POST {api}/checkout_sessions/{id}        update   -> ready_for_payment
//   4. GET  {api}/checkout_sessions/{id}        retrieve -> ready_for_payment
//   5. POST {api}/checkout_sessions/{id}/complete complete -> completed + order
//
// Every request carries `X-atrib-Context` (spec §1.5.3.1; payments profile
// §2.1) with the agent's other trace headers and a `Request-Id`. Every API
// request also carries the ACP `Authorization` and `API-Version` headers,
// every POST an `Idempotency-Key` and a JSON `Content-Type`. Discovery is
// unauthenticated. ACP completes synchronously, so step 5 is the
// transaction hook and the only step where the agent signs a Path 2
// transaction record (payments profile §2.1, §3). The merchant checks that the
// record names its own order and the context it saw, then signs the same
// canonical bytes (§1.7.6, D052, D107), and the verifier counts two distinct
// trusted signers.
//
// Nothing here moves money. The merchant is a local HTTP server on 127.0.0.1;
// the payment token, bearer token and buyer details are placeholders and
// leave the result only as HMAC commitments (spec §8.3 hmac-sha256).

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

const ACP_VERSION = '2026-04-17'
const AGENT_PRIVATE_KEY = new Uint8Array(32).fill(43)
const MERCHANT_PRIVATE_KEY = new Uint8Array(32).fill(11)
const SESSION_TOKEN = 'acp-checkout-reference'
const TRANSACTION_EVENT_TYPE = 'https://atrib.dev/v1/types/transaction'
const LOG_ENDPOINT = 'https://log.local.test/v1/records'
// Placeholder bearer token the merchant issued to this agent platform.
const MERCHANT_API_TOKEN = 'reference-merchant-api-token'
// Handler names are reverse-DNS; this one sits in the merchant's namespace.
const PAYMENT_HANDLER_ID = 'card_tokenized'
const PAYMENT_HANDLER_NAME = 'example.merchant.reference_card'
const STABLE_ORIGIN = 'http://merchant.local'
const MERCHANT_SITE = 'https://merchant.example'
// The merchant serves its ACP REST API under this path, as discovery says.
const API_PREFIX = '/api'
const DISCOVERY_PATH = '/.well-known/acp.json'
// ACP: Idempotency-Key is an opaque string of at most 255 characters.
const MAX_IDEMPOTENCY_KEY_LENGTH = 255
// Key for the packet's HMAC commitments (§8.3 hmac-sha256). A real integration
// keeps this key private; here it is fixed so the packet is reproducible, which
// also means anyone with the source can test guesses against it.
const COMMITMENT_KEY = new Uint8Array(32).fill(5)
// Outbound meta the interceptor returns that travels as HTTP headers.
const TRACE_HEADERS = ['X-atrib-Context', 'traceparent', 'baggage', 'tracestate', 'X-Atrib-Chain']
// Response headers that could carry a merchant-side atrib token (§5.4.4).
const RESPONSE_TRACE_HEADERS = ['tracestate', 'X-Atrib-Chain']

// Placeholder buyer, address and payment data. These never appear in the result.
const BUYER = { email: 'buyer@example.com', first_name: 'Grace', last_name: 'Buyer' }
const SHIPPING_ADDRESS = {
  name: 'Grace Buyer',
  line_one: '1 Reference Way',
  city: 'Springfield',
  state: 'CA',
  country: 'US',
  postal_code: '94000',
}
const PAYMENT_CREDENTIAL = { type: 'spt', token: 'reference-shared-payment-token-0001' }
// The agent's capabilities on create: it can handle no interventions.
const AGENT_CAPABILITIES = { interventions: { supported: [] as string[] } }

type CheckoutStatus =
  'not_ready_for_payment' | 'ready_for_payment' | 'in_progress' | 'completed' | 'canceled'

interface CheckoutSession {
  id: string
  status: CheckoutStatus
  currency: string
  itemIds: string[]
  selectedOptionId?: string
  fulfillmentDetails?: Record<string, unknown>
  buyer?: Record<string, unknown>
  orderId?: string
  /** The X-atrib-Context the merchant saw when the session was created. */
  atribContext: string | null
}

interface MerchantLog {
  policyLookups: number
  requests: Array<{
    method: string
    path: string
    atrib_context: string | null
  }>
}

export interface AcpCheckoutStep {
  operation: 'discover' | 'create' | 'update' | 'retrieve' | 'complete'
  method: 'GET' | 'POST'
  path: string
  http_status: number
  checkout_status: CheckoutStatus | null
  order_present: boolean
  detected_protocol: 'UCP' | 'ACP' | null
  atrib_context_sent: boolean
  /** Null for a GET, which carries no Idempotency-Key. */
  idempotency_key_echoed: boolean | null
  response_hmac: HmacUri
}

/**
 * Probes the merchant answers after the main flow. The request-rule probes
 * run on a second session the agent never touches, which the probes take to
 * completed so cancel can be refused; the record probes offer altered copies
 * of the agent's record against the main session. Each checks the specific
 * refusal, not just that something failed.
 */
export interface MerchantChecks {
  idempotent_replay_returns_stored_result: boolean
  reused_key_with_different_body_refused: boolean
  stored_refusal_replayed_for_same_key: boolean
  missing_idempotency_key_refused: boolean
  oversized_idempotency_key_refused: boolean
  missing_api_version_refused: boolean
  missing_authorization_refused: boolean
  non_json_content_type_refused: boolean
  create_without_capabilities_refused: boolean
  explicit_null_clears_a_field: boolean
  cancel_after_completion_refused: boolean
  record_with_other_content_id_refused: boolean
  record_with_other_context_id_refused: boolean
  record_with_broken_agent_signature_refused: boolean
  second_record_for_the_order_refused: boolean
}

export interface AcpCheckoutReferenceResult {
  ok: boolean
  strategy: 'acp-checkout-reference-v1'
  scope: {
    acp_version: typeof ACP_VERSION
    binding: 'rest'
    merchant: 'local-http-server'
    real_funds_moved: false
    payment_handler: 'placeholder'
  }
  open_protocol_surface: {
    operations: readonly [
      'GET /.well-known/acp.json',
      'POST /checkout_sessions',
      'POST /checkout_sessions/{id}',
      'GET /checkout_sessions/{id}',
      'POST /checkout_sessions/{id}/complete',
    ]
    required_headers: readonly ['Authorization', 'API-Version', 'Content-Type', 'Idempotency-Key']
    idempotency_keys_sent: number
    statuses_observed: CheckoutStatus[]
    acp_requests: number
    atrib_policy_lookups: number
  }
  atrib_product_surface: {
    agent_package: '@atrib/agent'
    verify_package: '@atrib/verify'
    detector: 'status completed + order.id, no ucp.version envelope'
    context_header: 'X-atrib-Context'
    event_type: typeof TRANSACTION_EVENT_TYPE
  }
  steps: AcpCheckoutStep[]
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
      merchant_key_untrusted_sybil_suspected: boolean
      agent_signature_alone_cross_attestation_missing: boolean
    }
  }
  merchant_checks: MerchantChecks
  checkout_facts: {
    commitment_scheme: 'hmac-sha256'
    checkout_session_id_hmac: HmacUri
    order_id_hmac: HmacUri
    order_permalink_hmac: HmacUri
    buyer_hmac: HmacUri
    shipping_address_hmac: HmacUri
    payment_credential_hmac: HmacUri
    currency: 'usd'
    total_minor_units: number
  }
  proof: {
    every_acp_request_carried_atrib_context: boolean
    merchant_saw_session_context_id: boolean
    no_record_before_completion: boolean
    completion_response_detected_as_acp: boolean
    same_body_with_ucp_envelope_detected_as_ucp: boolean
    order_webhook_counts_only_when_completed: boolean
    merchant_enforces_acp_request_rules: boolean
    merchant_checked_record_before_signing: boolean
    counterparty_attested_same_transaction_bytes: boolean
    verifier_counts_two_trusted_signers: boolean
    verifier_flags_untrusted_and_missing_counterparty: boolean
  }
  privacy: {
    raw_buyer_details_omitted: true
    raw_payment_credential_omitted: true
    raw_bearer_token_omitted: true
    raw_checkout_bodies_omitted: true
  }
  caveats: string[]
}

export async function runAcpCheckoutReference(): Promise<AcpCheckoutReferenceResult> {
  const merchant = await startMerchant()
  let fakes: RuntimeFakes | undefined
  try {
    fakes = installRuntimeFakes(merchant.baseUrl)
    const { submissions } = fakes
    const interceptor = atrib({
      creatorKey: base64urlEncode(AGENT_PRIVATE_KEY),
      sessionToken: SESSION_TOKEN,
      merchantDomain: merchant.baseUrl,
      serverUrls: [merchant.baseUrl],
      logEndpoint: LOG_ENDPOINT,
    })

    const steps: AcpCheckoutStep[] = []
    const transactionCountAfterStep: number[] = []
    let completedBody: Record<string, unknown> | undefined
    let idempotencyKeysSent = 0
    // Until discovery answers, the agent knows only the merchant's origin.
    let apiBaseUrl = merchant.baseUrl

    const call = async (
      operation: AcpCheckoutStep['operation'],
      method: AcpCheckoutStep['method'],
      path: string,
      body?: unknown,
    ): Promise<Record<string, unknown>> => {
      const discovery = operation === 'discover'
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
      // ACP: every POST carries an Idempotency-Key that a retry of the same
      // operation reuses.
      const idempotencyKey =
        method === 'POST'
          ? referenceUuid(`idempotency-${String(++idempotencyKeysSent)}`)
          : undefined
      const headers: Record<string, string> = {
        // Discovery is unauthenticated and not versioned.
        ...(discovery
          ? {}
          : { Authorization: `Bearer ${MERCHANT_API_TOKEN}`, 'API-Version': ACP_VERSION }),
        'Request-Id': referenceUuid(`request-${String(steps.length + 1)}`),
        ...traceHeaders,
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      }
      const url = `${discovery ? merchant.baseUrl : apiBaseUrl}${path}`
      const response = await fetch(url, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const json = (await response.json()) as Record<string, unknown>
      const detection = detectTransaction('checkout', json)
      // Hand the response's trace headers back so a merchant running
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
        path: path.replace(/cs_[a-z0-9]+/u, '{id}'),
        http_status: response.status,
        checkout_status: status,
        order_present: typeof json['order'] === 'object' && json['order'] !== null,
        detected_protocol:
          detection.detected && (detection.protocol === 'UCP' || detection.protocol === 'ACP')
            ? detection.protocol
            : null,
        atrib_context_sent: atribContext !== undefined,
        idempotency_key_echoed:
          idempotencyKey === undefined
            ? null
            : response.headers.get('Idempotency-Key') === idempotencyKey,
        // The merchant listens on a random local port; commit with a stable origin.
        response_hmac: commit(
          JSON.parse(JSON.stringify(json).replaceAll(merchant.baseUrl, STABLE_ORIGIN)),
        ),
      })
      transactionCountAfterStep.push(transactionRecords(submissions).length)
      if (status === 'completed') completedBody = json
      return json
    }

    // Discovery (ACP 2026-04-17) names the REST API's base URL, which the
    // agent uses for every later request.
    const discovered = await call('discover', 'GET', DISCOVERY_PATH)
    const discoveredBase = discovered['api_base_url']
    if (typeof discoveredBase !== 'string' || !discoveredBase.startsWith(merchant.baseUrl)) {
      throw new Error('expected discovery to name the merchant API base URL')
    }
    apiBaseUrl = discoveredBase

    const created = await call('create', 'POST', '/checkout_sessions', {
      currency: 'usd',
      line_items: [{ id: 'item_123' }],
      capabilities: AGENT_CAPABILITIES,
      fulfillment_details: { name: SHIPPING_ADDRESS.name, address: SHIPPING_ADDRESS },
    })
    const sessionId = String(created['id'])
    // ACP updates are partial: absent fields stay as they are, null clears one.
    await call('update', 'POST', `/checkout_sessions/${sessionId}`, {
      selected_fulfillment_options: [
        { type: 'shipping', option_id: 'ship_standard', item_ids: ['item_123'] },
      ],
    })
    await call('retrieve', 'GET', `/checkout_sessions/${sessionId}`)
    // Complete is synchronous in ACP: the response is the transaction hook.
    // The agent does not read the session again afterwards; see the README.
    await call('complete', 'POST', `/checkout_sessions/${sessionId}/complete`, {
      buyer: BUYER,
      payment_data: {
        handler_id: PAYMENT_HANDLER_ID,
        instrument: { type: 'card', credential: PAYMENT_CREDENTIAL },
      },
    })

    // The agent's run ends here; later requests are merchant probes.
    const flowRequests = merchant.log.requests.slice()

    if (!completedBody) throw new Error('expected the checkout to reach completed')
    const order = completedBody['order'] as { id: string; permalink_url: string }

    const transactions = transactionRecords(submissions)
    const agentTransactionRecord = transactions[0]
    if (!agentTransactionRecord || transactions.length !== 1) {
      throw new Error(
        `expected exactly one agent-side ACP transaction record, got ${transactions.length}`,
      )
    }

    // The merchant checks the record against its own session, then signs the
    // same canonical transaction bytes (§1.7.6, D107).
    const merchantSigner = await merchant.counterSign(sessionId, agentTransactionRecord)
    const counterpartyAttested = {
      ...agentTransactionRecord,
      signers: [...(agentTransactionRecord.signers ?? []), merchantSigner],
    } as AtribRecord

    const agentKey = base64urlEncode(await ed.getPublicKeyAsync(AGENT_PRIVATE_KEY))
    const merchantKey = base64urlEncode(await ed.getPublicKeyAsync(MERCHANT_PRIVATE_KEY))
    const verification = await verifyRecord(counterpartyAttested, {
      trustedCreatorKeys: [agentKey, merchantKey],
    })
    const crossAttestation = verification.cross_attestation

    const merchantChecks = await probeMerchant(merchant, sessionId, agentTransactionRecord)

    // Negative controls (D149, D052): with the merchant key left out of the
    // trust set the second signer is untrusted, and with the agent signature
    // alone the counterparty is missing.
    const untrustedMerchant = await verifyRecord(counterpartyAttested, {
      trustedCreatorKeys: [agentKey],
    })
    const agentOnly = await verifyRecord(agentTransactionRecord, {
      trustedCreatorKeys: [agentKey, merchantKey],
    })
    const negativeControls = {
      merchant_key_untrusted_sybil_suspected:
        untrustedMerchant.cross_attestation?.sybil_suspected === true &&
        !isTrustedCrossAttested(untrustedMerchant.cross_attestation),
      agent_signature_alone_cross_attestation_missing:
        agentOnly.cross_attestation?.missing === true &&
        !isTrustedCrossAttested(agentOnly.cross_attestation),
    }

    // Discrimination checks (payments profile §2.1, §2.2): the same completed
    // body with a `ucp.version` envelope added is UCP, and an order_create
    // webhook counts only once its order is `completed`.
    const ucpDetection = detectTransaction('checkout', {
      ...completedBody,
      ucp: { version: '2026-08-25' },
    })
    const webhookFor = (status: 'created' | 'completed') =>
      detectTransaction('checkout', {
        type: 'order_create',
        data: {
          type: 'order',
          id: order.id,
          checkout_session_id: sessionId,
          permalink_url: order.permalink_url,
          status,
        },
      })
    const createdWebhook = webhookFor('created')
    const completedWebhook = webhookFor('completed')

    const expectedContentId = computeContentId(order.permalink_url, 'checkout') as Sha256Uri
    const contextId = interceptor.getSessionPolicyRecord()?.context_id
    const completeIndex = steps.findIndex((step) => step.operation === 'complete')
    const contentIdMatches = agentTransactionRecord.content_id === expectedContentId
    const contextMatches = agentTransactionRecord.context_id === contextId
    const warningRecorded =
      interceptor.getSessionPolicyRecord()?.warnings.includes('transaction_emitted_by_agent') ??
      false

    const proof: AcpCheckoutReferenceResult['proof'] = {
      every_acp_request_carried_atrib_context: flowRequests.every(
        (request) => request.atrib_context !== null,
      ),
      merchant_saw_session_context_id: flowRequests.every(
        (request) => request.atrib_context === contextId,
      ),
      no_record_before_completion: transactionCountAfterStep
        .slice(0, completeIndex)
        .every((count) => count === 0),
      completion_response_detected_as_acp:
        steps[completeIndex]?.detected_protocol === 'ACP' &&
        transactionCountAfterStep[completeIndex] === 1,
      same_body_with_ucp_envelope_detected_as_ucp:
        ucpDetection.detected && ucpDetection.protocol === 'UCP',
      order_webhook_counts_only_when_completed:
        !createdWebhook.detected &&
        completedWebhook.detected &&
        completedWebhook.protocol === 'ACP',
      merchant_enforces_acp_request_rules: REQUEST_RULE_CHECKS.every(
        (check) => merchantChecks[check],
      ),
      merchant_checked_record_before_signing:
        merchant.counterSigned.includes(sessionId) &&
        merchantChecks.record_with_other_content_id_refused &&
        merchantChecks.record_with_other_context_id_refused &&
        merchantChecks.record_with_broken_agent_signature_refused &&
        merchantChecks.second_record_for_the_order_refused,
      counterparty_attested_same_transaction_bytes:
        (crossAttestation?.signers_valid ?? 0) === 2 && verification.signatureOk,
      verifier_counts_two_trusted_signers:
        crossAttestation?.trust_evaluated === true &&
        isTrustedCrossAttested(crossAttestation) &&
        crossAttestation.sybil_suspected === false,
      verifier_flags_untrusted_and_missing_counterparty:
        negativeControls.merchant_key_untrusted_sybil_suspected &&
        negativeControls.agent_signature_alone_cross_attestation_missing,
    }

    return {
      ok:
        Object.values(proof).every(Boolean) &&
        contentIdMatches &&
        contextMatches &&
        warningRecorded &&
        steps.every((step) =>
          step.method === 'POST'
            ? step.idempotency_key_echoed === true
            : step.idempotency_key_echoed === null,
        ),
      strategy: 'acp-checkout-reference-v1',
      scope: {
        acp_version: ACP_VERSION,
        binding: 'rest',
        merchant: 'local-http-server',
        real_funds_moved: false,
        payment_handler: 'placeholder',
      },
      open_protocol_surface: {
        operations: [
          'GET /.well-known/acp.json',
          'POST /checkout_sessions',
          'POST /checkout_sessions/{id}',
          'GET /checkout_sessions/{id}',
          'POST /checkout_sessions/{id}/complete',
        ],
        required_headers: ['Authorization', 'API-Version', 'Content-Type', 'Idempotency-Key'],
        idempotency_keys_sent: idempotencyKeysSent,
        statuses_observed: steps
          .map((step) => step.checkout_status)
          .filter((status): status is CheckoutStatus => status !== null),
        acp_requests: flowRequests.length,
        atrib_policy_lookups: merchant.log.policyLookups,
      },
      atrib_product_surface: {
        agent_package: '@atrib/agent',
        verify_package: '@atrib/verify',
        detector: 'status completed + order.id, no ucp.version envelope',
        context_header: 'X-atrib-Context',
        event_type: TRANSACTION_EVENT_TYPE,
      },
      steps,
      signed_records: {
        agent_transaction_record_hash: recordHash(agentTransactionRecord),
        counterparty_attested_transaction_hash: recordHash(counterpartyAttested),
        transaction_content_id: agentTransactionRecord.content_id as Sha256Uri,
        transaction_content_id_matches_order_permalink: contentIdMatches,
        transaction_context_matches_session: contextMatches,
        transaction_warning_recorded: warningRecorded,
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
      merchant_checks: merchantChecks,
      checkout_facts: {
        commitment_scheme: 'hmac-sha256',
        checkout_session_id_hmac: commit({ checkout_session_id: sessionId }),
        order_id_hmac: commit({ order_id: order.id }),
        order_permalink_hmac: commit({ permalink_url: order.permalink_url }),
        buyer_hmac: commit(BUYER),
        shipping_address_hmac: commit(SHIPPING_ADDRESS),
        payment_credential_hmac: commit(PAYMENT_CREDENTIAL),
        currency: completedBody['currency'] === 'usd' ? 'usd' : unexpected('currency'),
        total_minor_units: totalOf(completedBody),
      },
      proof,
      privacy: {
        raw_buyer_details_omitted: true,
        raw_payment_credential_omitted: true,
        raw_bearer_token_omitted: true,
        raw_checkout_bodies_omitted: true,
      },
      caveats: [
        'The merchant is a local reference server shaped after the ACP 2026-04-17 checkout API. It is not an ACP conformance test: it runs over plain HTTP on 127.0.0.1, where ACP requires TLS 1.3, and it neither signs nor verifies request signatures.',
        'No payment handler runs, no PSP is called and no funds move. The token, buyer and address are placeholders.',
        'The merchant counter-signs in process, after checking that the record names its own order permalink and the context it saw. ACP defines no channel for returning an atrib attestation, so a real integration chooses its own.',
        'The agent signs a transaction for every completed checkout it reads. ACP replays a stored completion for a retried Complete with the same Idempotency-Key, and Retrieve returns the completed session, so a platform that passes either response to the agent signs a second record for one order. This run does neither.',
        'Commitments use HMAC-SHA256 under a fixed key in the example source, so they hide nothing from someone holding the source. A real integration keeps the key private.',
        'The transaction record commits to the order permalink through content_id, a plain hash anyone who can guess the permalink can confirm. Amounts, items and buyer details stay outside the signed record.',
      ],
    }
  } finally {
    try {
      fakes?.restore()
    } finally {
      await merchant.close()
    }
  }
}

// ── Merchant probes ────────────────────────────────────────────────────

/** The request-rule checks that make up `merchant_enforces_acp_request_rules`. */
const REQUEST_RULE_CHECKS = [
  'idempotent_replay_returns_stored_result',
  'reused_key_with_different_body_refused',
  'stored_refusal_replayed_for_same_key',
  'missing_idempotency_key_refused',
  'oversized_idempotency_key_refused',
  'missing_api_version_refused',
  'missing_authorization_refused',
  'non_json_content_type_refused',
  'create_without_capabilities_refused',
  'explicit_null_clears_a_field',
  'cancel_after_completion_refused',
] as const satisfies ReadonlyArray<keyof MerchantChecks>

async function probeMerchant(
  merchant: Merchant,
  sessionId: string,
  record: AtribRecord,
): Promise<MerchantChecks> {
  let probe = 0
  const request = async (
    method: 'GET' | 'POST',
    path: string,
    body: unknown,
    options: {
      idempotencyKey?: string
      apiVersion?: boolean
      authorization?: boolean
      contentType?: string
    } = {},
  ): Promise<{ status: number; replayed: boolean; json: Record<string, unknown> }> => {
    const response = await fetch(`${merchant.baseUrl}${API_PREFIX}${path}`, {
      method,
      headers: {
        ...(options.authorization === false
          ? {}
          : { Authorization: `Bearer ${MERCHANT_API_TOKEN}` }),
        ...(options.apiVersion === false ? {} : { 'API-Version': ACP_VERSION }),
        'Request-Id': referenceUuid(`probe-request-${String(++probe)}`),
        ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        ...(body !== undefined
          ? { 'Content-Type': options.contentType ?? 'application/json' }
          : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return {
      status: response.status,
      replayed: response.headers.get('Idempotent-Replayed') === 'true',
      json: (await response.json()) as Record<string, unknown>,
    }
  }
  const key = (label: string): string => referenceUuid(`probe-${label}`)
  const createBody = {
    currency: 'usd',
    line_items: [{ id: 'item_123' }],
    capabilities: AGENT_CAPABILITIES,
  }
  const createKey = key('create')

  const first = await request('POST', '/checkout_sessions', createBody, {
    idempotencyKey: createKey,
  })
  const probeSession = `/checkout_sessions/${String(first.json['id'])}`
  // Same body with its keys in another order is the same request (ACP §6.2).
  const replay = await request(
    'POST',
    '/checkout_sessions',
    { capabilities: AGENT_CAPABILITIES, line_items: [{ id: 'item_123' }], currency: 'usd' },
    { idempotencyKey: createKey },
  )
  const conflict = await request(
    'POST',
    '/checkout_sessions',
    { ...createBody, line_items: [{ id: 'item_456' }] },
    { idempotencyKey: createKey },
  )
  // A 4xx answer is stored against its key like a success (ACP §6.3): the
  // corrected body under the same key conflicts, and the bad body replays.
  const badKey = key('bad-update')
  const badBody = {
    selected_fulfillment_options: [
      { type: 'shipping', option_id: 'ship_overnight', item_ids: ['item_123'] },
    ],
  }
  const bad = await request('POST', probeSession, badBody, { idempotencyKey: badKey })
  const corrected = await request(
    'POST',
    probeSession,
    {
      selected_fulfillment_options: [
        { ...badBody.selected_fulfillment_options[0], option_id: 'ship_standard' },
      ],
    },
    { idempotencyKey: badKey },
  )
  const badReplay = await request('POST', probeSession, badBody, { idempotencyKey: badKey })
  const noKey = await request('POST', '/checkout_sessions', createBody)
  const longKey = await request('POST', '/checkout_sessions', createBody, {
    idempotencyKey: 'k'.repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1),
  })
  const noVersion = await request('POST', '/checkout_sessions', createBody, {
    idempotencyKey: key('no-version'),
    apiVersion: false,
  })
  const noAuth = await request('GET', probeSession, undefined, { authorization: false })
  const textBody = await request('POST', '/checkout_sessions', createBody, {
    idempotencyKey: key('text-body'),
    contentType: 'text/plain',
  })
  const noCapabilities = await request(
    'POST',
    '/checkout_sessions',
    { currency: 'usd', line_items: [{ id: 'item_123' }] },
    { idempotencyKey: key('no-capabilities') },
  )

  // Take the probe session to ready_for_payment, clear its fulfillment option
  // with an explicit null, select it again, complete it, then try to cancel.
  const ready = await request(
    'POST',
    probeSession,
    {
      fulfillment_details: { name: SHIPPING_ADDRESS.name, address: SHIPPING_ADDRESS },
      selected_fulfillment_options: [
        { type: 'shipping', option_id: 'ship_standard', item_ids: ['item_123'] },
      ],
    },
    { idempotencyKey: key('ready') },
  )
  const cleared = await request(
    'POST',
    probeSession,
    { selected_fulfillment_options: null },
    { idempotencyKey: key('clear') },
  )
  const reselected = await request(
    'POST',
    probeSession,
    {
      selected_fulfillment_options: [
        { type: 'shipping', option_id: 'ship_standard', item_ids: ['item_123'] },
      ],
    },
    { idempotencyKey: key('reselect') },
  )
  const completed = await request(
    'POST',
    `${probeSession}/complete`,
    {
      buyer: BUYER,
      payment_data: {
        handler_id: PAYMENT_HANDLER_ID,
        instrument: { type: 'card', credential: PAYMENT_CREDENTIAL },
      },
    },
    { idempotencyKey: key('complete') },
  )
  const cancel = await request(
    'POST',
    `${probeSession}/cancel`,
    {},
    { idempotencyKey: key('cancel') },
  )
  // Positive control: an open session cancels.
  const openSession = await request('POST', '/checkout_sessions', createBody, {
    idempotencyKey: key('create-cancelable'),
  })
  const cancelOpen = await request(
    'POST',
    `/checkout_sessions/${String(openSession.json['id'])}/cancel`,
    {},
    { idempotencyKey: key('cancel-open') },
  )

  // Each record probe expects one specific refusal, so a check that fails
  // for another reason does not count.
  const refusedFor = async (altered: AtribRecord, reason: RefusalReason): Promise<boolean> =>
    merchant.counterSign(sessionId, altered).then(
      () => false,
      (err: unknown) => err instanceof AttestationRefused && err.reason === reason,
    )

  return {
    idempotent_replay_returns_stored_result:
      first.status === 201 &&
      replay.status === 201 &&
      replay.replayed &&
      replay.json['id'] === first.json['id'],
    reused_key_with_different_body_refused:
      conflict.status === 422 && conflict.json['code'] === 'idempotency_conflict',
    stored_refusal_replayed_for_same_key:
      bad.status === 400 &&
      !bad.replayed &&
      corrected.status === 422 &&
      corrected.json['code'] === 'idempotency_conflict' &&
      badReplay.status === 400 &&
      badReplay.replayed &&
      badReplay.json['code'] === bad.json['code'],
    missing_idempotency_key_refused:
      noKey.status === 400 && noKey.json['code'] === 'idempotency_key_required',
    oversized_idempotency_key_refused:
      longKey.status === 400 && longKey.json['code'] === 'invalid_idempotency_key',
    missing_api_version_refused:
      noVersion.status === 400 &&
      noVersion.json['code'] === 'missing_api_version' &&
      Array.isArray(noVersion.json['supported_versions']),
    missing_authorization_refused: noAuth.status === 401,
    non_json_content_type_refused:
      textBody.status === 400 && textBody.json['code'] === 'invalid_content_type',
    create_without_capabilities_refused:
      noCapabilities.status === 400 &&
      noCapabilities.json['code'] === 'missing' &&
      noCapabilities.json['param'] === '$.capabilities',
    explicit_null_clears_a_field:
      ready.json['status'] === 'ready_for_payment' &&
      cleared.status === 200 &&
      cleared.json['status'] === 'not_ready_for_payment' &&
      !('selected_fulfillment_options' in cleared.json) &&
      reselected.json['status'] === 'ready_for_payment',
    cancel_after_completion_refused:
      completed.json['status'] === 'completed' &&
      cancel.status === 405 &&
      cancel.json['code'] === 'invalid_state' &&
      cancelOpen.status === 200 &&
      cancelOpen.json['status'] === 'canceled',
    record_with_other_content_id_refused: await refusedFor(
      {
        ...record,
        content_id: computeContentId(`${MERCHANT_SITE}/orders/ord_other`, 'checkout'),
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
    // A second, validly signed record for the same order.
    second_record_for_the_order_refused: await refusedFor(
      await signTransactionRecord(
        { ...record, timestamp: record.timestamp + 1, signers: [] } as AtribRecord,
        AGENT_PRIVATE_KEY,
      ),
      'already_attested',
    ),
  }
}

// ── The local ACP merchant ─────────────────────────────────────────────

interface Merchant {
  baseUrl: string
  log: MerchantLog
  /** Session ids whose transaction record the merchant checked and signed. */
  counterSigned: string[]
  counterSign(sessionId: string, record: AtribRecord): Promise<SignerEntry>
  close(): Promise<void>
}

type SignerEntry = Awaited<ReturnType<typeof signTransactionAttestation>>

interface StoredResponse {
  bodyFingerprint: string
  status: number
  response: unknown
}

async function startMerchant(): Promise<Merchant> {
  const sessions = new Map<string, CheckoutSession>()
  const log: MerchantLog = { policyLookups: 0, requests: [] }
  const counterSigned: string[] = []
  const attestedOrders = new Set<string>()
  const idempotent = new Map<string, StoredResponse>()
  let nextId = 1
  let baseUrl = ''

  const server = createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      // 5xx responses are never stored against an idempotency key (ACP §6.5).
      // Details go to stderr; the response carries no error text or stack.
      process.stderr.write(`acp-checkout-reference: internal error: ${String(err)}\n`)
      acpError(res, 500, 'processing_error', 'internal_error', 'Internal error')
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', baseUrl)
    const method = req.method ?? 'GET'
    if (url.pathname === '/.well-known/atrib-policy.json') {
      // The agent looks for the merchant's atrib attribution policy (spec §4).
      // This reference merchant publishes none; the agent proceeds without one.
      log.policyLookups++
      send(res, 404, { error: 'no atrib policy published' })
      return
    }
    log.requests.push({
      method,
      path: url.pathname,
      atrib_context: headerValue(req, 'x-atrib-context'),
    })
    const requestId = headerValue(req, 'request-id')
    if (requestId) res.setHeader('Request-Id', requestId)
    if (url.pathname === DISCOVERY_PATH && method === 'GET') {
      // Discovery is public and does not vary per session.
      send(res, 200, {
        protocol: { name: 'acp', version: ACP_VERSION, supported_versions: [ACP_VERSION] },
        api_base_url: `${baseUrl}${API_PREFIX}`,
        transports: ['rest'],
        capabilities: { services: ['checkout'], supported_currencies: ['usd'] },
      })
      return
    }
    const authorization = headerValue(req, 'authorization')
    if (authorization !== `Bearer ${MERCHANT_API_TOKEN}`) {
      acpError(res, 401, 'invalid_request', 'unauthorized', 'A valid bearer token is required')
      return
    }
    const apiVersion = headerValue(req, 'api-version')
    if (apiVersion !== ACP_VERSION) {
      send(res, 400, {
        type: 'invalid_request',
        code: apiVersion ? 'unsupported_api_version' : 'missing_api_version',
        message: `API-Version ${ACP_VERSION} is required`,
        supported_versions: [ACP_VERSION],
      })
      return
    }
    const raw = method === 'POST' ? (await readBody(req)).toString('utf8') : ''
    if (raw && !/^application\/json(?:;|$)/iu.test(headerValue(req, 'content-type') ?? '')) {
      acpError(
        res,
        400,
        'invalid_request',
        'invalid_content_type',
        'Content-Type: application/json is required on requests with a body',
      )
      return
    }
    const parsed = parseJson(raw)

    // ACP §6: every POST needs an Idempotency-Key, scoped to the caller's
    // credential and the endpoint path. Equivalence is semantic JSON equality
    // of the body. Every answer below 500 from here on is stored and replayed.
    let reply = (status: number, response: unknown): void => send(res, status, response)
    if (method === 'POST') {
      const idempotencyKey = headerValue(req, 'idempotency-key')
      if (!idempotencyKey) {
        acpError(
          res,
          400,
          'invalid_request',
          'idempotency_key_required',
          'Idempotency-Key header is required on all POST requests',
        )
        return
      }
      if (idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
        acpError(
          res,
          400,
          'invalid_request',
          'invalid_idempotency_key',
          `Idempotency-Key must be at most ${String(MAX_IDEMPOTENCY_KEY_LENGTH)} characters`,
        )
        return
      }
      res.setHeader('Idempotency-Key', idempotencyKey)
      const scope = `${authorization} ${url.pathname} ${idempotencyKey}`
      // A body that is not JSON is compared by its raw text.
      const fingerprint = parsed.ok ? `json:${jcs(parsed.value)}` : `raw:${raw}`
      const stored = idempotent.get(scope)
      if (stored) {
        if (stored.bodyFingerprint !== fingerprint) {
          acpError(
            res,
            422,
            'invalid_request',
            'idempotency_conflict',
            'Idempotency-Key has already been used with a different request body',
          )
          return
        }
        res.setHeader('Idempotent-Replayed', 'true')
        send(res, stored.status, stored.response)
        return
      }
      reply = (status, response) => {
        if (status < 500) {
          idempotent.set(scope, { bodyFingerprint: fingerprint, status, response })
        }
        send(res, status, response)
      }
    }

    try {
      if (!parsed.ok) throw new BadRequest('invalid_json', 'request body is not JSON')
      route(req, method, url.pathname, parsed.value, reply)
    } catch (err) {
      if (!(err instanceof BadRequest)) throw err
      reply(400, {
        type: 'invalid_request',
        code: err.code,
        message: err.message,
        ...(err.param ? { param: err.param } : {}),
      })
    }
  }

  function route(
    req: IncomingMessage,
    method: string,
    pathname: string,
    body: unknown,
    reply: (status: number, response: unknown) => void,
  ): void {
    const fail = (status: number, code: string, message: string): void =>
      reply(status, { type: 'invalid_request', code, message })
    const match = /^\/api\/checkout_sessions(?:\/(cs_[a-z0-9]+))?(?:\/(complete|cancel))?$/u.exec(
      pathname,
    )
    if (!match) {
      fail(404, 'not_found', 'not found')
      return
    }
    const [, id, action] = match
    if (!id) {
      if (action || method !== 'POST') {
        fail(404, 'not_found', 'not found')
        return
      }
      const create = asObject(body)
      // ACP 2026-04-17: line_items, currency and capabilities are required.
      for (const field of ['line_items', 'currency', 'capabilities'] as const) {
        if (create[field] === undefined) {
          throw new BadRequest('missing', `${field} is required`, `$.${field}`)
        }
      }
      if (create['currency'] !== 'usd') {
        throw new BadRequest('invalid', 'this merchant sells in usd only', '$.currency')
      }
      const session: CheckoutSession = {
        id: `cs_ref${String(nextId++).padStart(4, '0')}`,
        status: 'not_ready_for_payment',
        currency: create['currency'],
        itemIds: itemIdsOf(create['line_items']),
        atribContext: headerValue(req, 'x-atrib-context'),
      }
      if (create['buyer'] !== undefined) session.buyer = asObject(create['buyer'], '$.buyer')
      if (create['fulfillment_details'] !== undefined) {
        session.fulfillmentDetails = asObject(
          create['fulfillment_details'],
          '$.fulfillment_details',
        )
      }
      session.status = readiness(session)
      sessions.set(session.id, session)
      reply(201, sessionBody(session))
      return
    }
    const session = sessions.get(id)
    if (!session) {
      fail(404, 'not_found', 'unknown checkout session')
      return
    }
    if (method === 'GET' && !action) {
      reply(200, sessionBody(session))
      return
    }
    if (method !== 'POST') {
      fail(405, 'method_not_allowed', 'method not allowed')
      return
    }
    if (session.status === 'completed' || session.status === 'canceled') {
      // ACP defines 405 for Cancel on a closed session; update and complete
      // list only 4xx client errors, so they get 400.
      fail(
        action === 'cancel' ? 405 : 400,
        'invalid_state',
        `Checkout session is ${session.status} and cannot ${action === 'cancel' ? 'be canceled' : 'change'}`,
      )
      return
    }
    if (action === 'cancel') {
      session.status = 'canceled'
      reply(200, sessionBody(session))
      return
    }
    if (action === 'complete') {
      if (session.status !== 'ready_for_payment') {
        reply(
          200,
          sessionBody(session, [
            {
              type: 'error',
              code: 'invalid',
              content_type: 'plain',
              content: `Checkout session is ${session.status}, not ready_for_payment`,
            },
          ]),
        )
        return
      }
      const complete = asObject(body) as {
        buyer?: unknown
        payment_data?: { handler_id?: string; instrument?: { credential?: { token?: unknown } } }
      }
      if (
        complete.payment_data?.handler_id !== PAYMENT_HANDLER_ID ||
        typeof complete.payment_data.instrument?.credential?.token !== 'string'
      ) {
        throw new BadRequest(
          'invalid',
          'payment_data needs the advertised handler and a credential token',
          '$.payment_data',
        )
      }
      if (complete.buyer !== undefined) session.buyer = asObject(complete.buyer, '$.buyer')
      // Complete MUST create an order (ACP §4.4).
      session.status = 'completed'
      session.orderId = `ord_ref${session.id.slice(-4)}`
      reply(200, sessionBody(session))
      return
    }
    // Update is partial (ACP §6.2): an absent field stays as it is, and an
    // explicit null clears it. Validate everything before changing anything.
    const update = asObject(body)
    const next: CheckoutSession = { ...session }
    if (update['line_items'] !== undefined) next.itemIds = itemIdsOf(update['line_items'])
    if (update['buyer'] !== undefined) {
      if (update['buyer'] === null) delete next.buyer
      else next.buyer = asObject(update['buyer'], '$.buyer')
    }
    if (update['fulfillment_details'] !== undefined) {
      if (update['fulfillment_details'] === null) delete next.fulfillmentDetails
      else {
        next.fulfillmentDetails = asObject(update['fulfillment_details'], '$.fulfillment_details')
      }
    }
    if (update['selected_fulfillment_options'] !== undefined) {
      const selected = update['selected_fulfillment_options']
      if (selected === null) delete next.selectedOptionId
      else {
        const optionId = Array.isArray(selected)
          ? (selected[0] as { option_id?: unknown } | undefined)?.option_id
          : undefined
        if (optionId !== 'ship_standard') {
          throw new BadRequest(
            'invalid',
            'unknown fulfillment option',
            '$.selected_fulfillment_options[0].option_id',
          )
        }
        next.selectedOptionId = optionId
      }
    }
    next.status = readiness(next)
    sessions.set(session.id, next)
    reply(200, sessionBody(next))
  }

  async function counterSign(sessionId: string, record: AtribRecord): Promise<SignerEntry> {
    // The merchant signs only a record that describes its own completed order
    // in the context it saw on the session's requests, under a valid agent
    // signature, and only once per order.
    const session = sessions.get(sessionId)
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
    const signer = await signTransactionAttestation(record, MERCHANT_PRIVATE_KEY)
    attestedOrders.add(session.orderId)
    counterSigned.push(sessionId)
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

const UNIT_AMOUNT = 2500
const SHIPPING_AMOUNT = 500
const TAX_RATE = 0.08

/** ready_for_payment needs a fulfillment address and a selected option. */
function readiness(session: CheckoutSession): CheckoutStatus {
  return session.fulfillmentDetails && session.selectedOptionId
    ? 'ready_for_payment'
    : 'not_ready_for_payment'
}

function sessionBody(
  session: CheckoutSession,
  extraMessages: Array<Record<string, unknown>> = [],
): Record<string, unknown> {
  const tax = Math.round(UNIT_AMOUNT * TAX_RATE)
  const lineItems = session.itemIds.map((itemId, index) => ({
    id: `li_${String(index + 1)}`,
    item: { id: itemId },
    quantity: 1,
    name: 'Reference Notebook',
    unit_amount: UNIT_AMOUNT,
    totals: [
      { type: 'items_base_amount', display_text: 'Base amount', amount: UNIT_AMOUNT },
      { type: 'subtotal', display_text: 'Subtotal', amount: UNIT_AMOUNT },
      { type: 'tax', display_text: 'Tax', amount: tax },
      { type: 'total', display_text: 'Total', amount: UNIT_AMOUNT + tax },
    ],
  }))
  const subtotal = lineItems.length * UNIT_AMOUNT
  const totalTax = lineItems.length * tax
  const fulfillment = session.selectedOptionId ? SHIPPING_AMOUNT : 0
  const open = session.status === 'not_ready_for_payment'
  const messages = [
    ...(open && !session.fulfillmentDetails
      ? [
          {
            type: 'error',
            code: 'missing',
            param: '$.fulfillment_details',
            content_type: 'plain',
            content: 'Add a shipping address',
          },
        ]
      : []),
    ...(open && !session.selectedOptionId
      ? [
          {
            type: 'error',
            code: 'missing',
            param: '$.selected_fulfillment_options',
            content_type: 'plain',
            content: 'Select a fulfillment option',
          },
        ]
      : []),
    ...extraMessages,
  ]
  return {
    id: session.id,
    protocol: { version: ACP_VERSION },
    capabilities: {
      payment: {
        handlers: [
          {
            id: PAYMENT_HANDLER_ID,
            name: PAYMENT_HANDLER_NAME,
            version: ACP_VERSION,
            spec: `${MERCHANT_SITE}/handlers/reference_card`,
            requires_delegate_payment: true,
            requires_pci_compliance: false,
            psp: 'reference_psp',
            config_schema: `${MERCHANT_SITE}/handlers/reference_card/config.json`,
            instrument_schemas: [`${MERCHANT_SITE}/handlers/reference_card/instrument.json`],
            config: {},
          },
        ],
      },
    },
    status: session.status,
    currency: session.currency,
    line_items: lineItems,
    fulfillment_options: [
      {
        type: 'shipping',
        id: 'ship_standard',
        title: 'Standard',
        totals: [{ type: 'total', display_text: 'Shipping', amount: SHIPPING_AMOUNT }],
      },
    ],
    ...(session.fulfillmentDetails ? { fulfillment_details: session.fulfillmentDetails } : {}),
    ...(session.selectedOptionId
      ? {
          selected_fulfillment_options: [
            { type: 'shipping', option_id: session.selectedOptionId, item_ids: session.itemIds },
          ],
        }
      : {}),
    totals: [
      { type: 'subtotal', display_text: 'Subtotal', amount: subtotal },
      { type: 'fulfillment', display_text: 'Shipping', amount: fulfillment },
      { type: 'tax', display_text: 'Tax', amount: totalTax },
      { type: 'total', display_text: 'Total', amount: subtotal + fulfillment + totalTax },
    ],
    messages,
    links: [
      { type: 'terms_of_use', url: `${MERCHANT_SITE}/legal/terms` },
      { type: 'privacy_policy', url: `${MERCHANT_SITE}/legal/privacy` },
    ],
    ...(session.buyer ? { buyer: session.buyer } : {}),
    ...(session.status === 'completed' && session.orderId
      ? {
          order: {
            id: session.orderId,
            checkout_session_id: session.id,
            permalink_url: permalinkOf(session.orderId),
          },
        }
      : {}),
  }
}

function itemIdsOf(items: unknown): string[] {
  if (!Array.isArray(items) || items.length === 0) {
    throw new BadRequest('missing', 'line_items needs at least one item', '$.line_items')
  }
  return items.map((item, index) => {
    const id = (item as { id?: unknown } | null)?.id
    if (typeof id !== 'string') {
      throw new BadRequest(
        'invalid',
        'each line item needs an id',
        `$.line_items[${String(index)}].id`,
      )
    }
    return id
  })
}

function asObject(value: unknown, param = '$'): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BadRequest('invalid', 'expected a JSON object', param)
  }
  return value as Record<string, unknown>
}

function unexpected(field: string): never {
  throw new Error(`unexpected ${field} in the completed session`)
}

function permalinkOf(orderId: string): string {
  return `${MERCHANT_SITE}/orders/${orderId}`
}

/** ACP flat error: `type`, `code` and `message`. */
function acpError(
  res: ServerResponse,
  status: number,
  type: 'invalid_request' | 'processing_error' | 'service_unavailable',
  code: string,
  message: string,
): void {
  send(res, status, { type, code, message })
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

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  if (!text) return { ok: true, value: {} }
  try {
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false }
  }
}

/** A 400 the merchant answers with an ACP flat error. */
class BadRequest extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly param?: string,
  ) {
    super(message)
  }
}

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
 * ids deterministic. Requests to the local merchant pass through to the real
 * fetch.
 */
function installRuntimeFakes(merchantBaseUrl: string): RuntimeFakes {
  const submissions: AtribRecord[] = []
  const merchantOrigin = new URL(merchantBaseUrl).origin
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
    if (new URL(url).origin === merchantOrigin) return originalFetch(input, init)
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
 * A UUID-shaped value derived from a label. ACP recommends UUID v4
 * Idempotency-Key values; a real platform draws them at random. These are derived so the packet is reproducible.
 */
function referenceUuid(label: string): string {
  const bytes = createHash('sha256').update(`acp-checkout-reference:${label}`).digest()
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80
  const hex = bytes.subarray(0, 16).toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function jcs(value: unknown): string {
  const json = canonicalize(value)
  if (json === undefined) throw new Error('value has no JSON form')
  return json
}

const result = await runAcpCheckoutReference()
// eslint-disable-next-line no-console -- the proof prints its result for the packet and the test
console.log(JSON.stringify(result, null, 2))
