// SPDX-License-Identifier: Apache-2.0

/**
 * Delegation-certificate evaluation per spec §1.11 (D140).
 *
 * Promoted from the reference implementation in
 * `test/conformance-delegation-certificates.test.ts`: the §1.11.4
 * verifier walk (record → run key → certificate → principal), offline and
 * deterministic, plus the §1.9.2 signing-rule-3 revoker authorization for
 * principal-signed run-key revocations (§1.11.5).
 *
 * Every output of this module is a fact/signal in the §6.7.3 posture:
 * NOTHING here alters record validity. A record signed directly by a
 * principal is delegation depth 0 — no certificate exists or is needed,
 * and verification is byte-for-byte the §1.4.3 procedure. An invalid,
 * expired, out-of-scope, or ambiguous certificate never invalidates any
 * record; at worst the record falls back to plain attribution to its
 * signing key.
 *
 * Design note on dependencies: like `ResolvedIdentityClaim` in
 * verify-record.ts, the certificate shape is declared here structurally
 * rather than imported from a producer package's non-exported module —
 * callers pass either `@atrib/mcp`'s `DelegationCertificate` (structurally
 * identical) or a hand-parsed object from a sidecar / archive / evidence
 * envelope carrier (§1.11.8). The caller supplies the certificate set;
 * this module never fetches.
 */

import {
  verifyEmergencyKeyRegistration,
  type EmergencyKeyRegistrationEvidence,
  type EmergencyKeyTrust,
} from './emergency-key.js'
import * as ed from '@noble/ed25519'
import { sha512 } from '@noble/hashes/sha2.js'
import canonicalize from 'canonicalize'
import {
  base64urlDecodeCanonical,
  hexEncode,
  sha256,
  verifyRecord as verifyRecordSignature,
  type AtribRecord,
} from '@atrib/mcp'
import { canonicalKey, namesKey } from './canonical-key.js'
import type { IdentityResolution } from './resolve-identity.js'
import {
  MACHINE_STATEMENT_TYPE,
  statementErrors,
  statementHash,
  statementView,
} from './person-machine.js'

// @noble/ed25519 v3 needs sha512 wired (idempotent; @atrib/mcp wires the
// same instance at import time — kept here so this module stands alone).
ed.hashes.sha512 = sha512
ed.hashes.sha512Async = (m) => Promise.resolve(sha512(m))

const encoder = new TextEncoder()

/** §6.7.1 capability envelope schema, reused verbatim as the cert scope (§1.11.1). */
export interface DelegationScope {
  tool_names?: string[]
  event_types?: string[]
  max_amount?: { currency: string; value: number }
  counterparties?: string[]
  expires_at?: number
  cost_policy?: DelegationCostPolicy
}

/**
 * §6.7.1 `cost_policy` sub-field (D165): the compute-spend scope of a
 * delegated run. `model_tiers` is an allowlist of host-defined tier labels
 * (free-form strings, same idiom as `tool_names`); `max_tokens` caps the
 * certified run's total token spend. Both sub-fields are individually
 * optional; absence means no constraint. Like every §6.7 constraint the
 * outputs are signals, never invalidation (§6.7.3), and enforcement stays
 * host-side: the protocol records the grant, the orchestrator enforces it.
 */
export interface DelegationCostPolicy {
  model_tiers?: string[]
  max_tokens?: number
}

/** Caller-supplied usage facts for {@link checkCostPolicy}. */
export interface CostPolicyUsage {
  model_tier?: string
  tokens_spent?: number
}

/** Caller-owned facts for constraints absent from a compact signed record. */
export interface DelegationScopeFacts extends CostPolicyUsage {
  amount?: { currency: string; value: number }
  counterparty_keys?: string[]
  /** Host or verifier clock. Never infer this from the signer timestamp. */
  trusted_time_ms?: number
}

/**
 * A delegation certificate per §1.11.1. Optional fields are omitted, not
 * null, when absent — presence/absence changes the JCS canonical form and
 * therefore the principal signature and the cert hash.
 */
export interface DelegationCertificate {
  cert_type: string
  context_id?: string
  not_after: number
  not_before?: number
  principal_key: string
  run_pubkey: string
  scope?: DelegationScope
  signature: string
}

/** A record that may carry the OPTIONAL §1.11.3 genesis field. */
export type DelegatedRecord = AtribRecord & { delegation_cert_hash?: string }

/** A §1.9.1 key_revocation record possibly carrying the §1.11.5 field. */
export type KeyRevocationRecordLike = AtribRecord & {
  revoked_key: string
  revocation_reason: string
  successor_key?: string
  delegation_cert_hash?: string
  /** §1.9.2 rule 4 (§1.13.5): the machine statement covering `revoked_key`. */
  machine_statement_hash?: string
  /** §1.9.2 rule 2: the emergency key that signed, equal to `creator_key`. */
  emergency_signed_by?: string
}

