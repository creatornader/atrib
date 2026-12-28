// SPDX-License-Identifier: Apache-2.0

/**
 * Sealed-commitment conformance (D206, spec §2.13).
 *
 * Reads the committed vectors, never the generator
 * (packages/log-dev/scripts/generate-conformance-2.13.ts), and checks them with
 * the reference reading in ./seal-proof-reference.ts.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { computeRoot, hexEncode, type AtribRecord } from '@atrib/mcp'
import { evaluateDelegation, type DelegationCertificate } from '../src/delegation.js'
import { applyRevocation, buildRevocationRegistry } from '../src/revocations.js'
import {
  BATCH_TYPE,
  SEAL_TYPE,
  boundedFacts,
  entryBytes,
  orderAgainst,
  publicationAction,
  streamFacts,
  treeCommitment,
  treeRecordValid,
  treeRoot,
  verifySealProof,
  type SealProof,
} from './seal-proof-reference.js'

const CORPUS = join(__dirname, '../../../spec/conformance/2.13')

interface CaseFile<I, E> {
  name: string
  input: I
  expected: E
}
interface Presented {
  record: AtribRecord
  proof: SealProof
}
type WithTrust = { trusted_logs: Record<string, string> }

/** §1.11.4: a key with no valid certificate stands for itself. */
async function principal(
  record: AtribRecord,
  certificates: DelegationCertificate[],
): Promise<string> {
  const { principal_key } = await evaluateDelegation(record, null, certificates)
  return principal_key ?? record.creator_key
}

function load<I, E>(name: string): CaseFile<I, E> {
  return JSON.parse(readFileSync(join(CORPUS, 'cases', `${name}.json`), 'utf8')) as CaseFile<I, E>
}

const manifest = JSON.parse(readFileSync(join(CORPUS, 'manifest.json'), 'utf8')) as {
  cases: { name: string }[]
}
const names = manifest.cases.map((entry) => entry.name)
const OTHER_CASES = [
  'tree-leaves-are-raw-bytes',
  'empty-batch',
  'seal-entry-shape',
  'revocation-order',
  'batch-signer-principal',
  'batch-stream',
  'fact-bounds',
  'publication-level',
]

