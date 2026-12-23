// Conformance tests against spec/conformance/1.9/, verifies that
// buildRevocationRegistry + applyRevocation produce the verification
// states the corpus declares as expected, and that
// evaluateRevokerAuthorization decides each revoker_authorization case
// (§1.9.2 rules 1 and 2) the way the corpus expects.
//
// Per spec §1.9.4, every implementation that processes key_revocation
// records MUST pass these vectors. This test is the @atrib/verify
// reference implementation's pass.

import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { directoryVrfPublicKey, verifyLookupProofValue } from '@atrib/directory'
import { verifyRecord } from '@atrib/mcp'
import { evaluateRevokerAuthorization, type KeyRevocationRecordLike } from '../src/delegation.js'
import type { EmergencyKeyRegistrationEvidence } from '../src/emergency-key.js'
import { buildRevocationRegistry, applyRevocation } from '../src/revocations.js'
import type { MinimalRecord } from '../src/revocations.js'
import type { VerificationState } from '../src/types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS = resolve(HERE, '../../../spec/conformance/1.9/cases')

interface ConformanceCase {
  name: string
  spec_section: string
  kind?: undefined
  description: string
  input: {
    log_entries: { log_index: number; record: MinimalRecord }[]
  }
  expected: {
    verification_states: Record<string, string>
  }
}

interface RevokerAuthorizationCase {
  name: string
  spec_section: string
  kind: 'revoker_authorization'
  description: string
  input: {
    trust: {
      directory_operator_key: string
      directory_origin: string
      log_checkpoint_key: { name: string; public_key_b64u: string }
      directory_vrf_public_key_b64u: string
    }
    revocation: KeyRevocationRecordLike
    revocation_log_index: number
    emergency_registration?: EmergencyKeyRegistrationEvidence
  }
  expected: { authorized: boolean; rule?: string; reason?: string }
}

const b64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, 'base64url'))

describe('spec §1.9 conformance corpus', () => {
  const files = readdirSync(CORPUS).filter((f) => f.endsWith('.json'))
  expect(files.length).toBeGreaterThan(0)

  for (const file of files) {
    it(`passes ${file}`, async () => {
      const c = JSON.parse(readFileSync(join(CORPUS, file), 'utf-8')) as
        ConformanceCase | RevokerAuthorizationCase
      if (c.kind === 'revoker_authorization') {
        const { trust, revocation, revocation_log_index, emergency_registration } = c.input
        // Every revocation in the corpus is validly signed by its creator_key,
        // so each case isolates the authorization decision.
        expect(await verifyRecord(revocation)).toBe(true)
        // The corpus pins the reference directory's VRF key.
        expect(trust.directory_vrf_public_key_b64u).toBe(
          Buffer.from(await directoryVrfPublicKey()).toString('base64url'),
        )
        const result = await evaluateRevokerAuthorization(revocation, [], [], {
          revocationLogIndex: revocation_log_index,
          evidence: emergency_registration,
          trust: {
            directoryOperatorKey: trust.directory_operator_key,
            directoryOrigin: trust.directory_origin,
            logCheckpointKey: {
              name: trust.log_checkpoint_key.name,
              publicKey: b64u(trust.log_checkpoint_key.public_key_b64u),
            },
            directoryVrfPublicKey: b64u(trust.directory_vrf_public_key_b64u),
            verifyLookupProofValue,
          },
        })
        expect(result, `case ${c.name}`).toEqual(c.expected)
        return
      }
      const minimal: MinimalRecord[] = c.input.log_entries.map(({ log_index, record }) => ({
        ...record,
        log_index,
      }))
      const registry = buildRevocationRegistry(minimal)

      for (const entry of c.input.log_entries) {
        const idxStr = String(entry.log_index)
        const expected = c.expected.verification_states[idxStr]
        if (!expected) continue
        // Each entry starts as signature_valid (we assume the corpus signed
        // them validly; the conformance check is the revocation transition).
        const node = {
          creator_key: entry.record.creator_key ?? null,
          log_index: entry.log_index,
          verification_state: 'signature_valid' as VerificationState,
        }
        const actual = applyRevocation(node, registry)
        expect(actual, `case ${c.name}, log_index ${idxStr}`).toBe(expected)
      }
    })
  }
})
