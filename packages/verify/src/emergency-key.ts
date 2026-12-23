// SPDX-License-Identifier: Apache-2.0

/**
 * §1.9.2 rule 2: a `compromise` revocation signed by a pre-registered
 * emergency key.
 *
 * The emergency key must appear in the `emergency_keys` of the identity
 * claim for `revoked_key`, in a directory state anchored to the log before
 * the revocation's log index. A signed timestamp is not evidence of that
 * order, so the evidence is one anchored directory state:
 *
 *   1. a `directory_anchor` body signed by the caller-pinned directory
 *      operator key, with its log proof bundle under the caller-pinned log
 *      key, at a log index below the revocation's;
 *   2. the directory's lookup of `revoked_key` at that anchor's epoch, whose
 *      AKD proof verifies against the anchored root and commits to exactly
 *      the claim presented;
 *   3. that claim, signed by `revoked_key`, listing the emergency key.
 *
 * Any one such state is enough. A later claim version that drops the key
 * does not undo it: the case rule 2 exists for is a thief holding
 * `revoked_key`, who could publish that version.
 */

import * as ed25519 from '@noble/ed25519'
import { sha256 } from '@noble/hashes/sha2.js'
import canonicalize from 'canonicalize'

import { base64urlDecodeCanonical } from '@atrib/mcp'
import { canonicalKey } from './canonical-key.js'
import {
  verifyAnchorBody,
  verifyAnchorProofBundle,
  type AnchorBody,
  type DirectoryAnchorProofBundle,
  type IdentityClaim,
  type VerifiedLookupProof,
  type VerifyLookupProofInput,
} from './resolve-identity.js'
import type { TrustedCheckpointKey } from './witness.js'

/** One anchored directory state showing the emergency key's registration. */
export interface EmergencyKeyRegistrationEvidence {
  /** Signed `directory_anchor` record body (`GET /v6/anchors/<hash>` on the directory). */
  anchor: AnchorBody
  /** The anchor's log proof bundle (`GET /v1/proof/<hash>` on the log). */
  anchor_proof: DirectoryAnchorProofBundle
  /** The directory's lookup of `revoked_key` at the anchor's epoch (`GET /v6/lookup/<key>?at=<epoch>`). */
  lookup: {
    claim: IdentityClaim
    version: number
    /** Base64url AKD lookup proof. */
    proof: string
    epoch: number
  }
}

/** Keys and callbacks the caller pins to check registration evidence. */
export interface EmergencyKeyTrust {
  /** Directory operator key that signs `directory_anchor` records. */
  directoryOperatorKey: string
  /** The directory's signed-note origin, e.g. `directory.atrib.dev/v6`. */
  directoryOrigin: string
  /** Log checkpoint key the anchor's inclusion is checked against. */
  logCheckpointKey: TrustedCheckpointKey
  /** Directory operator's VRF public key (32 bytes). */
  directoryVrfPublicKey: Uint8Array
  /** `verifyLookupProofValue` from `@atrib/directory`. */
  verifyLookupProofValue: (input: VerifyLookupProofInput) => VerifiedLookupProof | null
}

/** The revocation fields rule 2 reads. */
export interface EmergencyRevocationLike {
  creator_key: string
  revoked_key: string
  revocation_reason: string
  emergency_signed_by?: string
}

export type EmergencyKeyRegistrationResult =
  | {
      registered: true
      anchor_log_index: number
      directory_epoch: number
    }
  | {
      registered: false
      reason:
        | 'revocation_log_index_invalid'
        | 'evidence_malformed'
        | 'reason_not_permitted'
        | 'emergency_signed_by_mismatch'
        | 'anchor_invalid'
        | 'anchor_not_before_revocation'
        | 'lookup_epoch_mismatch'
        | 'lookup_proof_invalid'
        | 'claim_not_proved'
        | 'claim_not_for_revoked_key'
        | 'claim_signature_invalid'
        | 'emergency_key_not_registered'
      warnings: string[]
    }

type FailureReason = Extract<EmergencyKeyRegistrationResult, { registered: false }>['reason']

/**
 * Check §1.9.2 rule 2 for one revocation. The revocation record's own
 * Ed25519 signature is the caller's job (`verifyRecord`, §1.4.3); this
 * decides whether its signer was a registered emergency key.
 *
 * Never throws (§5.8): malformed evidence is a failure with a reason.
 */