/** §6.7.2-style scope check output. Signals only (§6.7.3). */
export interface DelegationScopeCheck {
  in_scope: boolean
  /** True only when every declared constraint had enough evidence to evaluate it. */
  fully_evaluated: boolean
  /**
   * Whether the certificate scope is a subset of the principal's
   * directory-published envelope. `null` when no directory envelope was
   * supplied to the walk (the current library posture; see §1.11.4 step 5).
   */
  attenuation_ok: boolean | null
  /** Failed constraint names, e.g. 'tool_names', 'event_types'. */
  mismatches: string[]
  /** Declared constraints whose required facts were not supplied. */
  unverifiable: string[]
}

/**
 * Per-certificate facts surfaced when the §1.11.4 ambiguity rule fires.
 * Same fact set as a depth-1 outcome, scoped to one candidate.
 */
export interface DelegationCandidate {
  principal_key: string
  cert_hash: string
  in_window: boolean
  time_basis: 'trusted_verifier_time' | 'record_timestamp_claim' | 'invalid_trusted_time'
  time_trusted: boolean
  context_bound: boolean | null
  cert_bound: boolean | null
  scope_check: DelegationScopeCheck | null
}

/**
 * The §1.11.4 verifier output block. At depth 0 every certificate-derived
 * field is null and `errors` is empty — unless a covering-but-invalid
 * certificate was rejected as evidence, in which case its `cert_hash`,
 * `cert_valid: false`, and the rejection error are reported while the
 * walk still resolves to depth 0. No field in this block affects record
 * validity.
 */
export interface DelegationOutcome {
  depth: 0 | 1
  principal_key: string | null
  cert_hash: string | null
  cert_valid: boolean | null
  in_window: boolean | null
  time_basis: 'trusted_verifier_time' | 'record_timestamp_claim' | 'invalid_trusted_time' | null
  time_trusted: boolean | null
  context_bound: boolean | null
  cert_bound: boolean | null
  scope_check: DelegationScopeCheck | null
  revoked: boolean | null
  /**
   * Rejection errors for a covering-but-invalid certificate:
   * 'cert_type_invalid', 'cert_fields_invalid', 'principal_key_malformed',
   * 'run_pubkey_malformed', 'self_certificate', 'principal_signature_invalid',
   * 'delegation_depth_exceeded'.
   */
  errors: string[]
  /**
   * §1.11.4 step 2: present (true) ONLY when the context genesis signed
   * by the record's own creator_key commits to a certificate through
   * `delegation_cert_hash` but no valid covering certificate resolved.
   * Signal, not invalidation (D113 posture).
   */
  delegation_unresolved?: boolean
  /**
   * §1.11.4 ambiguity rule: two valid certificates from DIFFERENT
   * principals cover the same run key in overlapping windows. The
   * verifier MUST surface both (in `candidates`) rather than choosing.
   */
  delegation_ambiguous?: boolean
  /** Present only alongside `delegation_ambiguous: true`. */
  candidates?: DelegationCandidate[]
  /** §1.11.4 step 4 result for the resolved principal key. */
  principal_identity_resolution?: IdentityResolution
  /** §1.11.4 structural anomaly: a run key has a directory claim. */
  run_key_in_directory?: boolean | null
  /** Verified log evidence used to derive `revoked`. */
  revocation_evidence?: {
    accepted: DelegationRevocationResolution['accepted']
    rejected: DelegationRevocationResolution['rejected']
  }
}

export interface EvaluateDelegationOptions {
  /**
   * Keys the caller has resolved as revoked at the record's log position
   * (per §1.9.3 / §1.11.5 — the caller applies the log_index cutoff, this
   * module has no log access). When supplied, `revoked` is true iff the
   * run key or the resolved principal key is in the set; when omitted,
   * `revoked` stays `false` at depth 1 (the walk carries no revocation
   * log) and `null` at depth 0.
   */
  revokedKeys?: ReadonlySet<string>
  /**
   * Keys whose only covering revocation §1.9.3 reports as
   * `revocation_unresolved` (a rule 4 record whose machine statement the
   * verifier cannot resolve, from a revoker with standing). When the run
   * key or the resolved principal is in this set and in neither
   * `revokedKeys`, `revoked` is `null` (§1.11.4 step 6).
   */
  unresolvedKeys?: ReadonlySet<string>
  /**
   * Host or verifier clock for the certificate window. When absent,
   * `in_window` is evaluated against the signed record timestamp and
   * `time_trusted` is false.
   */
  trustedTimeMs?: number
  /** Facts used to evaluate scope fields absent from the compact record. */
  scopeFacts?: DelegationScopeFacts
}

