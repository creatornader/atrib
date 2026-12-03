// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import type { AcpCheckoutReferenceResult } from '../examples/acp-checkout-reference/acp-checkout-reference.js'

const execFileAsync = promisify(execFile)
const workspaceRoot = join(process.cwd(), '..', '..')
const tsxBin = join(
  workspaceRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
)

async function run(): Promise<{ stdout: string; result: AcpCheckoutReferenceResult }> {
  const { stdout } = await execFileAsync(
    tsxBin,
    ['examples/acp-checkout-reference/acp-checkout-reference.ts'],
    { cwd: process.cwd(), timeout: 30000, maxBuffer: 1024 * 1024 },
  )
  return { stdout, result: JSON.parse(stdout.trim()) as AcpCheckoutReferenceResult }
}

describe('ACP checkout reference proof', () => {
  let stdout = ''
  let result: AcpCheckoutReferenceResult

  beforeAll(async () => {
    ;({ stdout, result } = await run())
  }, 30000)

  it('signs one agent-side transaction at ACP completion and counts two trusted signers', () => {
    expect(result.ok).toBe(true)
    expect(result.scope).toEqual({
      acp_version: '2026-04-17',
      binding: 'rest',
      merchant: 'local-http-server',
      real_funds_moved: false,
      payment_handler: 'placeholder',
    })
    expect(
      result.steps.map((step) => [step.operation, step.checkout_status, step.detected_protocol]),
    ).toEqual([
      ['discover', null, null],
      ['create', 'not_ready_for_payment', null],
      ['update', 'ready_for_payment', null],
      ['retrieve', 'ready_for_payment', null],
      ['complete', 'completed', 'ACP'],
    ])
    expect(result.steps.every((step) => step.atrib_context_sent)).toBe(true)
    // Each POST echoes its own key; a GET carries none.
    expect(result.steps.map((step) => step.idempotency_key_echoed)).toEqual([
      null,
      true,
      true,
      null,
      true,
    ])
    expect(result.steps.find((step) => step.operation === 'complete')?.order_present).toBe(true)
    expect(result.open_protocol_surface.acp_requests).toBe(5)
    expect(result.open_protocol_surface.required_headers).toEqual([
      'Authorization',
      'API-Version',
      'Content-Type',
      'Idempotency-Key',
    ])
    // Create, update and complete are POSTs and each carry their own key.
    expect(result.open_protocol_surface.idempotency_keys_sent).toBe(3)
    expect(result.merchant_checks).toEqual({
      idempotent_replay_returns_stored_result: true,
      reused_key_with_different_body_refused: true,
      stored_refusal_replayed_for_same_key: true,
      missing_idempotency_key_refused: true,
      oversized_idempotency_key_refused: true,
      missing_api_version_refused: true,
      missing_authorization_refused: true,
      non_json_content_type_refused: true,
      create_without_capabilities_refused: true,
      explicit_null_clears_a_field: true,
      cancel_after_completion_refused: true,
      record_with_other_content_id_refused: true,
      record_with_other_context_id_refused: true,
      record_with_broken_agent_signature_refused: true,
      second_record_for_the_order_refused: true,
    })

    expect(result.signed_records).toMatchObject({
      transaction_content_id_matches_order_permalink: true,
      transaction_context_matches_session: true,
      transaction_warning_recorded: true,
      transaction_records_signed: 1,
      agent_signer_count: 1,
      counterparty_attested_signer_count: 2,
      verifier: {
        valid: true,
        signature_ok: true,
        cross_attestation_signers_count: 2,
        cross_attestation_signers_valid: 2,
        cross_attestation_missing: false,
        cross_attestation_signers_trusted: 2,
        cross_attestation_sybil_suspected: false,
      },
      negative_controls: {
        merchant_key_untrusted_sybil_suspected: true,
        agent_signature_alone_cross_attestation_missing: true,
      },
    })
    expect(result.proof).toEqual({
      every_acp_request_carried_atrib_context: true,
      merchant_saw_session_context_id: true,
      no_record_before_completion: true,
      completion_response_detected_as_acp: true,
      same_body_with_ucp_envelope_detected_as_ucp: true,
      order_webhook_counts_only_when_completed: true,
      merchant_enforces_acp_request_rules: true,
      merchant_checked_record_before_signing: true,
      counterparty_attested_same_transaction_bytes: true,
      verifier_counts_two_trusted_signers: true,
      verifier_flags_untrusted_and_missing_counterparty: true,
    })

    for (const hash of [
      result.signed_records.agent_transaction_record_hash,
      result.signed_records.counterparty_attested_transaction_hash,
      result.signed_records.transaction_content_id,
    ]) {
      expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/u)
    }
    // Checkout facts and bodies leave only as keyed commitments (§8.3).
    expect(result.checkout_facts.commitment_scheme).toBe('hmac-sha256')
    for (const commitment of [
      result.checkout_facts.checkout_session_id_hmac,
      result.checkout_facts.order_id_hmac,
      result.checkout_facts.order_permalink_hmac,
      result.checkout_facts.buyer_hmac,
      result.checkout_facts.shipping_address_hmac,
      result.checkout_facts.payment_credential_hmac,
      ...result.steps.map((step) => step.response_hmac),
    ]) {
      expect(commitment).toMatch(/^hmac-sha256:[0-9a-f]{64}$/u)
    }

    // Buyer details, the address, the payment and bearer tokens and raw
    // bodies stay out.
    for (const secret of [
      'buyer@example.com',
      'Grace',
      '1 Reference Way',
      'reference-shared-payment-token-0001',
      'reference-merchant-api-token',
      'Reference Notebook',
      'ord_ref',
      'cs_ref',
      'merchant.example',
      '127.0.0.1:',
    ]) {
      expect(stdout).not.toContain(secret)
    }
  })

  it('matches the committed proof packet byte for byte', async () => {
    const packet = await readFile(
      join(workspaceRoot, 'proof-packets', 'acp-checkout-reference', 'verifier-output.json'),
      'utf8',
    )
    expect(stdout).toBe(packet)
  })
})