export async function verifyEmergencyKeyRegistration(
  revocation: EmergencyRevocationLike,
  revocationLogIndex: number,
  evidence: EmergencyKeyRegistrationEvidence,
  trust: EmergencyKeyTrust,
): Promise<EmergencyKeyRegistrationResult> {
  const warnings: string[] = []
  try {
    return await checkRegistration(revocation, revocationLogIndex, evidence, trust, warnings)
  } catch (e) {
    warnings.push(`emergency-evidence-malformed: ${e instanceof Error ? e.message : String(e)}`)
    return { registered: false, reason: 'evidence_malformed', warnings }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function checkRegistration(
  revocation: EmergencyRevocationLike,
  revocationLogIndex: number,
  evidence: EmergencyKeyRegistrationEvidence,
  trust: EmergencyKeyTrust,
  warnings: string[],
): Promise<EmergencyKeyRegistrationResult> {
  const fail = (reason: FailureReason): EmergencyKeyRegistrationResult => ({
    registered: false,
    reason,
    warnings,
  })

  // The order check below compares against this; a missing or NaN index
  // would make every comparison false and skip it.
  if (!Number.isSafeInteger(revocationLogIndex) || revocationLogIndex < 0) {
    return fail('revocation_log_index_invalid')
  }
  if (
    !isObject(evidence) ||
    !isObject(evidence.anchor) ||
    !isObject(evidence.anchor.metadata) ||
    !isObject(evidence.anchor_proof) ||
    !isObject(evidence.lookup) ||
    !isObject(evidence.lookup.claim) ||
    typeof evidence.lookup.proof !== 'string' ||
    typeof evidence.anchor.metadata.directory_root !== 'string' ||
    !Number.isSafeInteger(evidence.anchor.metadata.directory_epoch)
  ) {
    return fail('evidence_malformed')
  }
  if (revocation.revocation_reason !== 'compromise') return fail('reason_not_permitted')
  if (
    typeof revocation.emergency_signed_by !== 'string' ||
    revocation.emergency_signed_by !== revocation.creator_key
  ) {
    return fail('emergency_signed_by_mismatch')
  }
  const revokedKey = canonicalKey(revocation.revoked_key)
  const emergencyKey = revocation.creator_key

  // 1. The anchor: operator-signed, in the log, before the revocation.
  const anchor = evidence.anchor
  const proofBundle = evidence.anchor_proof
  let recordHash: string
  try {
    const canonical = canonicalize(anchor)
    if (typeof canonical !== 'string') return fail('anchor_invalid')
    recordHash = `sha256:${Buffer.from(sha256(new TextEncoder().encode(canonical))).toString('hex')}`
  } catch {
    return fail('anchor_invalid')
  }
  if (!Number.isSafeInteger(proofBundle?.log_index) || proofBundle.log_index < 0) {
    return fail('anchor_invalid')
  }
  const commitment = {
    record_hash: recordHash,
    log_index: proofBundle.log_index,
    creator_key: anchor.creator_key,
    context_id: anchor.context_id,
    timestamp_ms: anchor.timestamp,
    event_type: 'directory_anchor',
  }
  if (
    anchor.creator_key !== trust.directoryOperatorKey ||
    !(await verifyAnchorBody(
      anchor,
      trust.directoryOperatorKey,
      commitment,
      trust.directoryOrigin,
      warnings,
      'emergency-anchor',
    )) ||
    !(await verifyAnchorProofBundle(
      proofBundle,
      commitment,
      trust.logCheckpointKey,
      warnings,
      'emergency-anchor',
    ))
  ) {
    return fail('anchor_invalid')
  }
  if (proofBundle.log_index >= revocationLogIndex) return fail('anchor_not_before_revocation')

  // 2. The lookup at the anchor's epoch proves exactly this claim.
  const { lookup } = evidence
  if (lookup.epoch !== anchor.metadata.directory_epoch) return fail('lookup_epoch_mismatch')
  let proved: VerifiedLookupProof | null
  try {
    proved = trust.verifyLookupProofValue({
      vrfPublicKey: trust.directoryVrfPublicKey,
      rootHash: new Uint8Array(Buffer.from(anchor.metadata.directory_root, 'hex')),
      currentEpoch: anchor.metadata.directory_epoch,
      label: revokedKey,
      proof: new Uint8Array(Buffer.from(lookup.proof, 'base64url')),
    })
  } catch (e) {
    warnings.push(`emergency-lookup-proof-malformed: ${e instanceof Error ? e.message : String(e)}`)
    return fail('lookup_proof_invalid')
  }
  if (!proved) return fail('lookup_proof_invalid')
  const served = canonicalize(lookup.claim)
  if (
    typeof served !== 'string' ||
    !Buffer.from(proved.value).equals(Buffer.from(new TextEncoder().encode(served)))
  ) {
    return fail('claim_not_proved')
  }

  // 3. The claim is revoked_key's own and lists the emergency key.
  const claim = lookup.claim
  if (claim.creator_key !== revokedKey) return fail('claim_not_for_revoked_key')
  if (!(await claimSignatureValid(claim))) return fail('claim_signature_invalid')
  const listed = Array.isArray(claim.emergency_keys)
    ? claim.emergency_keys.filter((k): k is string => typeof k === 'string').map(canonicalKey)
    : []
  if (!listed.includes(emergencyKey)) return fail('emergency_key_not_registered')

  return {
    registered: true,
    anchor_log_index: proofBundle.log_index,
    directory_epoch: anchor.metadata.directory_epoch,
  }
}

/** §6.1: the claim is signed by `creator_key` over its JCS form with `signature: ""`. */
async function claimSignatureValid(claim: IdentityClaim): Promise<boolean> {
  try {
    const canonical = canonicalize({ ...claim, signature: '' })
    if (typeof canonical !== 'string') return false
    return await ed25519.verifyAsync(
      base64urlDecodeCanonical(claim.signature),
      new TextEncoder().encode(canonical),
      base64urlDecodeCanonical(claim.creator_key),
    )
  } catch {
    return false
  }
}