/** §1.9.2 revoker-authorization outcome (including §1.11.5 rule 3). */
export interface RevokerAuthorization {
  authorized: boolean
  /**
   * 'retired_key' (rule 1), 'emergency_key' (rule 2),
   * 'principal_via_delegation_certificate' (rule 3) or
   * 'person_via_machine_statement' (rule 4).
   */
  rule?: string
  /**
   * Rejection reason: 'certificate_not_resolved', 'certificate_invalid',
   * 'certificate_does_not_cover_revoked_key',
   * 'signer_is_not_certificate_principal', 'no_authorization_path',
   * 'record_malformed' (the fields of two of rules 2, 3 and 4),
   * 'reason_not_permitted' (rule 4 with 'rotation' or a successor),
   * 'machine_statement_not_resolved', 'machine_statement_invalid',
   * 'machine_statement_does_not_cover_revoked_key',
   * 'signer_is_not_machine_statement_person',
   * 'emergency_registration_not_resolved' (rule 2 without evidence or
   * trust roots), or a rule 2 reason from
   * {@link verifyEmergencyKeyRegistration} prefixed `emergency_`.
   */
  reason?: string
  /**
   * Rule 4 only: the referenced statement did not resolve, but the
   * verifier holds another valid machine statement from `creator_key` for
   * `revoked_key`, so §1.9.3 reports the record as `revocation_unresolved`
   * rather than rejecting it.
   */
  unresolved?: boolean
}

export interface DelegationRevocationEvidence {
  record: KeyRevocationRecordLike
  log_index: number
  /** §1.9.2 rule 2: the anchored directory state that registered the emergency key. */
  emergency_registration?: EmergencyKeyRegistrationEvidence
}

/** What §1.9.2 rule 2 needs beyond the revocation record. */
export interface EmergencyRevokerContext {
  /** Log index of the revocation record. */
  revocationLogIndex: number
  evidence: EmergencyKeyRegistrationEvidence | undefined
  trust: EmergencyKeyTrust | undefined
}

export interface DelegationRevocationRejection {
  log_index: number
  revoked_key: string
  reason:
    | 'invalid_log_index'
    | 'invalid_target_log_index'
    | 'not_effective_yet'
    | 'invalid_record_signature'
    | 'invalid_record_shape'
    | 'unauthorized_revoker'
}

/** A §1.9.3 `revocation_unresolved` record (rule 4, revoker with standing). */
export interface DelegationRevocationUnresolved {
  log_index: number
  revoked_key: string
  revocation_reason: string
}

export interface DelegationRevocationResolution {
  revokedKeys: ReadonlySet<string>
  accepted: ReadonlyArray<{
    log_index: number
    revoked_key: string
    revocation_reason: string
    rule: string
  }>
  rejected: ReadonlyArray<DelegationRevocationRejection>
  /** Rule 4 records §1.9.3 reports as `revocation_unresolved`. */
  unresolved: ReadonlyArray<DelegationRevocationUnresolved>
  /** Keys with an unresolved revocation and no accepted one. */
  unresolvedKeys: ReadonlySet<string>
}

/**
 * The certificate signing input (§1.11.2): UTF-8 bytes of
 * JCS(cert with signature omitted).
 */
export function delegationCertSigningInput(cert: DelegationCertificate): Uint8Array {
  const { signature: _, ...unsigned } = cert
  const json = canonicalize(unsigned)
  if (json === undefined) {
    throw new Error('atrib: delegation certificate canonicalization produced undefined')
  }
  return encoder.encode(json)
}

/** cert_hash = "sha256:" + hex(SHA-256(UTF-8(JCS(full signed cert)))) (§1.11.2). */
export function delegationCertHash(cert: DelegationCertificate): string {
  const json = canonicalize(cert)
  if (json === undefined) {
    throw new Error('atrib: delegation certificate canonicalization produced undefined')
  }
  return `sha256:${hexEncode(sha256(encoder.encode(json)))}`
}

/** Ed25519 verification of the certificate under its declared principal_key. Never throws. */
export async function delegationCertSignatureVerifies(
  cert: DelegationCertificate,
): Promise<boolean> {
  try {
    const pub = base64urlDecodeCanonical(cert.principal_key)
    if (pub.length !== 32) return false
    // Another spelling of the signature would give the certificate another
    // hash, and a revocation names the certificate by its hash.
    const sig = base64urlDecodeCanonical(cert.signature)
    if (sig.length !== 64) return false
    return await ed.verifyAsync(sig, delegationCertSigningInput(cert), pub, { zip215: false })
  } catch {
    return false
  }
}

/** A 32-byte key in its canonical spelling, so key strings can be compared. */
function isWellFormedKey(value: unknown): boolean {
  if (typeof value !== 'string' || value.length === 0) return false
  try {
    return base64urlDecodeCanonical(value).length === 32
  } catch {
    return false
  }
}

const CERT_TYPE_V1 = 'atrib/delegation-cert/v1'
const CERT_REQUIRED_FIELDS = ['cert_type', 'not_after', 'principal_key', 'run_pubkey', 'signature']
const CERT_FIELDS = new Set([...CERT_REQUIRED_FIELDS, 'context_id', 'not_before', 'scope'])

/**
 * §1.11.2 (D197): a certificate carries the `cert_type` §1.11.1 requires
 * and exactly the §1.11.1 members. A record and a certificate are signed
 * over the same kind of bytes, so without this check a record-shaped
 * object carrying `principal_key`, `run_pubkey`, `not_after` and `scope`
 * would read as a certificate. Returns the one shape error, or null.
 */
