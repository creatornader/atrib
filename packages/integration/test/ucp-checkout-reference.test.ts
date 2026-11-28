// SPDX-License-Identifier: Apache-2.0

import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { describe, expect, it } from 'vitest'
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
  it('signs one agent-side transaction at UCP completion and counts two trusted signers', async () => {
    const { stdout, result } = await run()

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
    })
    expect(result.proof).toEqual({
      every_ucp_request_carried_atrib_context: true,
      business_saw_session_context_id: true,
      no_record_before_completion: true,
      complete_in_progress_not_treated_as_transaction: true,
      completed_checkout_detected_as_ucp: true,
      same_body_without_ucp_envelope_detected_as_acp: true,
      one_transaction_record_signed: true,
      counterparty_attested_same_transaction_bytes: true,
      verifier_counts_two_trusted_signers: true,
    })

    for (const hash of [
      result.signed_records.agent_transaction_record_hash,
      result.signed_records.counterparty_attested_transaction_hash,
      result.signed_records.transaction_content_id,
      result.checkout_facts.checkout_id_hash,
      result.checkout_facts.order_id_hash,
      result.checkout_facts.order_permalink_hash,
      result.checkout_facts.buyer_hash,
      result.checkout_facts.payment_instrument_hash,
      ...result.steps.map((step) => step.response_hash),
    ]) {
      expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/u)
    }

    // Buyer details, the payment credential and raw bodies stay out.
    for (const secret of [
      'buyer@example.com',
      'Ada',
      'reference-payment-token-0001',
      'Reference T-Shirt',
      'ord_ref',
    ]) {
      expect(stdout).not.toContain(secret)
    }
  }, 30000)

  it('matches the committed proof packet byte for byte', async () => {
    const { result } = await run()
    const packet = JSON.parse(
      await readFile(
        join(workspaceRoot, 'proof-packets', 'ucp-checkout-reference', 'verifier-output.json'),
        'utf8',
      ),
    ) as UcpCheckoutReferenceResult
    expect(result).toEqual(packet)
  }, 30000)
})