describe('sealed commitments conformance (§2.13)', () => {
  it.each(names.filter((name) => !OTHER_CASES.includes(name)))('%s', async (name) => {
    const { input, expected } = load<Presented & WithTrust, unknown>(name)
    const first = await verifySealProof(input.record, input.proof, input.trusted_logs)
    expect(first).toEqual(expected)
    expect(await verifySealProof(input.record, input.proof, input.trusted_logs)).toEqual(first)
  })

  it('tree-leaves-are-raw-bytes', () => {
    const { input, expected } = load<
      { leaves: string[] },
      { root: string; root_over_strings: string; args_hash: string }
    >('tree-leaves-are-raw-bytes')
    const overStrings = input.leaves.map((leaf) => new TextEncoder().encode(leaf))
    expect(treeRoot(input.leaves)).toBe(expected.root)
    expect(`sha256:${hexEncode(computeRoot(overStrings))}`).toBe(expected.root_over_strings)
    expect(expected.root_over_strings).not.toBe(expected.root)
    expect(treeCommitment(expected.root, input.leaves.length)).toBe(expected.args_hash)
  })

  it('empty-batch', async () => {
    const { input, expected } = load<
      { record: AtribRecord },
      { valid: boolean; root: string; size: number }
    >('empty-batch')
    expect(treeRoot([])).toBe(expected.root)
    expect(await treeRecordValid({ ...input, ...expected }, BATCH_TYPE)).toBe(expected.valid)
  })

  it('seal-entry-shape', async () => {
    const { input, expected } = load<
      { busy: AtribRecord; quiet: AtribRecord },
      {
        busy_entry_hex: string
        quiet_entry_hex: string
        event_type_byte: number
        size: number
        busy_root: string
        quiet_root: string
      }
    >('seal-entry-shape')
    const busy = entryBytes(input.busy)
    const quiet = entryBytes(input.quiet)
    expect(hexEncode(busy)).toBe(expected.busy_entry_hex)
    expect(hexEncode(quiet)).toBe(expected.quiet_entry_hex)
    // §2.3.1: version, creator_key + context_id, and the type byte are shared.
    expect(busy[0]).toBe(quiet[0])
    expect(busy.slice(33, 81)).toEqual(quiet.slice(33, 81))
    expect([busy[89], quiet[89]]).toEqual([expected.event_type_byte, expected.event_type_byte])
    const { size } = expected
    expect(
      await treeRecordValid({ record: input.busy, root: expected.busy_root, size }, SEAL_TYPE),
    ).toBe(true)
    expect(
      await treeRecordValid({ record: input.quiet, root: expected.quiet_root, size }, SEAL_TYPE),
    ).toBe(true)
  })

  it('revocation-order', async () => {
    const { input, expected } = load<
      WithTrust & {
        rows: (Presented & { name: string; revocation_positions: Record<string, number> })[]
      },
      { orders: string[] }
    >('revocation-order')
    for (const [i, row] of input.rows.entries()) {
      const result = await verifySealProof(row.record, row.proof, input.trusted_logs)
      if (!result.valid) throw new Error(result.errors.join())
      expect(orderAgainst(result.log_positions, row.revocation_positions), row.name).toBe(
        expected.orders[i],
      )
      // In one log, the shipped §1.9.3 rule reads the position as an ordinary log index.
      const [log, ...others] = Object.keys(row.revocation_positions)
      const log_index = result.log_positions[log!]
      if (others.length > 0 || log_index === undefined) continue
      const registry = buildRevocationRegistry([
        {
          event_type: 'https://atrib.dev/v1/types/key_revocation',
          revoked_key: row.record.creator_key,
          revocation_reason: 'compromise',
          log_index: row.revocation_positions[log!]!,
        },
      ])
      const node = {
        creator_key: row.record.creator_key,
        log_index,
        verification_state: 'log_committed' as const,
      }
      expect(applyRevocation(node, registry), row.name).toBe(
        expected.orders[i] === 'before' ? 'log_committed' : 'revoked_after_revocation',
      )
    }
  })

  it('batch-signer-principal', async () => {
    const { input, expected } = load<
      WithTrust & {
        record: AtribRecord
        other_machine_proof: SealProof
        rows: { name: string; batch: AtribRecord; certificates: DelegationCertificate[] }[]
      },
      { proof_valid: boolean; same_principal: boolean[] }
    >('batch-signer-principal')
    const { valid } = await verifySealProof(
      input.record,
      input.other_machine_proof,
      input.trusted_logs,
    )
    expect(valid).toBe(expected.proof_valid)
    for (const [i, { name, batch, certificates }] of input.rows.entries()) {
      const same =
        (await principal(input.record, certificates)) === (await principal(batch, certificates))
      expect(same, name).toBe(expected.same_principal[i])
    }
  })

  it('batch-stream', async () => {
    const { input, expected } = load<
      {
        certificates: DelegationCertificate[]
        rows: { name: string; batches: AtribRecord[] }[]
      },
      { rows: unknown[] }
    >('batch-stream')
    for (const [i, { name, batches }] of input.rows.entries()) {
      const signers = await Promise.all(
        batches.map((batch) => principal(batch, input.certificates)),
      )
      const stream = batches.filter((_, k) => signers[k] === signers[0])
      expect(streamFacts(stream), name).toEqual(expected.rows[i])
    }
  })

  it('fact-bounds', () => {
    const { input, expected } = load<
      { rows: { record_before_seal_ms: number; size: number }[] },
      { rows: unknown[] }
    >('fact-bounds')
    expect(input.rows.map((row) => boundedFacts(row.record_before_seal_ms, row.size))).toEqual(
      expected.rows,
    )
  })

  it('publication-level', () => {
    const { input, expected } = load<
      { rows: { level: string | null; event_type: string; signer_publishes?: boolean }[] },
      { actions: string[] }
    >('publication-level')
    expect(
      input.rows.map((row) => publicationAction(row.level, row.event_type, row.signer_publishes)),
    ).toEqual(expected.actions)
  })
})