export function delegationCertShapeError(cert: unknown): string | null {
  if (typeof cert !== 'object' || cert === null || Array.isArray(cert)) return 'cert_fields_invalid'
  const fields = cert as Record<string, unknown>
  if (fields['cert_type'] !== CERT_TYPE_V1) return 'cert_type_invalid'
  for (const key of Object.keys(fields)) if (!CERT_FIELDS.has(key)) return 'cert_fields_invalid'
  for (const key of CERT_REQUIRED_FIELDS) if (!(key in fields)) return 'cert_fields_invalid'
  return null
}

/**
 * Certificate validity AS DELEGATION EVIDENCE per §1.11.2: `cert_type`
 * is v1 and the members are exactly §1.11.1's ('cert_type_invalid' or
 * 'cert_fields_invalid', returned alone, D197), both keys well-formed
 * per §1.4.1, `run_pubkey !== principal_key` (a self-certificate is
 * rejected with 'self_certificate' even when its signature verifies),
 * and the principal signature verifies. Returns the
 * error list (empty = valid). Never throws.
 *
 * The §1.11.2 depth rule ('delegation_depth_exceeded') needs the full
 * certificate set and is applied by `evaluateDelegation`, not here.
 */
export async function delegationCertErrors(cert: DelegationCertificate): Promise<string[]> {
  const errors: string[] = []
  const shapeError = delegationCertShapeError(cert)
  if (shapeError !== null) return [shapeError]
  if (!isWellFormedKey(cert.principal_key)) errors.push('principal_key_malformed')
  if (!isWellFormedKey(cert.run_pubkey)) errors.push('run_pubkey_malformed')
  if (errors.length > 0) return errors
  if (cert.run_pubkey === cert.principal_key) {
    return ['self_certificate']
  }
  if (!(await delegationCertSignatureVerifies(cert))) {
    errors.push('principal_signature_invalid')
  }
  return errors
}

/**
 * §6.7.1 envelope check against the certificate scope (§1.11.4 step 5).
 * Signals only, never invalidation (§6.7.3).
 *
 * Every declared constraint is either evaluated or listed in
 * `unverifiable`. An absent fact never masquerades as a positive check.
 * `attenuation_ok` stays null until a caller supplies the principal's
 * directory envelope.
 */
export function checkDelegationScope(
  record: DelegatedRecord,
  scope: DelegationScope,
  facts: DelegationScopeFacts = {},
): DelegationScopeCheck {
  const mismatches: string[] = []
  const unverifiable: string[] = []
  if (scope.tool_names) {
    if (record.tool_name === undefined) unverifiable.push('tool_names')
    else if (!scope.tool_names.includes(record.tool_name)) mismatches.push('tool_names')
  }
  if (scope.event_types && !scope.event_types.includes(record.event_type)) {
    mismatches.push('event_types')
  }
  if (scope.max_amount) {
    if (facts.amount === undefined) {
      unverifiable.push('max_amount')
    } else if (
      facts.amount.currency !== scope.max_amount.currency ||
      facts.amount.value > scope.max_amount.value
    ) {
      mismatches.push('max_amount')
    }
  }
  if (scope.counterparties) {
    if (facts.counterparty_keys === undefined) {
      unverifiable.push('counterparties')
    } else if (
      facts.counterparty_keys.some((counterparty) => !scope.counterparties!.includes(counterparty))
    ) {
      mismatches.push('counterparties')
    }
  }
  if (scope.expires_at !== undefined) {
    if (facts.trusted_time_ms === undefined) {
      unverifiable.push('expires_at')
    } else if (facts.trusted_time_ms > scope.expires_at) {
      mismatches.push('expires_at')
    }
  }
  if (scope.cost_policy?.model_tiers) {
    if (facts.model_tier === undefined) {
      unverifiable.push('cost_policy.model_tiers')
    } else if (!scope.cost_policy.model_tiers.includes(facts.model_tier)) {
      mismatches.push('cost_policy.model_tiers')
    }
  }
  if (scope.cost_policy?.max_tokens !== undefined) {
    if (facts.tokens_spent === undefined) {
      unverifiable.push('cost_policy.max_tokens')
    } else if (facts.tokens_spent > scope.cost_policy.max_tokens) {
      mismatches.push('cost_policy.max_tokens')
    }
  }
  return {
    in_scope: mismatches.length === 0,
    fully_evaluated: unverifiable.length === 0,
    attenuation_ok: null,
    mismatches,
    unverifiable,
  }
}

/**
 * §6.7.2 cost-policy check (D165). Evaluable only when the caller holds
 * usage facts: signed records do not carry model tier or token spend
 * (accounting lives in local sidecar and join-record content per the
 * orchestration conventions), so this never runs inside the record-only
 * §1.11.4 walk. A host verifying a join, or a receiver deciding whether a
 * leg stayed inside its certified grant, supplies the claimed usage and
 * reads the mismatch list. Signals only, never invalidation (§6.7.3):
 * an over-budget leg's records remain valid; the mismatch is a fact for
 * the accepting party to weigh.
 *
 * Absent constraints and absent usage facts both produce no mismatch:
 * a policy without `max_tokens` caps nothing, and usage without
 * `tokens_spent` claims nothing checkable.
 */
