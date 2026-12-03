// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { beforeAll, describe, expect, it } from 'vitest'
import type { UcpCheckoutReferenceResult } from '../examples/ucp-checkout-reference/ucp-checkout-reference.js'

const execFileAsync = promisify(execFile)
const workspaceRoot = join(process.cwd(), '..', '..')
const tsxBin = join(
  workspaceRoot,
  'node_modules',
  '.bin',
  process.platform === 'win32' ? 'tsx.cmd' : 'tsx',
)

async function run(): Promise<{ stdout: string; result: UcpCheckoutReferenceResult }> {
  const { stdout } = await execFileAsync(
    tsxBin,
    ['examples/ucp-checkout-reference/ucp-checkout-reference.ts'],
    { cwd: process.cwd(), timeout: 30000, maxBuffer: 1024 * 1024 },
  )
  return { stdout, result: JSON.parse(stdout.trim()) as UcpCheckoutReferenceResult }
}

describe('UCP checkout reference proof', () => {
  let stdout = ''
  let result: UcpCheckoutReferenceResult

  beforeAll(async () => {
    ;({ stdout, result } = await run())
  }, 30000)

  it('signs one agent-side transaction at UCP completion and counts two trusted signers', () => {
    expect(result.ok).toBe(true)
    expect(result.scope).toEqual({
      ucp_version: '2026-08-25',
      binding: 'rest',
      business: 'local-http-server',
      real_funds_moved: false,
      payment_handler: 'placeholder',
    })
    expect(
      result.steps.map((step) => [step.operation, step.checkout_status, step.detected_protocol]),
    ).toEqual([
      ['discover', null, null],
      ['create', 'incomplete', null],
      ['update', 'ready_for_complete', null],
      ['complete', 'complete_in_progress', null],
      ['get', 'completed', 'UCP'],
    ])
    expect(result.steps.every((step) => step.atrib_context_sent)).toBe(true)
    expect(result.steps.find((step) => step.operation === 'complete')?.order_present).toBe(false)
    expect(result.open_protocol_surface.ucp_requests).toBe(5)
    expect(result.open_protocol_surface.required_headers).toEqual([
      'UCP-Agent',
      'Request-Id',
      'Idempotency-Key',
    ])
    // Create, update and complete each carry their own Idempotency-Key.
    expect(result.open_protocol_surface.idempotency_keys_sent).toBe(3)
    expect(result.business_checks).toEqual({
      idempotent_replay_returns_stored_result: true,
      reused_key_with_different_body_refused: true,
      missing_idempotency_key_refused: true,
      malformed_idempotency_key_refused: true,
      missing_request_id_refused: true,
      key_reused_on_another_checkout_refused: true,
      keys_scoped_per_platform: true,
      update_during_complete_in_progress_refused: true,
      buyer_without_email_left_incomplete: true,
      complete_without_advertised_instrument_refused: true,
      buyer_email_not_string_refused: true,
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
        business_key_untrusted_sybil_suspected: true,
        agent_signature_alone_cross_attestation_missing: true,
      },
    })
    expect(result.proof).toEqual({
      every_ucp_request_carried_atrib_context: true,
      business_saw_session_context_id: true,
      no_record_before_completion: true,
      complete_in_progress_not_treated_as_transaction: true,
      completed_checkout_detected_as_ucp: true,
      same_body_without_ucp_envelope_detected_as_acp: true,
      business_enforces_ucp_request_rules: true,
      business_checked_record_before_signing: true,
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
      result.checkout_facts.checkout_id_hmac,
      result.checkout_facts.order_id_hmac,
      result.checkout_facts.order_permalink_hmac,
      result.checkout_facts.buyer_hmac,
      result.checkout_facts.payment_instrument_hmac,
      ...result.steps.map((step) => step.response_hmac),
    ]) {
      expect(commitment).toMatch(/^hmac-sha256:[0-9a-f]{64}$/u)
    }

    // Buyer details, the payment credential and raw bodies stay out.
    for (const secret of [
      'buyer@example.com',
      'Ada',
      'reference-payment-token-0001',
      'Reference T-Shirt',
      'ord_ref',
      'chk_ref',
      'instr_reference_1',
      'business.example',
      '127.0.0.1:',
    ]) {
      expect(stdout).not.toContain(secret)
    }
  })

  it('matches the committed proof packet byte for byte', async () => {
    const packet = await readFile(
      join(workspaceRoot, 'proof-packets', 'ucp-checkout-reference', 'verifier-output.json'),
      'utf8',
    )
    expect(stdout).toBe(packet)
  })
})
