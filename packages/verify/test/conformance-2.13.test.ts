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
    type Side = 'sealed_before' | 'sealed_after' | 'sealed_elsewhere'
    const { input, expected } = load<
      Record<Side, Presented> & WithTrust & { revocation: { log_id: string; log_index: number } },
      Record<Side, string>
    >('revocation-order')
    for (const side of Object.keys(expected) as Side[]) {
      const { record, proof } = input[side]
      const result = await verifySealProof(record, proof, input.trusted_logs)
      if (!result.valid) throw new Error(result.errors.join())
      const order = orderAgainst(result.log_positions, input.revocation)
      expect(order, side).toBe(expected[side])
      if (order === 'unknown') continue
      // The shipped §1.9.3 rule reads the position as an ordinary log index.
      const registry = buildRevocationRegistry([
        {
          event_type: 'https://atrib.dev/v1/types/key_revocation',
          revoked_key: record.creator_key,
          revocation_reason: 'compromise',
          log_index: input.revocation.log_index,
        },
      ])
      const node = {
        creator_key: record.creator_key,
        log_index: result.log_positions[input.revocation.log_id]!,
        verification_state: 'log_committed' as const,
      }
      expect(applyRevocation(node, registry)).toBe(
        order === 'before' ? 'log_committed' : 'revoked_after_revocation',
      )
    }
  })

  it('batch-signer-principal', async () => {
    const { input, expected } = load<
      { certificates: DelegationCertificate[]; own: Presented; other: Presented } & WithTrust,
      { own: boolean; other: boolean; without_certificates: null }
    >('batch-signer-principal')
    const samePrincipal = async (
      { record, proof }: Presented,
      certificates: DelegationCertificate[],
    ): Promise<boolean | null> => {
      expect((await verifySealProof(record, proof, input.trusted_logs)).valid).toBe(true)
      const signer = await evaluateDelegation(record, null, certificates)
      const batch = await evaluateDelegation(proof.batch.record, null, certificates)
      if (signer.principal_key === null || batch.principal_key === null) return null
      return signer.principal_key === batch.principal_key
    }
    expect(await samePrincipal(input.own, input.certificates)).toBe(expected.own)
    expect(await samePrincipal(input.other, input.certificates)).toBe(expected.other)
    expect(await samePrincipal(input.own, [])).toBe(expected.without_certificates)
  })

  it('batch-stream', async () => {
    const { input, expected } = load<
      {
        certificates: DelegationCertificate[]
        rows: { name: string; batches: AtribRecord[] }[]
      },
      { rows: { gaps: number; forks: number }[] }
    >('batch-stream')
    for (const [i, { name, batches }] of input.rows.entries()) {
      const signers = await Promise.all(
        batches.map(async (batch) => {
          const { principal_key } = await evaluateDelegation(batch, null, input.certificates)
          return principal_key ?? batch.creator_key
        }),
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
      { rows: { level: string | null; event_type: string }[] },
      { actions: string[] }
    >('publication-level')
    expect(input.rows.map((row) => publicationAction(row.level, row.event_type))).toEqual(
      expected.actions,
    )
  })
})