export function checkCostPolicy(
  policy: DelegationCostPolicy,
  usage: CostPolicyUsage,
): { in_scope: boolean; mismatches: string[] } {
  const mismatches: string[] = []
  if (
    policy.model_tiers &&
    usage.model_tier !== undefined &&
    !policy.model_tiers.includes(usage.model_tier)
  ) {
    mismatches.push('cost_policy.model_tiers')
  }
  if (
    policy.max_tokens !== undefined &&
    usage.tokens_spent !== undefined &&
    usage.tokens_spent > policy.max_tokens
  ) {
    mismatches.push('cost_policy.max_tokens')
  }
  return { in_scope: mismatches.length === 0, mismatches }
}

function certWindow(cert: DelegationCertificate): { from: number; to: number } {
  return { from: cert.not_before ?? 0, to: cert.not_after }
}

function windowsOverlap(a: DelegationCertificate, b: DelegationCertificate): boolean {
  const wa = certWindow(a)
  const wb = certWindow(b)
  return wa.from <= wb.to && wb.from <= wa.to
}

function candidateFacts(
  record: DelegatedRecord,
  cert: DelegationCertificate,
  hash: string,
  genesisCommits: boolean,
  genesis: DelegatedRecord | null,
  options: EvaluateDelegationOptions,
): DelegationCandidate {
  const { from, to } = certWindow(cert)
  const trustedTimeValid =
    options.trustedTimeMs !== undefined &&
    Number.isSafeInteger(options.trustedTimeMs) &&
    options.trustedTimeMs >= 0
  const evaluationTime = trustedTimeValid ? options.trustedTimeMs! : record.timestamp
  const timeBasis =
    options.trustedTimeMs === undefined
      ? 'record_timestamp_claim'
      : trustedTimeValid
        ? 'trusted_verifier_time'
        : 'invalid_trusted_time'
  const scopeFacts: DelegationScopeFacts = {
    ...options.scopeFacts,
    ...(trustedTimeValid ? { trusted_time_ms: options.trustedTimeMs } : {}),
  }
  return {
    principal_key: cert.principal_key,
    cert_hash: hash,
    in_window: from <= evaluationTime && evaluationTime <= to,
    time_basis: timeBasis,
    time_trusted: trustedTimeValid,
    context_bound: cert.context_id === undefined ? null : cert.context_id === record.context_id,
    // Binding scope per §1.11.3: cert_bound is evaluable only when the
    // context genesis was signed by the record's OWN creator_key AND
    // carries the field — the verifier-pass fix to the signed-by
    // qualifier. Another producer's genesis commitment says nothing about
    // this record's signer (D067 / §1.11.6: cert_bound stays null).
    cert_bound: genesisCommits && genesis !== null ? genesis.delegation_cert_hash === hash : null,
    scope_check: cert.scope ? checkDelegationScope(record, cert.scope, scopeFacts) : null,
  }
}

/**
 * The §1.11.4 verifier walk, offline and deterministic: record → run key
 * → certificate → principal. `genesis` is the context genesis record when
 * available (it may be the record itself). Every output is a fact/signal;
 * nothing here alters record validity, and the record's own signature is
 * checked by the UNCHANGED §1.4.3 procedure elsewhere (step 1 belongs to
 * `verifyRecord`, not this walk).
 *
 * Never throws: malformed certificates degrade to rejection errors, and
 * two implementations given the same record and certificate set MUST
 * produce identical outcomes (§1.11.11).
 */
export async function evaluateDelegation(
  record: DelegatedRecord,
  genesis: DelegatedRecord | null,
  certs: DelegationCertificate[],
  options: EvaluateDelegationOptions = {},
): Promise<DelegationOutcome> {
  const depth0: DelegationOutcome = {
    depth: 0,
    principal_key: null,
    cert_hash: null,
    cert_valid: null,
    in_window: null,
    time_basis: null,
    time_trusted: null,
    context_bound: null,
    cert_bound: null,
    scope_check: null,
    revoked: null,
    errors: [],
  }

  try {
    // §1.11.4 step 2: delegation_unresolved only applies when the context
    // genesis was signed by R.creator_key (the field commits the genesis
    // signer's OWN run key; another producer's genesis commitment says
    // nothing about this record's signer).
    const genesisCommits =
      genesis !== null &&
      genesis.creator_key === record.creator_key &&
      typeof genesis.delegation_cert_hash === 'string'

    // Step 2: select certificates covering the record's signing key.
    const candidates = certs.filter((c) => c.run_pubkey === record.creator_key)
    if (candidates.length === 0) {
      if (genesisCommits) return { ...depth0, delegation_unresolved: true }
      return depth0
    }

    // Evaluate each covering certificate's validity as evidence,
    // including the §1.11.2 depth rule: principal_key MUST NOT itself be
    // a run key under another VALID certificate known to the verifier.
    const evaluated: { cert: DelegationCertificate; hash: string; errors: string[] }[] = []
    for (const cert of candidates) {
      let errors = await delegationCertErrors(cert)
      if (errors.length === 0) {
        for (const other of certs) {
          if (other === cert) continue
          if (other.run_pubkey !== cert.principal_key) continue
          if ((await delegationCertErrors(other)).length === 0) {
            errors = ['delegation_depth_exceeded']
            break
          }
        }
      }
      evaluated.push({ cert, hash: safeCertHash(cert), errors })
    }

    const valid = evaluated.filter((e) => e.errors.length === 0)
    if (valid.length === 0) {
      // Rejected as delegation evidence: fall back to plain attribution.
      // The walk reports the (first) covering certificate's hash, its
      // cert_valid: false, and the rejection errors (§1.11.4 step 2).
      const first = evaluated[0]
      if (first === undefined) return depth0
      return { ...depth0, cert_hash: first.hash, cert_valid: false, errors: first.errors }
    }

    // Ambiguity rule (§1.11.4): two valid certificates from DIFFERENT
    // principals covering the same run key in overlapping windows —
    // surface both rather than choosing. Choosing would be
    // interpretation; surfacing is fact.
    for (let i = 0; i < valid.length; i++) {
      for (let j = i + 1; j < valid.length; j++) {
        const a = valid[i]!
        const b = valid[j]!
        if (a.cert.principal_key !== b.cert.principal_key && windowsOverlap(a.cert, b.cert)) {
          return {
            ...depth0,
            delegation_ambiguous: true,
            candidates: valid.map((e) =>
              candidateFacts(record, e.cert, e.hash, genesisCommits, genesis, options),
            ),
          }
        }
      }
    }

    const trustedTimeValid =
      options.trustedTimeMs !== undefined &&
      Number.isSafeInteger(options.trustedTimeMs) &&
      options.trustedTimeMs >= 0
    const selectionTime = trustedTimeValid ? options.trustedTimeMs! : record.timestamp
    // Prefer the certificate whose window covers trusted verifier time when
    // supplied. The signed record timestamp is a visibly untrusted fallback.
    const selected =
      valid.find((e) => {
        const { from, to } = certWindow(e.cert)
        return from <= selectionTime && selectionTime <= to
      }) ?? valid[0]!

    const facts = candidateFacts(
      record,
      selected.cert,
      selected.hash,
      genesisCommits,
      genesis,
      options,
    )
    // A valid certificate names both keys in canonical spelling, and its
    // run_pubkey equals the record's creator_key. The caller's sets may not be.
    const namesEitherKey = (keys: ReadonlySet<string> | undefined): boolean =>
      namesKey(keys, record.creator_key) || namesKey(keys, selected.cert.principal_key)
    const revoked: boolean | null = namesEitherKey(options.revokedKeys)
      ? true
      : namesEitherKey(options.unresolvedKeys)
        ? null
        : false

    return {
      depth: 1,
      principal_key: facts.principal_key,
      cert_hash: facts.cert_hash,
      cert_valid: true,
      in_window: facts.in_window,
      time_basis: facts.time_basis,
      time_trusted: facts.time_trusted,
      context_bound: facts.context_bound,
      cert_bound: facts.cert_bound,
      scope_check: facts.scope_check,
      revoked,
      errors: [],
    }
  } catch {
    // §5.8-aligned posture for a signal surface: never throw out of the
    // walk; an unevaluable input degrades to the depth-0 identity case.
    return depth0
  }
}

function safeCertHash(cert: DelegationCertificate): string {
  try {
    return delegationCertHash(cert)
  } catch {
    return ''
  }
}

/**
 * §1.9.2 revoker authorization including the §1.11.5 rule 3: a
 * key_revocation MAY be signed by the principal key of a valid delegation
 * certificate covering `revoked_key`, referenced through the record's
 * `delegation_cert_hash` field. Verifiers MUST resolve that certificate —
 * valid per §1.11.2, `run_pubkey === revoked_key`, `principal_key ===
 * creator_key` — before accepting the principal as an authorized revoker.
 *
 * Rule 1 (signed by the key being retired) is handled here. Rule 2
 * (pre-registered emergency key) needs the anchored directory state that
 * registered the key and the trust roots to check it, passed as
 * `emergency`; without them a rule 2 record is not authorized. The
 * revocation record's OWN Ed25519 signature is the caller's job
 * (`verifyRecord` per §1.4.3); this function decides only whether the
 * signer is an authorized revoker.
 */
export async function evaluateRevokerAuthorization(
  revocation: KeyRevocationRecordLike,
  certs: readonly DelegationCertificate[],
  statements: readonly unknown[] = [],
  emergency?: EmergencyRevokerContext,
): Promise<RevokerAuthorization> {
  // §1.9.2: a record carrying the fields of two of rules 2, 3 and 4 is
  // malformed, as is any of them present with a value that is not a string.
  const certField = (revocation as { delegation_cert_hash?: unknown }).delegation_cert_hash
  const machineField = (revocation as { machine_statement_hash?: unknown }).machine_statement_hash
  const emergencyField = (revocation as { emergency_signed_by?: unknown }).emergency_signed_by
  if (
    (certField !== undefined && machineField !== undefined) ||
    (emergencyField !== undefined && (certField !== undefined || machineField !== undefined)) ||
    (certField !== undefined && typeof certField !== 'string') ||
    (machineField !== undefined && typeof machineField !== 'string')
  ) {
    return { authorized: false, reason: 'record_malformed' }
  }
  // `verifyRecord` refuses a record whose creator_key is respelled, but
  // revoked_key is only a claim: a respelled one still revokes the key.
  const revokedKey =
    typeof revocation.revoked_key === 'string' ? canonicalKey(revocation.revoked_key) : ''
  // Rule 1: signed by the key being retired.
  if (revocation.creator_key === revokedKey) {
    return { authorized: true, rule: 'retired_key' }
  }
  // Rule 2: a pre-registered emergency key, for a compromise only.
  if (emergencyField !== undefined) {
    if (typeof emergencyField !== 'string') {
      return { authorized: false, reason: 'record_malformed' }
    }
    if (!emergency?.evidence || !emergency.trust) {
      return { authorized: false, reason: 'emergency_registration_not_resolved' }
    }
    const result = await verifyEmergencyKeyRegistration(
      { ...revocation, revoked_key: revokedKey },
      emergency.revocationLogIndex,
      emergency.evidence,
      emergency.trust,
    )
    return result.registered
      ? { authorized: true, rule: 'emergency_key' }
      : { authorized: false, reason: `emergency_${result.reason}` }
  }
  // Rule 4: person key of a machine statement covering revoked_key.
  if (typeof revocation.machine_statement_hash === 'string') {
    return evaluateMachineStatementRevoker({ ...revocation, revoked_key: revokedKey }, statements)
  }
  // Rule 3: principal via delegation certificate.
  if (typeof revocation.delegation_cert_hash === 'string') {
    const cert = certs.find((c) => safeCertHash(c) === revocation.delegation_cert_hash)
    if (cert === undefined) {
      return { authorized: false, reason: 'certificate_not_resolved' }
    }
    if ((await delegationCertErrors(cert)).length > 0) {
      return { authorized: false, reason: 'certificate_invalid' }
    }
    if (cert.run_pubkey !== revokedKey) {
      return { authorized: false, reason: 'certificate_does_not_cover_revoked_key' }
    }
    if (cert.principal_key !== revocation.creator_key) {
      return { authorized: false, reason: 'signer_is_not_certificate_principal' }
    }
    return { authorized: true, rule: 'principal_via_delegation_certificate' }
  }
  return { authorized: false, reason: 'no_authorization_path' }
}

async function evaluateMachineStatementRevoker(
  revocation: KeyRevocationRecordLike,
  statements: readonly unknown[],
): Promise<RevokerAuthorization> {
  if (
    (revocation.revocation_reason !== 'retirement' &&
      revocation.revocation_reason !== 'compromise') ||
    revocation.successor_key !== undefined
  ) {
    return { authorized: false, reason: 'reason_not_permitted' }
  }
  const objects = statements.filter(
    (s): s is Record<string, unknown> => typeof s === 'object' && s !== null && !Array.isArray(s),
  )
  // Statement keys are compared by their JWK `x`, the §1.4.1 form of the
  // record's revoked_key and creator_key (§1.13.1).
  const isCoveringMachineStatement = (s: Record<string, unknown>) => {
    const v = statementView(s)
    return (
      v['statement_type'] === MACHINE_STATEMENT_TYPE &&
      v['machine_key'] === revocation.revoked_key &&
      v['person_key'] === revocation.creator_key
    )
  }
  // Objects with one statement hash are one statement, valid iff one copy
  // is valid (§1.13.1), so prefer a valid copy.
  const copies = objects.filter((s) => safeStatementHash(s) === revocation.machine_statement_hash)
  let target: Record<string, unknown> | undefined
  for (const s of copies) {
    if ((await statementErrors(s)).length === 0) {
      target = s
      break
    }
  }
  if (target === undefined && copies.length > 0) {
    return { authorized: false, reason: 'machine_statement_invalid' }
  }
  if (target === undefined) {
    // §1.9.3: unresolved only when the revoker has standing, shown by
    // another valid machine statement from creator_key for revoked_key.
    for (const s of objects) {
      if (isCoveringMachineStatement(s) && (await statementErrors(s)).length === 0) {
        return { authorized: false, reason: 'machine_statement_not_resolved', unresolved: true }
      }
    }
    return { authorized: false, reason: 'machine_statement_not_resolved' }
  }
  const view = statementView(target)
  if (view['statement_type'] !== MACHINE_STATEMENT_TYPE) {
    return { authorized: false, reason: 'machine_statement_invalid' }
  }
  if (view['machine_key'] !== revocation.revoked_key) {
    return { authorized: false, reason: 'machine_statement_does_not_cover_revoked_key' }
  }
  if (view['person_key'] !== revocation.creator_key) {
    return { authorized: false, reason: 'signer_is_not_machine_statement_person' }
  }
  return { authorized: true, rule: 'person_via_machine_statement' }
}

function safeStatementHash(statement: object): string {
  try {
    return statementHash(statement)
  } catch {
    return ''
  }
}

/**
 * Verify and resolve log-carried run/principal revocations into the key set
 * consumed by the delegation walk and protected executors.
 *
 * The caller supplies log indexes because compact records do not contain
 * them. `atLogIndex` preserves historical verification: a later revocation
 * cannot affect an earlier record. Omit it for a current trust view.
 */
export async function resolveDelegationRevocations(
  evidence: readonly DelegationRevocationEvidence[],
  certificates: readonly DelegationCertificate[],
  options: {
    atLogIndex?: number
    statements?: readonly unknown[]
    /** Trust roots for §1.9.2 rule 2 evidence carried on `evidence` items. */
    emergencyKeyTrust?: EmergencyKeyTrust
  } = {},
): Promise<DelegationRevocationResolution> {
  const acceptedByKey = new Map<
    string,
    {
      log_index: number
      revoked_key: string
      revocation_reason: string
      rule: string
    }
  >()
  const rejected: DelegationRevocationRejection[] = []
  const unresolved: DelegationRevocationUnresolved[] = []
  const targetLogIndexValid =
    options.atLogIndex === undefined ||
    (Number.isSafeInteger(options.atLogIndex) && options.atLogIndex >= 0)

  for (const item of evidence) {
    const revokedKey =
      typeof item.record?.revoked_key === 'string' ? canonicalKey(item.record.revoked_key) : ''
    if (!targetLogIndexValid) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'invalid_target_log_index',
      })
      continue
    }
    if (!Number.isSafeInteger(item.log_index) || item.log_index < 0) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'invalid_log_index',
      })
      continue
    }
    if (options.atLogIndex !== undefined && item.log_index > options.atLogIndex) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'not_effective_yet',
      })
      continue
    }
    if (!(await verifyRecordSignature(item.record))) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'invalid_record_signature',
      })
      continue
    }
    if (
      item.record.event_type !== 'key_revocation' &&
      item.record.event_type !== 'https://atrib.dev/v1/types/key_revocation'
    ) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'invalid_record_shape',
      })
      continue
    }
    if (
      !/^[A-Za-z0-9_-]{43}$/.test(revokedKey) ||
      !['rotation', 'retirement', 'compromise'].includes(item.record.revocation_reason) ||
      (item.record.revocation_reason === 'rotation' &&
        !/^[A-Za-z0-9_-]{43}$/.test(
          typeof item.record.successor_key === 'string' ? item.record.successor_key : '',
        )) ||
      (item.record.delegation_cert_hash !== undefined &&
        item.record.machine_statement_hash !== undefined) ||
      (item.record.delegation_cert_hash !== undefined &&
        typeof item.record.delegation_cert_hash !== 'string') ||
      (item.record.machine_statement_hash !== undefined &&
        typeof item.record.machine_statement_hash !== 'string')
    ) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'invalid_record_shape',
      })
      continue
    }
    const authorization = await evaluateRevokerAuthorization(
      item.record,
      certificates,
      options.statements ?? [],
      {
        revocationLogIndex: item.log_index,
        evidence: item.emergency_registration,
        trust: options.emergencyKeyTrust,
      },
    )
    if (authorization.unresolved === true) {
      unresolved.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        revocation_reason: item.record.revocation_reason,
      })
      continue
    }
    if (!authorization.authorized) {
      rejected.push({
        log_index: item.log_index,
        revoked_key: revokedKey,
        reason: 'unauthorized_revoker',
      })
      continue
    }
    const existing = acceptedByKey.get(revokedKey)
    if (existing === undefined || item.log_index < existing.log_index) {
      acceptedByKey.set(revokedKey, {
        log_index: item.log_index,
        revoked_key: revokedKey,
        revocation_reason: item.record.revocation_reason,
        rule: authorization.rule ?? 'unknown',
      })
    }
  }

  const accepted = [...acceptedByKey.values()].sort(
    (a, b) => a.log_index - b.log_index || a.revoked_key.localeCompare(b.revoked_key),
  )
  const revokedKeys = new Set(accepted.map((entry) => entry.revoked_key))
  unresolved.sort((a, b) => a.log_index - b.log_index || a.revoked_key.localeCompare(b.revoked_key))
  return {
    revokedKeys,
    accepted,
    rejected,
    unresolved,
    unresolvedKeys: new Set(
      unresolved.map((entry) => entry.revoked_key).filter((key) => !revokedKeys.has(key)),
    ),
  }
}
