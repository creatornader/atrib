// SPDX-License-Identifier: Apache-2.0

/**
 * Person and machine statements per spec §1.13 (D193, D194, D195).
 *
 * A person key certifies machine keys through machine statements that the
 * machine key co-signs; each machine key is then a depth-0 §1.11 principal
 * for its run keys. The person's chain starts at a genesis person
 * statement (the anchor) and links each later person statement and person
 * rotation to the one before it by hash, with a co-signature from the
 * recovery key in force.
 *
 * Every statement is a JWS (RFC 7515) in the General JSON Serialization:
 * the payload is the JCS form of the statement's claims, keys inside the
 * claims are Ed25519 JWKs (RFC 7517, RFC 8037), each signature entry
 * names its signer by RFC 7638 thumbprint, and `alg` is the RFC 9864
 * `Ed25519` identifier. Signature entries come in a fixed role order per
 * statement type.
 *
 * Approval keys (D195) are P-256 keys that never leave their device: a
 * Secure Enclave key signs an `ES256` JWS entry, and a WebAuthn passkey
 * signs an assertion, carried in the envelope's `assertions` member, whose
 * challenge is the tagged statement challenge (`statementChallenge`). ES256
 * and assertion signatures are checked with WebCrypto, and the checks throw
 * when WebCrypto is unavailable rather than report a signature failure.
 *
 * This module holds the statement primitives (decoding, signing, hash,
 * standalone validity, the scope "within" check), the commit-then-reveal
 * join code (§1.13.6), the person walk (§1.13.7) and the approval walk
 * (§1.13.10). Every output of the
 * walk is a signal; nothing here alters record validity. The caller
 * supplies every input; this module never fetches.
 */

import * as ed from '@noble/ed25519'
import { sha512 } from '@noble/hashes/sha2.js'
import canonicalize from 'canonicalize'
import { base64urlDecode, base64urlEncode, hexEncode, sha256 } from '@atrib/mcp'
import {
  evaluateDelegation,
  type DelegatedRecord,
  type DelegationCertificate,
  type DelegationScope,
  type DelegationScopeFacts,
  delegationCertHash,
} from './delegation.js'
import { canonicalKey } from './canonical-key.js'

ed.hashes.sha512 = sha512
ed.hashes.sha512Async = (m) => Promise.resolve(sha512(m))

const encoder = new TextEncoder()
// ignoreBOM keeps a leading byte order mark in the decoded text, so bytes
// that start with one never equal a JCS form and never parse as JSON.
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const PERSON_STATEMENT_TYPE = 'atrib/person-statement/v1'
export const PERSON_ROTATION_TYPE = 'atrib/person-rotation/v1'
export const MACHINE_STATEMENT_TYPE = 'atrib/machine-statement/v1'
export const MACHINE_REVOCATION_TYPE = 'atrib/machine-revocation/v1'
export const APPROVAL_KEY_STATEMENT_TYPE = 'atrib/approval-key-statement/v1'
export const APPROVAL_KEY_REVOCATION_TYPE = 'atrib/approval-key-revocation/v1'
export const PERSON_FREEZE_TYPE = 'atrib/person-freeze/v1'
export const PERSON_UNFREEZE_TYPE = 'atrib/person-unfreeze/v1'

/** The JWS `typ` header value each statement type carries (§1.13.1). */
export const STATEMENT_TYP: Readonly<Record<string, string>> = {
  [PERSON_STATEMENT_TYPE]: 'atrib-person-statement+json',
  [PERSON_ROTATION_TYPE]: 'atrib-person-rotation+json',
  [MACHINE_STATEMENT_TYPE]: 'atrib-machine-statement+json',
  [MACHINE_REVOCATION_TYPE]: 'atrib-machine-revocation+json',
  [APPROVAL_KEY_STATEMENT_TYPE]: 'atrib-approval-key-statement+json',
  [APPROVAL_KEY_REVOCATION_TYPE]: 'atrib-approval-key-revocation+json',
  [PERSON_FREEZE_TYPE]: 'atrib-person-freeze+json',
  [PERSON_UNFREEZE_TYPE]: 'atrib-person-unfreeze+json',
}

/** The RFC 9864 fully specified JOSE algorithm identifier. */
export const STATEMENT_ALG = 'Ed25519'

/** The RFC 7518 algorithm identifier for an approval key's JWS entry. */
export const APPROVAL_ALG = 'ES256'

/** An Ed25519 public key as a JWK (RFC 7517, RFC 8037), with no other members. */
export interface Ed25519Jwk {
  crv: 'Ed25519'
  kty: 'OKP'
  x: string
}

/** A P-256 approval key as a JWK (RFC 7518 §6.2), with no other members. */
export interface P256Jwk {
  crv: 'P-256'
  kty: 'EC'
  x: string
  y: string
}

/**
 * A WebAuthn assertion (WebAuthn Level 3) by a passkey approval key, whose
 * challenge is the statement challenge (`statementChallenge`). The three byte fields are the
 * base64url of the bytes the authenticator returned.
 */
export interface StatementAssertion {
  authenticator_data: string
  client_data_json: string
  kid: string
  signature: string
}

/** One entry of a JWS General JSON Serialization `signatures` array. */
export interface StatementSignature {
  protected: string
  signature: string
}

/** A statement: a JWS in the General JSON Serialization (RFC 7515 §7.2.1). */
export interface Statement {
  assertions?: StatementAssertion[]
  payload: string
  signatures: StatementSignature[]
}

export interface PersonStatementClaims {
  counter: number
  person_key: Ed25519Jwk
  prev?: string
  recovery_key: Ed25519Jwk
  statement_type: typeof PERSON_STATEMENT_TYPE
}

export interface PersonRotationClaims {
  counter: number
  person_key: Ed25519Jwk
  prev: string
  statement_type: typeof PERSON_ROTATION_TYPE
  successor_key: Ed25519Jwk
  successor_recovery_key: Ed25519Jwk
}

export interface MachineStatementClaims {
  counter: number
  /** NumericDate (RFC 7519): seconds since the epoch. */
  exp: number
  machine_key: Ed25519Jwk
  machine_name: string
  /** NumericDate (RFC 7519): seconds since the epoch. */
  nbf?: number
  person_key: Ed25519Jwk
  scope?: DelegationScope
  statement_type: typeof MACHINE_STATEMENT_TYPE
}

export interface MachineRevocationClaims {
  counter: number
  machine_key: Ed25519Jwk
  machine_statement_hash: string
  person_key: Ed25519Jwk
  revocation_reason: 'retirement' | 'compromise'
  signer_key?: P256Jwk
  /** With `signer_key`: the approval-key statement that authorizes it (§1.13.9). */
  signer_statement_hash?: string
  statement_type: typeof MACHINE_REVOCATION_TYPE
}

export interface ApprovalKeyStatementClaims {
  approval_key: P256Jwk
  approval_kind: 'secure-enclave' | 'passkey'
  approval_name?: string
  counter: number
  may_approve?: string[]
  origins?: string[]
  person_key: Ed25519Jwk
  /** The recovery key that co-signs, as the second role (§1.13.8). */
  recovery_key: Ed25519Jwk
  rp_id?: string
  statement_type: typeof APPROVAL_KEY_STATEMENT_TYPE
}

export interface ApprovalKeyRevocationClaims {
  approval_key: P256Jwk
  approval_key_statement_hash: string
  counter: number
  person_key: Ed25519Jwk
  revocation_reason: 'retirement' | 'compromise'
  signer_key?: P256Jwk
  signer_statement_hash?: string
  statement_type: typeof APPROVAL_KEY_REVOCATION_TYPE
}

export interface PersonFreezeClaims {
  counter: number
  person_key: Ed25519Jwk
  signer_key?: P256Jwk
  signer_statement_hash?: string
  statement_type: typeof PERSON_FREEZE_TYPE
}

export interface PersonUnfreezeClaims {
  counter: number
  freeze_hash: string
  person_key: Ed25519Jwk
  /** The recovery key that co-signs, as the second role (§1.13.9). */
  recovery_key: Ed25519Jwk
  statement_type: typeof PERSON_UNFREEZE_TYPE
}

export type StatementClaims =
  | PersonStatementClaims
  | PersonRotationClaims
  | MachineStatementClaims
  | MachineRevocationClaims
  | ApprovalKeyStatementClaims
  | ApprovalKeyRevocationClaims
  | PersonFreezeClaims
  | PersonUnfreezeClaims

/** Error codes from the §1.13.7 table. */
export type PersonWalkError =
  | 'anchor_not_resolved'
  | 'approval_signature_invalid'
  | 'approval_statement_fork'
  | 'chain_forked'
  | 'chain_key_reused'
  | 'chain_link_invalid'
  | 'counter_invalid'
  | 'machine_name_invalid'
  | 'machine_signature_invalid'
  | 'machine_statement_fork'
  | 'recovery_signature_invalid'
  | 'revocation_invalid'
  | 'self_statement'
  | 'signature_invalid'
  | 'signer_not_authorized'
  | 'statement_malformed'
  | 'statement_type_unknown'
  | 'successor_signature_invalid'
  | 'unknown_field'
  | 'window_invalid'

/**
 * Signer roles in the fixed order of their arrays (§1.13.1).
 * `recovery` is the recovery key the statement names on a genesis, and
 * the recovery key in force at `prev` otherwise, which only the walk knows.
 * `recovery_key` is the recovery key an approval-key statement or an
 * unfreeze names; the walk checks which recovery key it is (§1.13.10 step
 * 1). `signer` is `signer_key`
 * when present and `person_key` otherwise.
 */
type Role =
  | 'person_key'
  | 'machine_key'
  | 'recovery'
  | 'successor_key'
  | 'successor_recovery_key'
  | 'recovery_key'
  | 'approval_key'
  | 'signer'

const ROLES: Record<string, readonly Role[]> = {
  [PERSON_STATEMENT_TYPE]: ['person_key', 'recovery'],
  [PERSON_ROTATION_TYPE]: ['person_key', 'recovery', 'successor_key', 'successor_recovery_key'],
  [MACHINE_STATEMENT_TYPE]: ['person_key', 'machine_key'],
  [MACHINE_REVOCATION_TYPE]: ['signer'],
  [APPROVAL_KEY_STATEMENT_TYPE]: ['person_key', 'recovery_key', 'approval_key'],
  [APPROVAL_KEY_REVOCATION_TYPE]: ['signer'],
  [PERSON_FREEZE_TYPE]: ['signer'],
  [PERSON_UNFREEZE_TYPE]: ['person_key', 'recovery_key'],
}

const ROLE_ERROR: Record<Role, PersonWalkError> = {
  person_key: 'signature_invalid',
  machine_key: 'machine_signature_invalid',
  recovery: 'recovery_signature_invalid',
  successor_key: 'successor_signature_invalid',
  successor_recovery_key: 'successor_signature_invalid',
  recovery_key: 'recovery_signature_invalid',
  approval_key: 'approval_signature_invalid',
  signer: 'signature_invalid',
}

interface FieldSpec {
  required: readonly string[]
  optional: readonly string[]
}

const FIELDS: Record<string, FieldSpec> = {
  [PERSON_STATEMENT_TYPE]: {
    required: ['counter', 'person_key', 'recovery_key', 'statement_type'],
    optional: ['prev'],
  },
  [PERSON_ROTATION_TYPE]: {
    required: [
      'counter',
      'person_key',
      'prev',
      'statement_type',
      'successor_key',
      'successor_recovery_key',
    ],
    optional: [],
  },
  [MACHINE_STATEMENT_TYPE]: {
    required: ['counter', 'exp', 'machine_key', 'machine_name', 'person_key', 'statement_type'],
    optional: ['nbf', 'scope'],
  },
  [MACHINE_REVOCATION_TYPE]: {
    required: [
      'counter',
      'machine_key',
      'machine_statement_hash',
      'person_key',
      'revocation_reason',
      'statement_type',
    ],
    optional: ['signer_key', 'signer_statement_hash'],
  },
  [APPROVAL_KEY_STATEMENT_TYPE]: {
    required: [
      'approval_key',
      'approval_kind',
      'counter',
      'person_key',
      'recovery_key',
      'statement_type',
    ],
    optional: ['approval_name', 'may_approve', 'origins', 'rp_id'],
  },
  [APPROVAL_KEY_REVOCATION_TYPE]: {
    required: [
      'approval_key',
      'approval_key_statement_hash',
      'counter',
      'person_key',
      'revocation_reason',
      'statement_type',
    ],
    optional: ['signer_key', 'signer_statement_hash'],
  },
  [PERSON_FREEZE_TYPE]: {
    required: ['counter', 'person_key', 'statement_type'],
    optional: ['signer_key', 'signer_statement_hash'],
  },
  [PERSON_UNFREEZE_TYPE]: {
    required: ['counter', 'freeze_hash', 'person_key', 'recovery_key', 'statement_type'],
    optional: [],
  },
}

const KEY_FIELDS = [
  'machine_key',
  'person_key',
  'recovery_key',
  'successor_key',
  'successor_recovery_key',
]
/** Fields that hold a P-256 approval key, compared by thumbprint. */
const P256_KEY_FIELDS = ['approval_key', 'signer_key']
const HASH_FIELDS = [
  'prev',
  'machine_statement_hash',
  'approval_key_statement_hash',
  'freeze_hash',
  'signer_statement_hash',
]
const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
/** One DNS label: lowercase letters, digits and inner hyphens, at most 63 characters. */
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

/**
 * A host name as §1.13.8 defines it: at most 253 characters of dot-separated
 * labels, the last of which is not all digits, so no IPv4 address is one.
 */
function isHostName(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 253) return false
  const labels = value.split('.')
  return labels.every((l) => LABEL_RE.test(l)) && !/^[0-9]+$/.test(labels[labels.length - 1]!)
}

/**
 * An origin as §1.13.8 defines it, the form browsers serialize: `https://`,
 * a host name, and an optional port from 1 to 65535 in decimal with no
 * leading zero, never the default 443; no path, not even `/`.
 */
function isOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('https://')) return false
  const m = /^([^:]*)(?::([1-9][0-9]{0,4}))?$/.exec(value.slice('https://'.length))
  if (m === null || !isHostName(m[1])) return false
  if (m[2] === undefined) return true
  const port = Number(m[2])
  return port <= 65535 && port !== 443
}
const APPROVAL_KINDS = ['secure-enclave', 'passkey']
const REVOCATION_REASONS = ['retirement', 'compromise']
const HASH_RE = /^sha256:[0-9a-f]{64}$/
const B64U_RE = /^[A-Za-z0-9_-]*$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Canonical unpadded base64url: decoding and re-encoding gives the same string. */
function canonicalB64u(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !B64U_RE.test(value)) return null
  try {
    const bytes = base64urlDecode(value)
    return base64urlEncode(bytes) === value ? bytes : null
  } catch {
    return null
  }
}

function isKeyX(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 43) return false
  const bytes = canonicalB64u(value)
  return bytes !== null && bytes.length === 32
}

/** An Ed25519 JWK with exactly `crv`, `kty` and a canonical 32-byte `x`. */
function isJwk(value: unknown): value is Ed25519Jwk {
  if (!isRecord(value)) return false
  const keys = Object.keys(value).sort()
  return (
    keys.length === 3 &&
    keys[0] === 'crv' &&
    keys[1] === 'kty' &&
    keys[2] === 'x' &&
    value['crv'] === 'Ed25519' &&
    value['kty'] === 'OKP' &&
    isKeyX(value['x'])
  )
}

// P-256 (SEC 2, FIPS 186-4): y^2 = x^3 - 3x + b over the field of order p.
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn

function bigIntOf(bytes: Uint8Array): bigint {
  let n = 0n
  for (const b of bytes) n = (n << 8n) | BigInt(b)
  return n
}

/** A P-256 JWK with exactly `crv`, `kty`, `x` and `y`, naming a point on the curve. */
function isP256Jwk(value: unknown): value is P256Jwk {
  if (!isRecord(value)) return false
  const keys = Object.keys(value).sort()
  if (
    keys.length !== 4 ||
    keys[0] !== 'crv' ||
    keys[1] !== 'kty' ||
    keys[2] !== 'x' ||
    keys[3] !== 'y' ||
    value['crv'] !== 'P-256' ||
    value['kty'] !== 'EC' ||
    !isKeyX(value['x']) ||
    !isKeyX(value['y'])
  ) {
    return false
  }
  const x = bigIntOf(base64urlDecode(value['x'] as string))
  const y = bigIntOf(base64urlDecode(value['y'] as string))
  if (x >= P256_P || y >= P256_P) return false
  const mod = (n: bigint) => ((n % P256_P) + P256_P) % P256_P
  return mod(y * y) === mod(x * x * x - 3n * x + P256_B)
}

/** RFC 7638 JWK Thumbprint (SHA-256, base64url) of a P-256 approval key (§1.13.1). */
export function p256Thumbprint(key: P256Jwk): string {
  return base64urlEncode(
    sha256(encoder.encode(`{"crv":"P-256","kty":"EC","x":"${key.x}","y":"${key.y}"}`)),
  )
}

function isSeconds(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    Number.isSafeInteger(value * 1000)
  )
}

/** The Ed25519 JWK for a §1.4.1 base64url public key. */
export function ed25519Jwk(x: string): Ed25519Jwk {
  return { crv: 'Ed25519', kty: 'OKP', x }
}

/** RFC 7638 JWK Thumbprint (SHA-256, base64url) of an Ed25519 key given by its `x`. */
export function jwkThumbprint(x: string): string {
  return base64urlEncode(sha256(encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)))
}

function jcsBytes(value: unknown): Uint8Array {
  const json = canonicalize(value)
  if (json === undefined) throw new Error('atrib: statement canonicalization produced undefined')
  return encoder.encode(json)
}

interface DecodedEntry {
  protectedB64: string
  header: Record<string, unknown> | null
  signature: string
}

interface DecodedAssertion {
  authenticatorData: string
  clientDataJson: string
  kid: string
  signature: string
}

const ASSERTION_MEMBERS = ['authenticator_data', 'client_data_json', 'kid', 'signature']

interface Decoded {
  /**
   * The envelope has exactly `payload` and `signatures`, plus `assertions`
   * when present, each well formed.
   */
  envelopeOk: boolean
  payloadB64: string | null
  /** Exact payload bytes, or null when not canonical base64url. */
  payloadBytes: Uint8Array | null
  claims: Record<string, unknown> | null
  entries: DecodedEntry[]
  assertions: DecodedAssertion[]
}

function decode(statement: unknown): Decoded {
  const out: Decoded = {
    envelopeOk: false,
    payloadB64: null,
    payloadBytes: null,
    claims: null,
    entries: [],
    assertions: [],
  }
  if (!isRecord(statement)) return out
  const payload = statement['payload']
  if (typeof payload === 'string') {
    out.payloadB64 = payload
    out.payloadBytes = canonicalB64u(payload)
    if (out.payloadBytes !== null) {
      try {
        const parsed: unknown = JSON.parse(decoder.decode(out.payloadBytes))
        if (isRecord(parsed)) out.claims = parsed
      } catch {
        // not JSON
      }
    }
  }
  const signatures = statement['signatures']
  let entriesOk = Array.isArray(signatures)
  if (Array.isArray(signatures)) {
    for (const s of signatures) {
      if (
        !isRecord(s) ||
        Object.keys(s).length !== 2 ||
        typeof s['protected'] !== 'string' ||
        typeof s['signature'] !== 'string'
      ) {
        entriesOk = false
        continue
      }
      let header: Record<string, unknown> | null = null
      const bytes = canonicalB64u(s['protected'])
      if (bytes !== null) {
        try {
          const text = decoder.decode(bytes)
          const parsed: unknown = JSON.parse(text)
          // The protected header is the JCS form of its members, so a
          // duplicate member name or other spelling of it is malformed.
          if (isRecord(parsed) && canonicalize(parsed) === text) header = parsed
        } catch {
          // not JSON
        }
      }
      out.entries.push({ protectedB64: s['protected'], header, signature: s['signature'] })
    }
  }
  const assertions = statement['assertions']
  let assertionsOk = true
  if (assertions !== undefined) {
    assertionsOk = Array.isArray(assertions) && assertions.length > 0
    if (Array.isArray(assertions)) {
      for (const a of assertions) {
        const members = isRecord(a) ? Object.keys(a).sort() : []
        if (
          !isRecord(a) ||
          members.length !== ASSERTION_MEMBERS.length ||
          members.some((m, i) => m !== ASSERTION_MEMBERS[i] || typeof a[m] !== 'string')
        ) {
          assertionsOk = false
          continue
        }
        out.assertions.push({
          authenticatorData: a['authenticator_data'] as string,
          clientDataJson: a['client_data_json'] as string,
          kid: a['kid'] as string,
          signature: a['signature'] as string,
        })
      }
    }
  }
  const keys = Object.keys(statement).sort()
  const expected =
    assertions === undefined ? ['payload', 'signatures'] : ['assertions', 'payload', 'signatures']
  out.envelopeOk =
    keys.length === expected.length &&
    keys.every((k, i) => k === expected[i]) &&
    typeof payload === 'string' &&
    entriesOk &&
    assertionsOk &&
    out.entries.length + out.assertions.length > 0
  return out
}

/**
 * The claims of a statement with each Ed25519 JWK key replaced by its `x`
 * (the §1.4.1 form records use), each P-256 approval key by its RFC 7638
 * thumbprint, and `nbf` / `exp` converted to milliseconds as
 * `not_before` / `not_after`. Lenient: values that do not have the right
 * shape pass through unchanged, and an undecodable statement gives `{}`.
 * Validity is `statementErrors`'s job; the walk reads this view.
 */
export function statementView(statement: unknown): Record<string, unknown> {
  const claims = decode(statement).claims
  if (claims === null) return {}
  const view: Record<string, unknown> = { ...claims }
  // A key not in §1.13.1 form names no key: it becomes null, so a bare
  // string can never match a key the walks compare against.
  for (const field of KEY_FIELDS) {
    if (view[field] === undefined) continue
    view[field] = isJwk(view[field]) ? (view[field] as Ed25519Jwk).x : null
  }
  for (const field of P256_KEY_FIELDS) {
    if (view[field] === undefined) continue
    view[field] = isP256Jwk(view[field]) ? p256Thumbprint(view[field] as P256Jwk) : null
  }
  delete view['nbf']
  delete view['exp']
  if (claims['nbf'] !== undefined) {
    view['not_before'] = isSeconds(claims['nbf']) ? claims['nbf'] * 1000 : claims['nbf']
  }
  if (claims['exp'] !== undefined) {
    view['not_after'] = isSeconds(claims['exp']) ? claims['exp'] * 1000 : claims['exp']
  }
  return view
}

/**
 * Statement hash (§1.13.1): "sha256:" + hex(SHA-256(payload bytes)). The
 * payload bytes are the JCS form of the claims, so the hash names the
 * claims, not one set of signatures over them. Throws when the payload is
 * not canonical base64url.
 */
export function statementHash(statement: object): string {
  const d = decode(statement)
  if (d.payloadBytes === null)
    throw new Error('atrib: statement payload is not canonical base64url')
  return `sha256:${hexEncode(sha256(d.payloadBytes))}`
}

/** The domain tag that starts every statement challenge (§1.13.1 Assertions). */
export const STATEMENT_CHALLENGE_TAG = 'atrib-statement-assertion/v1'

function challengeOf(payloadBytes: Uint8Array): string {
  const tag = encoder.encode(STATEMENT_CHALLENGE_TAG)
  const input = new Uint8Array(tag.length + 1 + payloadBytes.length)
  input.set(tag)
  input.set(payloadBytes, tag.length + 1) // a zero byte separates tag and payload
  return base64urlEncode(sha256(input))
}

/**
 * The WebAuthn challenge a passkey signs for a statement (§1.13.1
 * Assertions): `b64u(SHA-256(UTF-8(tag) || 0x00 || payload bytes))` with
 * `STATEMENT_CHALLENGE_TAG`, so the bytes a passkey signs for a statement
 * can never be the challenge of another format. Throws when the payload is
 * not canonical base64url.
 */
export function statementChallenge(statement: object): string {
  const d = decode(statement)
  if (d.payloadBytes === null)
    throw new Error('atrib: statement payload is not canonical base64url')
  return challengeOf(d.payloadBytes)
}

function safeHash(statement: unknown): string {
  try {
    return statementHash(statement as object)
  } catch {
    return ''
  }
}

/**
 * Build a signed statement (§1.13.1). `seeds` are the 32-byte Ed25519
 * seeds of the signers in the statement type's role order: person key
 * then recovery key for a person statement; person key, recovery key in
 * force, successor key, successor recovery key for a rotation; person key
 * then machine key for a machine statement; person key for a revocation or
 * freeze without `signer_key`; person key then the `recovery_key` the
 * claims name for an approval-key statement's first two roles or an
 * unfreeze. An approval key's `ES256` entry or assertion is made on its
 * device and added by the caller.
 */
export async function signStatement(
  claims: StatementClaims,
  seeds: readonly Uint8Array[],
): Promise<Statement> {
  if (!Object.hasOwn(STATEMENT_TYP, claims.statement_type)) {
    throw new Error('atrib: unknown statement_type')
  }
  const typ = STATEMENT_TYP[claims.statement_type]!
  const payload = base64urlEncode(jcsBytes(claims))
  const signatures: StatementSignature[] = []
  for (const seed of seeds) {
    const x = base64urlEncode(await ed.getPublicKeyAsync(seed))
    const prot = base64urlEncode(jcsBytes({ alg: STATEMENT_ALG, kid: jwkThumbprint(x), typ }))
    const sig = await ed.signAsync(encoder.encode(`${prot}.${payload}`), seed)
    signatures.push({ protected: prot, signature: base64urlEncode(sig) })
  }
  return { payload, signatures }
}

/**
 * Whether the signature entry at `index` is by the key `x`: its `kid` is
 * the key's RFC 7638 thumbprint and its signature verifies over
 * ASCII(protected || "." || payload) (RFC 7515 §5.2).
 */
async function entryVerifies(d: Decoded, index: number, x: unknown): Promise<boolean> {
  const entry = d.entries[index]
  if (entry === undefined || d.payloadB64 === null || !isKeyX(x)) return false
  if (entry.header === null || entry.header['kid'] !== jwkThumbprint(x)) return false
  const sig = canonicalB64u(entry.signature)
  if (sig === null || sig.length !== 64) return false
  try {
    return await ed.verifyAsync(
      sig,
      encoder.encode(`${entry.protectedB64}.${d.payloadB64}`),
      base64urlDecode(x),
    )
  } catch {
    return false
  }
}

/** ECDSA P-256 with SHA-256 over `data`, `signature` the 64-byte `R || S`, via WebCrypto. */
async function es256Verify(
  key: P256Jwk,
  signature: Uint8Array,
  data: Uint8Array,
): Promise<boolean> {
  const subtle = globalThis.crypto?.subtle
  if (subtle === undefined) throw new Error('atrib: WebCrypto is unavailable for ES256')
  try {
    const publicKey = await subtle.importKey(
      'jwk',
      { crv: 'P-256', ext: true, kty: 'EC', x: key.x, y: key.y },
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    return await subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      publicKey,
      new Uint8Array(signature),
      new Uint8Array(data),
    )
  } catch {
    return false
  }
}

/**
 * Whether the JWS entry at `index` is an `ES256` signature by the approval
 * key: its `kid` is the key's thumbprint and its 64-byte `R || S` signature
 * (RFC 7518 §3.4) verifies over the RFC 7515 signing input.
 */
async function es256EntryVerifies(d: Decoded, index: number, key: unknown): Promise<boolean> {
  const entry = d.entries[index]
  if (entry === undefined || d.payloadB64 === null || !isP256Jwk(key)) return false
  if (entry.header === null || entry.header['kid'] !== p256Thumbprint(key)) return false
  const sig = canonicalB64u(entry.signature)
  if (sig === null || sig.length !== 64) return false
  return es256Verify(key, sig, encoder.encode(`${entry.protectedB64}.${d.payloadB64}`))
}

/**
 * A strict DER `ECDSA-Sig-Value` (two positive minimal INTEGERs) as the
 * 64-byte `R || S` WebCrypto verifies, or null.
 */
function derToRaw(der: Uint8Array): Uint8Array | null {
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2) return null
  const out = new Uint8Array(64)
  let at = 2
  for (let part = 0; part < 2; part++) {
    if (der[at] !== 0x02) return null
    const len = der[at + 1]
    if (len === undefined || len < 1 || len > 33 || at + 2 + len > der.length) return null
    const int = der.subarray(at + 2, at + 2 + len)
    // Positive and minimal: no sign bit, and a leading zero only before one.
    if ((int[0]! & 0x80) !== 0) return null
    if (int[0] === 0 && (len === 1 || (int[1]! & 0x80) === 0)) return null
    const value = int[0] === 0 ? int.subarray(1) : int
    if (value.length > 32) return null
    out.set(value, part * 32 + 32 - value.length)
    at += 2 + len
  }
  return at === der.length ? out : null
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}

/** The relying party a passkey assertion must be for: its RP ID and the allowed origins. */
interface RelyingParty {
  rpId: string
  origins: readonly string[]
}

/**
 * Whether the assertion at `index` is by the approval key (§1.13.1
 * Assertions). With `rp`, also checks the RP ID hash and the origin; without
 * it, checks the rest, and the walk completes the check once it knows the
 * key's statement. The signature counter and backup flags are not checked.
 */
async function assertionVerifies(
  d: Decoded,
  index: number,
  key: unknown,
  rp?: RelyingParty,
): Promise<boolean> {
  const a = d.assertions[index]
  if (a === undefined || d.payloadBytes === null || !isP256Jwk(key)) return false
  if (a.kid !== p256Thumbprint(key)) return false
  const authData = canonicalB64u(a.authenticatorData)
  const clientData = canonicalB64u(a.clientDataJson)
  const der = canonicalB64u(a.signature)
  if (authData === null || clientData === null || der === null) return false
  // rpIdHash (32 bytes), flags (1), signCount (4); UP and UV set.
  if (authData.length < 37 || (authData[32]! & 0x05) !== 0x05) return false
  if (rp !== undefined && !bytesEqual(authData.subarray(0, 32), sha256(encoder.encode(rp.rpId)))) {
    return false
  }
  let client: unknown
  try {
    client = JSON.parse(decoder.decode(clientData))
  } catch {
    return false
  }
  if (!isRecord(client)) return false
  if (client['type'] !== 'webauthn.get') return false
  if (hasDuplicateMembers(decoder.decode(clientData))) return false
  if (client['challenge'] !== challengeOf(d.payloadBytes)) return false
  if (typeof client['origin'] !== 'string') return false
  if (rp !== undefined && !rp.origins.includes(client['origin'])) return false
  if (client['crossOrigin'] !== undefined && client['crossOrigin'] !== false) return false
  if (Object.hasOwn(client, 'topOrigin')) return false
  const raw = derToRaw(der)
  if (raw === null) return false
  const signed = new Uint8Array(authData.length + 32)
  signed.set(authData)
  signed.set(sha256(clientData), authData.length)
  return es256Verify(key, raw, signed)
}

/**
 * Whether JSON text that parses names one member twice in an object,
 * comparing names after escapes are decoded. Only for text JSON.parse
 * accepted, so the scan can rely on its structure.
 */
function hasDuplicateMembers(text: string): boolean {
  const stack: Array<Set<string> | null> = [] // a Set per object, null per array
  let expectName = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') {
      let j = i + 1
      while (text[j] !== '"') j += text[j] === '\\' ? 2 : 1
      const top = stack[stack.length - 1]
      if (expectName && top) {
        const name = JSON.parse(text.slice(i, j + 1)) as string
        if (top.has(name)) return true
        top.add(name)
        expectName = false
      }
      i = j
    } else if (c === '{') {
      stack.push(new Set())
      expectName = true
    } else if (c === '[') {
      stack.push(null)
      expectName = false
    } else if (c === '}' || c === ']') {
      stack.pop()
      expectName = false
    } else if (c === ',') {
      expectName = stack[stack.length - 1] instanceof Set
    }
  }
  return false
}

/** Where a role's entry lives: a JWS `signatures` entry or an `assertions` entry. */
interface Slot {
  role: Role
  kind: 'ed25519' | 'es256' | 'assertion'
  index: number
}

/**
 * The slot of each signer role, or null when the statement's entry counts
 * do not fit its roles. An approval key's role is an assertion for a
 * `passkey` and an `ES256` entry otherwise; a `signer_key` signs with
 * whichever the statement carries. Every other role is an Ed25519 entry.
 */
function slotsOf(
  d: Decoded,
  claims: Record<string, unknown>,
  roles: readonly Role[],
): Slot[] | null {
  const slots: Slot[] = []
  let jws = 0
  let assertions = 0
  for (const role of roles) {
    let kind: Slot['kind'] = 'ed25519'
    if (role === 'approval_key') {
      kind = claims['approval_kind'] === 'passkey' ? 'assertion' : 'es256'
    } else if (role === 'signer' && claims['signer_key'] !== undefined) {
      kind = d.entries.length === 0 ? 'assertion' : 'es256'
    }
    slots.push({ role, kind, index: kind === 'assertion' ? assertions++ : jws++ })
  }
  return jws === d.entries.length && assertions === d.assertions.length ? slots : null
}

/** Whether the statement's recovery entry (role 1) is by the key `x`; the walk's check. */
async function recoveryVerifies(statement: unknown, x: string): Promise<boolean> {
  return entryVerifies(decode(statement), 1, x)
}

function sortedUnique<T extends string>(codes: Iterable<T>): T[] {
  return [...new Set(codes)].sort()
}

/**
 * Standalone validity errors for one statement (empty = valid). Checks the
 * JWS envelope and headers, the claims' type, field set and shapes, the
 * key-distinctness rules, counters, names, windows, and every signature
 * whose key the statement itself names. A later person statement's or
 * rotation's recovery signature, the current recovery signature of an
 * approval-key statement or unfreeze, an off-log revocation's reference,
 * and the relying party of a `signer_key` assertion depend on other
 * statements and are checked by the walks. Never throws.
 */
export async function statementErrors(statement: unknown): Promise<PersonWalkError[]> {
  const d = decode(statement)
  if (!d.envelopeOk) return ['statement_malformed']
  // Headers: exactly alg, kid, typ; alg is Ed25519 or ES256 (checked
  // against each role below); one typ for every entry.
  const headerTypes = new Set<unknown>()
  for (const entry of d.entries) {
    const h = entry.header
    if (h === null) return ['statement_malformed']
    const hk = Object.keys(h).sort()
    if (hk.length !== 3 || hk[0] !== 'alg' || hk[1] !== 'kid' || hk[2] !== 'typ') {
      return ['statement_malformed']
    }
    if (
      (h['alg'] !== STATEMENT_ALG && h['alg'] !== APPROVAL_ALG) ||
      typeof h['kid'] !== 'string' ||
      typeof h['typ'] !== 'string'
    ) {
      return ['statement_malformed']
    }
    headerTypes.add(h['typ'])
  }
  const claims = d.claims
  if (claims === null || d.payloadBytes === null) return ['statement_malformed']
  // The payload bytes must be the JCS form of the claims they decode to.
  let canonical: string | undefined
  try {
    canonical = canonicalize(claims)
  } catch {
    canonical = undefined
  }
  if (canonical === undefined || canonical !== decoder.decode(d.payloadBytes)) {
    return ['statement_malformed']
  }

  const type = claims['statement_type']
  const spec = typeof type === 'string' && Object.hasOwn(FIELDS, type) ? FIELDS[type] : undefined
  if (spec === undefined) return ['statement_type_unknown']
  const errors: PersonWalkError[] = []
  const allowed = new Set([...spec.required, ...spec.optional])
  if (Object.keys(claims).some((field) => !allowed.has(field))) errors.push('unknown_field')
  // typ is one value in every entry, the one statement_type maps to; a
  // statement of assertions only has no protected header to check.
  const roles = ROLES[type as string]!
  if (
    headerTypes.size > 1 ||
    (headerTypes.size === 1 && !headerTypes.has(STATEMENT_TYP[type as string])) ||
    d.entries.length + d.assertions.length !== roles.length
  ) {
    return sortedUnique([...errors, 'statement_malformed'])
  }

  let malformed = spec.required.some((field) => claims[field] === undefined)
  for (const field of KEY_FIELDS) {
    if (allowed.has(field) && claims[field] !== undefined && !isJwk(claims[field])) {
      malformed = true
    }
  }
  for (const field of P256_KEY_FIELDS) {
    if (allowed.has(field) && claims[field] !== undefined && !isP256Jwk(claims[field])) {
      malformed = true
    }
  }
  for (const field of HASH_FIELDS) {
    const value = claims[field]
    if (
      allowed.has(field) &&
      value !== undefined &&
      !(typeof value === 'string' && HASH_RE.test(value))
    ) {
      malformed = true
    }
  }
  // signer_statement_hash names the approval-key statement behind
  // signer_key, so each comes only with the other (§1.13.9).
  if ((claims['signer_key'] === undefined) !== (claims['signer_statement_hash'] === undefined)) {
    malformed = true
  }
  if (type === MACHINE_STATEMENT_TYPE) {
    if (typeof claims['machine_name'] !== 'string') malformed = true
    if (!isSeconds(claims['exp'])) malformed = true
    if (claims['nbf'] !== undefined && !isSeconds(claims['nbf'])) malformed = true
    if (claims['scope'] !== undefined && !isRecord(claims['scope'])) malformed = true
  }
  if (
    (type === MACHINE_REVOCATION_TYPE || type === APPROVAL_KEY_REVOCATION_TYPE) &&
    !REVOCATION_REASONS.includes(claims['revocation_reason'] as string)
  ) {
    malformed = true
  }
  if (type === APPROVAL_KEY_STATEMENT_TYPE) {
    const passkey = claims['approval_kind'] === 'passkey'
    if (!APPROVAL_KINDS.includes(claims['approval_kind'] as string)) malformed = true
    if (claims['approval_name'] !== undefined && typeof claims['approval_name'] !== 'string') {
      malformed = true
    }
    const mayApprove = claims['may_approve']
    if (
      mayApprove !== undefined &&
      !(
        Array.isArray(mayApprove) &&
        mayApprove.length > 0 &&
        mayApprove.every((v) => typeof v === 'string' && v.length > 0) &&
        new Set(mayApprove).size === mayApprove.length
      )
    ) {
      malformed = true
    }
    const rpId = claims['rp_id']
    const origins = claims['origins']
    if (passkey) {
      if (!isHostName(rpId)) malformed = true
      if (!(
        Array.isArray(origins) &&
        origins.length > 0 &&
        origins.every(isOrigin) &&
        new Set(origins).size === origins.length
      )) {
        malformed = true
      }
    } else if (rpId !== undefined || origins !== undefined) {
      malformed = true
    }
  }
  // Each role's entry is in the array its key type requires, with the
  // matching alg; a statement whose entries do not fit is malformed.
  const slots = malformed ? null : slotsOf(d, claims, roles)
  if (slots === null) malformed = true
  else {
    for (const slot of slots) {
      if (slot.kind === 'assertion') continue
      const alg = d.entries[slot.index]!.header!['alg']
      if (alg !== (slot.kind === 'es256' ? APPROVAL_ALG : STATEMENT_ALG)) malformed = true
    }
  }
  if (malformed || slots === null) return sortedUnique([...errors, 'statement_malformed'])

  const counter = claims['counter']
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0) {
    errors.push('counter_invalid')
  } else if (type === PERSON_STATEMENT_TYPE && claims['prev'] === undefined && counter !== 0) {
    errors.push('counter_invalid')
  }

  const v = statementView(statement) as Record<string, string>
  for (const slot of slots) {
    const role = slot.role
    let ok: boolean
    if (role === 'recovery') {
      if (!(type === PERSON_STATEMENT_TYPE && claims['prev'] === undefined)) continue // the walk
      ok = await entryVerifies(d, slot.index, v['recovery_key'])
    } else if (role === 'approval_key') {
      ok =
        slot.kind === 'assertion'
          ? await assertionVerifies(d, slot.index, claims['approval_key'], {
              rpId: claims['rp_id'] as string,
              origins: claims['origins'] as string[],
            })
          : await es256EntryVerifies(d, slot.index, claims['approval_key'])
    } else if (role === 'signer') {
      ok =
        slot.kind === 'assertion'
          ? await assertionVerifies(d, slot.index, claims['signer_key'])
          : slot.kind === 'es256'
            ? await es256EntryVerifies(d, slot.index, claims['signer_key'])
            : await entryVerifies(d, slot.index, v['person_key'])
    } else {
      ok = await entryVerifies(d, slot.index, v[role])
    }
    if (!ok) errors.push(ROLE_ERROR[role])
  }

  if (
    type === PERSON_STATEMENT_TYPE ||
    type === APPROVAL_KEY_STATEMENT_TYPE ||
    type === PERSON_UNFREEZE_TYPE
  ) {
    if (v['recovery_key'] === v['person_key']) errors.push('self_statement')
  }
  if (type === PERSON_ROTATION_TYPE) {
    const keys = [v['person_key'], v['successor_key'], v['successor_recovery_key']]
    if (new Set(keys).size !== keys.length) errors.push('self_statement')
  } else if (type === MACHINE_STATEMENT_TYPE) {
    if (v['machine_key'] === v['person_key']) errors.push('self_statement')
    if (!MACHINE_NAME_RE.test(v['machine_name']!)) errors.push('machine_name_invalid')
    const notBefore = (claims['nbf'] as number | undefined) ?? 0
    if (notBefore >= (claims['exp'] as number)) errors.push('window_invalid')
  } else if (type === APPROVAL_KEY_STATEMENT_TYPE) {
    const name = claims['approval_name']
    if (typeof name === 'string' && !MACHINE_NAME_RE.test(name)) errors.push('machine_name_invalid')
  }
  return sortedUnique(errors)
}

function scopeIsEmpty(scope: DelegationScope | undefined): boolean {
  return scope === undefined || (isRecord(scope) && Object.keys(scope).length === 0)
}

function listWithin(child: unknown, parent: unknown): boolean {
  return (
    Array.isArray(child) && Array.isArray(parent) && child.every((entry) => parent.includes(entry))
  )
}

/**
 * §1.13.4 "within": whether a certificate scope (`child`) stays inside a
 * machine statement scope (`parent`). A parent with no fields limits
 * nothing; every field the parent carries must be present in the child
 * and no broader. Fields only the child carries narrow it further.
 */
export function scopeWithin(
  child: DelegationScope | undefined,
  parent: DelegationScope | undefined,
): boolean {
  if (scopeIsEmpty(parent)) return true
  if (child === undefined || !isRecord(child)) return false
  const p = parent as Record<string, unknown>
  const c = child as Record<string, unknown>
  for (const field of Object.keys(p)) {
    const pv = p[field]
    const cv = Object.hasOwn(c, field) ? c[field] : undefined
    if (cv === undefined) return false
    switch (field) {
      case 'tool_names':
      case 'event_types':
      case 'counterparties':
        if (!listWithin(cv, pv)) return false
        break
      case 'max_amount': {
        if (!isRecord(cv) || !isRecord(pv)) return false
        if (cv['currency'] !== pv['currency']) return false
        if (typeof cv['value'] !== 'number' || typeof pv['value'] !== 'number') return false
        if (cv['value'] > pv['value']) return false
        break
      }
      case 'expires_at':
        if (typeof cv !== 'number' || typeof pv !== 'number' || cv > pv) return false
        break
      case 'cost_policy': {
        if (!isRecord(cv) || !isRecord(pv)) return false
        if (pv['model_tiers'] !== undefined && !listWithin(cv['model_tiers'], pv['model_tiers'])) {
          return false
        }
        if (pv['max_tokens'] !== undefined) {
          if (typeof cv['max_tokens'] !== 'number' || typeof pv['max_tokens'] !== 'number') {
            return false
          }
          if (cv['max_tokens'] > pv['max_tokens']) return false
        }
        break
      }
      default:
        // A field outside the §6.7.1 schema: within only when identical.
        if (canonicalize(cv) !== canonicalize(pv)) return false
    }
  }
  return true
}

// ── Join code (§1.13.6) ──────────────────────────────────────────────

export interface JoinRequest {
  /** NumericDate seconds, when the joining machine requests a window end. */
  exp?: number
  machine_key: Ed25519Jwk
  machine_name: string
  /** NumericDate seconds, when the joining machine requests a window start. */
  nbf?: number
  person_key: Ed25519Jwk
  scope?: DelegationScope
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function sha256Json(value: unknown): Uint8Array {
  const json = canonicalize(value)
  if (json === undefined) throw new Error('atrib: join canonicalization produced undefined')
  return sha256(encoder.encode(json))
}

/** Step 1: the joining machine's commitment to its request and nonce. */
export function joinCommitment(request: JoinRequest, machineNonce: Uint8Array): string {
  return `sha256:${hexEncode(
    sha256Json({
      join_request: request,
      machine_nonce: base64urlEncode(machineNonce),
      v: 'atrib/join-commit/v1',
    }),
  )}`
}

/** Step 4: the 8-character code both sides compute. */
export function joinCode(
  commitment: string,
  holderNonce: Uint8Array,
  request: JoinRequest,
  machineNonce: Uint8Array,
): string {
  const digest = sha256Json({
    commitment,
    holder_nonce: base64urlEncode(holderNonce),
    join_request: request,
    machine_nonce: base64urlEncode(machineNonce),
    v: 'atrib/join-code/v1',
  })
  // First 40 bits, most significant bit first, as eight 5-bit groups.
  let bits = 0n
  for (let i = 0; i < 5; i++) bits = (bits << 8n) | BigInt(digest[i]!)
  let code = ''
  for (let i = 7; i >= 0; i--) code += CROCKFORD[Number((bits >> BigInt(i * 5)) & 31n)]
  return code
}

/** The holder's comparison form of a typed code (§1.13.6 step 4). */
export function normalizeJoinCode(typed: string): string {
  return typed
    .replace(/[ -]/g, '')
    .replace(/[a-z]/g, (ch) => ch.toUpperCase())
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
}

/**
 * Step 5, the joining machine's check before it adds its signature entry:
 * keys and name equal the request's, and scope and window no broader,
 * earlier or later than the request's when it carries them.
 */
export function machineStatementMatchesJoin(
  statement: MachineStatementClaims,
  request: JoinRequest,
): boolean {
  if (statement.machine_key?.x !== request.machine_key?.x) return false
  if (statement.machine_name !== request.machine_name) return false
  if (statement.person_key?.x !== request.person_key?.x) return false
  if (
    !scopeIsEmpty(request.scope) &&
    (scopeIsEmpty(statement.scope) || !scopeWithin(statement.scope, request.scope))
  ) {
    return false
  }
  if (request.nbf !== undefined && (statement.nbf ?? 0) < request.nbf) return false
  if (request.exp !== undefined && statement.exp > request.exp) return false
  return true
}

// ── Person walk (§1.13.7) ────────────────────────────────────────────

/** One entry of the walk's revocation evidence `L`. */
export interface PersonRevocationEvidence {
  log_index: number
  revoked_key: string
  revocation_reason: string
  status: 'accepted' | 'unresolved'
}

export interface EvaluatePersonOptions {
  /** Trusted anchors `A`: statement hashes of genesis person statements. */
  anchors?: readonly string[]
  /** Revocation evidence `L`. */
  revocations?: readonly PersonRevocationEvidence[]
  /** Log index of the record. */
  recordLogIndex?: number
  /** Caller-owned trusted time. */
  trustedTimeMs?: number
  /** Passed through to the §1.11.4 walk. */
  scopeFacts?: DelegationScopeFacts
  /** Passed through to the §1.11.4 walk. */
  revokedKeys?: ReadonlySet<string>
}

export interface PersonCandidate {
  machine_statement_hash: string
  person_key: string
  person_anchor: string | null
}

export interface PersonOutcome {
  machine_key: string
  machine_name: string | null
  machine_statement_hash: string | null
  in_window: boolean | null
  time_basis: 'trusted_verifier_time' | 'record_timestamp_claim' | 'invalid_trusted_time' | null
  time_trusted: boolean | null
  scope_attenuation_ok: boolean | null
  machine_revoked: boolean | null
  revocation_ordered: boolean | null
  revocation_reason: string | null
  person_key: string | null
  person_anchor: string | null
  person_anchored: boolean
  person_head_hash: string | null
  recovery_key: string | null
  person_rotated: boolean
  successor_key: string | null
  person_frozen: boolean
  person_ambiguous: boolean
  candidates?: PersonCandidate[]
  errors: PersonWalkError[]
}

interface Entry {
  /** The statement's view (`statementView`): keys as `x`, times in ms. */
  statement: Record<string, unknown>
  /**
   * Every copy supplied with this hash that is valid on its own, or the one
   * invalid copy kept when none is. The walk checks a non-genesis person
   * statement's or rotation's recovery entry against each copy, so a copy
   * with a broken recovery entry cannot hide a valid one.
   */
  raws: unknown[]
  hash: string
  errors: PersonWalkError[]
}

/** Off-log revocation fields of a view, as the walk reads them. */
interface RevocationView {
  counter: number
  machine_key: string
  machine_statement_hash: string
  person_key: string
  revocation_reason: 'retirement' | 'compromise'
}

/** Machine-statement fields of a view, as the walk reads them. */
interface MachineView {
  counter: number
  machine_key: string
  machine_name: string
  not_after: number
  not_before?: number
  person_key: string
  scope?: DelegationScope
}

interface Chain {
  anchor: string
  keys: string[]
  recoveryKeys: string[]
  currentKey: string
  currentRecovery: string
  /** The recovery keys in force at any link since the current key became current (§1.13.10 step 1). */
  tenureRecovery: string[]
  headHash: string
  forked: boolean
  /** Hashes of the genesis and every link step 2 followed. */
  links: Set<string>
}

interface ChainBuild {
  chains: Chain[]
  linkErrors: Map<string, PersonWalkError[]>
}

async function buildChains(
  entries: readonly Entry[],
  anchors: readonly string[] | undefined,
): Promise<ChainBuild> {
  const linkErrors = new Map<string, PersonWalkError[]>()
  const addLinkError = (hash: string, code: PersonWalkError) => {
    const list = linkErrors.get(hash) ?? []
    list.push(code)
    linkErrors.set(hash, list)
  }
  const validPerson = entries.filter(
    (e) =>
      e.errors.length === 0 &&
      (e.statement['statement_type'] === PERSON_STATEMENT_TYPE ||
        e.statement['statement_type'] === PERSON_ROTATION_TYPE),
  )
  const anchorSet = anchors === undefined ? undefined : new Set(anchors)
  const geneses = validPerson
    .filter(
      (e) =>
        e.statement['statement_type'] === PERSON_STATEMENT_TYPE &&
        e.statement['prev'] === undefined,
    )
    .filter((e) => anchorSet === undefined || anchorSet.has(e.hash))
    .sort((a, b) => (a.hash < b.hash ? -1 : a.hash > b.hash ? 1 : 0))

  const chains: Chain[] = []
  for (const genesis of geneses) {
    const g = genesis.statement as unknown as {
      counter: number
      person_key: string
      recovery_key: string
    }
    const chain: Chain = {
      anchor: genesis.hash,
      keys: [g.person_key],
      recoveryKeys: [g.recovery_key],
      currentKey: g.person_key,
      currentRecovery: g.recovery_key,
      tenureRecovery: [g.recovery_key],
      headHash: genesis.hash,
      forked: false,
      links: new Set([genesis.hash]),
    }
    let headCounter = g.counter
    for (;;) {
      const followers = validPerson.filter((e) => e.statement['prev'] === chain.headHash)
      const next: Entry[] = []
      for (const f of followers) {
        const st = f.statement as Record<string, unknown>
        const personKey = st['person_key'] as string
        // Every reason this follower is not a next link is reported, not
        // only the first, so the error list does not depend on check order.
        const reasons: PersonWalkError[] = []
        let recoveryValid = false
        for (const raw of f.raws) {
          if (await recoveryVerifies(raw, chain.currentRecovery)) {
            recoveryValid = true
            break
          }
        }
        if (!recoveryValid) {
          reasons.push('recovery_signature_invalid')
        }
        if ((st['counter'] as number) <= headCounter) reasons.push('counter_invalid')
        if (personKey !== chain.currentKey) reasons.push('chain_link_invalid')
        const retiredRecovery = chain.recoveryKeys.filter((k) => k !== chain.currentRecovery)
        if (st['statement_type'] === PERSON_ROTATION_TYPE) {
          const successor = st['successor_key'] as string
          const successorRecovery = st['successor_recovery_key'] as string
          if (
            chain.keys.includes(successor) ||
            chain.recoveryKeys.includes(successor) ||
            chain.keys.includes(successorRecovery) ||
            retiredRecovery.includes(successorRecovery)
          ) {
            reasons.push('chain_key_reused')
          }
        } else {
          const recovery = st['recovery_key'] as string
          if (chain.keys.includes(recovery) || retiredRecovery.includes(recovery)) {
            reasons.push('chain_key_reused')
          }
        }
        if (reasons.length > 0) {
          for (const code of reasons) addLinkError(f.hash, code)
          continue
        }
        next.push(f)
      }
      if (next.length === 0) break
      if (next.length > 1) {
        chain.forked = true
        for (const n of next) addLinkError(n.hash, 'chain_forked')
        break
      }
      const link = next[0]!
      const st = link.statement as Record<string, unknown>
      chain.links.add(link.hash)
      if (st['statement_type'] === PERSON_ROTATION_TYPE) {
        const successor = st['successor_key'] as string
        const successorRecovery = st['successor_recovery_key'] as string
        chain.keys.push(successor)
        chain.currentKey = successor
        if (!chain.recoveryKeys.includes(successorRecovery))
          chain.recoveryKeys.push(successorRecovery)
        chain.currentRecovery = successorRecovery
        chain.tenureRecovery = [successorRecovery]
      } else {
        const recovery = st['recovery_key'] as string
        if (!chain.recoveryKeys.includes(recovery)) chain.recoveryKeys.push(recovery)
        chain.currentRecovery = recovery
        if (!chain.tenureRecovery.includes(recovery)) chain.tenureRecovery.push(recovery)
      }
      chain.headHash = link.hash
      headCounter = st['counter'] as number
    }
    chains.push(chain)
  }
  return { chains, linkErrors }
}

/**
 * One entry per statement: objects with one statement hash (the same
 * claims, from two sources or with different signature entries) are one
 * statement, valid iff one of them is valid. Validate before merging, and
 * keep every valid copy, so a copy with a broken signature cannot hide a
 * valid one: the walks check entries that depend on other statements
 * against each kept copy.
 */
async function mergeEntries(
  objects: readonly Record<string, unknown>[],
): Promise<{ entries: Entry[]; byHash: Map<string, Entry> }> {
  const entries: Entry[] = []
  const byHash = new Map<string, Entry>()
  for (const raw of objects) {
    const hash = safeHash(raw)
    const errors = await statementErrors(raw)
    const entry: Entry = { statement: statementView(raw), raws: [raw], hash, errors }
    const seen = hash === '' ? undefined : byHash.get(hash)
    if (seen !== undefined) {
      if (seen.errors.length > 0 && errors.length === 0) {
        entries[entries.indexOf(seen)] = entry
        byHash.set(hash, entry)
      } else if (seen.errors.length === 0 && errors.length === 0) {
        seen.raws.push(raw)
      } else if (seen.errors.length > 0 && errors.length > 0) {
        // No valid copy yet: the statement reports every copy's codes, so
        // the list does not depend on the order of S.
        seen.errors = sortedUnique([...seen.errors, ...errors])
      }
      continue
    }
    entries.push(entry)
    if (hash !== '') byHash.set(hash, entry)
  }
  return { entries, byHash }
}

function hashCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function windowOf(st: MachineView): { from: number; to: number } {
  return { from: st.not_before ?? 0, to: st.not_after }
}

// ── Approval walk (§1.13.10) ─────────────────────────────────────────

/** What the approval walk finds for one chain. */
interface ApprovalState {
  /** Approval key thumbprint → its current statement. */
  certified: Map<string, Entry>
  revoked: Set<string>
  /** Hashes of counted freezes not lifted, sorted. */
  freezes: string[]
  /** Whether the chain is frozen: a counted freeze is not lifted, or the chain is forked. */
  frozen: boolean
  errors: Set<PersonWalkError>
  /**
   * The authorized signer of a statement with this chain's current key as
   * `person_key` (§1.13.10 step 3): `null` for the person key itself, the
   * signer's thumbprint for an approval key, or `undefined` when the signer
   * is not authorized.
   */
  authorize(e: Entry): Promise<string | null | undefined>
}

async function approvalState(
  chain: Chain,
  entries: readonly Entry[],
  byHash: ReadonlyMap<string, Entry>,
): Promise<ApprovalState> {
  const K = chain.currentKey
  const errors = new Set<PersonWalkError>()
  const mine = (type: string) =>
    entries.filter(
      (e) =>
        e.errors.length === 0 &&
        e.statement['statement_type'] === type &&
        e.statement['person_key'] === K,
    )
  const counterOf = (e: Entry) => e.statement['counter'] as number
  // A forked chain has no current recovery key: nothing is certified, no
  // unfreeze counts, and only K is authorized (§1.13.10). person_forked
  // already says the chain cannot be relied on, so steps 1 to 5 add no
  // recovery or signer codes there.
  const forked = chain.forked
  const Q = chain.currentRecovery

  // Steps 1 and 2: certifying statements name a recovery key of the
  // current key's tenure (their second entry is by it, which validity
  // checks); the current statement per approval key is the highest counter
  // among them, and its key is certified only when it names the current
  // recovery key.
  const certifying = new Map<string, Entry[]>()
  const certifyingHashes = new Set<string>()
  if (!forked) {
    for (const e of mine(APPROVAL_KEY_STATEMENT_TYPE)) {
      if (!chain.tenureRecovery.includes(e.statement['recovery_key'] as string)) {
        errors.add('recovery_signature_invalid')
        continue
      }
      const thumb = e.statement['approval_key'] as string
      certifying.set(thumb, [...(certifying.get(thumb) ?? []), e])
      certifyingHashes.add(e.hash)
    }
  }
  const certified = new Map<string, Entry>()
  for (const [thumb, group] of certifying) {
    const top = Math.max(...group.map(counterOf))
    const atTop = group.filter((e) => counterOf(e) === top)
    if (atTop.length > 1) {
      errors.add('approval_statement_fork')
      continue
    }
    if (atTop[0]!.statement['recovery_key'] === Q) certified.set(thumb, atTop[0]!)
  }

  // Step 3: a signer is authorized through the certifying statement its
  // signer_statement_hash names, whatever came after it: a later statement,
  // a fork, a revocation of the key or a new recovery key.
  const authorize = async (e: Entry): Promise<string | null | undefined> => {
    const signer = e.statement['signer_key']
    if (signer === undefined) return null
    const named = e.statement['signer_statement_hash']
    if (typeof named !== 'string' || !certifyingHashes.has(named)) return undefined
    const st = byHash.get(named)!
    if (st.statement['approval_key'] !== signer) return undefined
    const passkey = st.statement['approval_kind'] === 'passkey'
    const rp: RelyingParty = {
      rpId: st.statement['rp_id'] as string,
      origins: st.statement['origins'] as string[],
    }
    for (const raw of e.raws) {
      const d = decode(raw)
      if (passkey) {
        if (
          d.assertions.length === 1 &&
          (await assertionVerifies(d, 0, d.claims?.['signer_key'], rp))
        ) {
          return signer as string
        }
      } else if (d.entries.length === 1) {
        // A copy valid on its own has an ES256 entry by signer_key.
        return signer as string
      }
    }
    return undefined
  }
  const notAuthorized = () => {
    if (!forked) errors.add('signer_not_authorized')
  }

  // Step 4: revoked keys. A revocation covers a key's current statement
  // when it names the same approval key with a higher counter. Every
  // revocation by an authorized signer counts: none carries a log position,
  // so a later revocation of its signer cannot be ordered after it.
  const revocations: Entry[] = []
  for (const e of mine(APPROVAL_KEY_REVOCATION_TYPE)) {
    const target = byHash.get(e.statement['approval_key_statement_hash'] as string)
    if (
      target === undefined ||
      target.errors.length > 0 ||
      target.statement['statement_type'] !== APPROVAL_KEY_STATEMENT_TYPE ||
      target.statement['person_key'] !== K ||
      target.statement['approval_key'] !== e.statement['approval_key'] ||
      counterOf(target) >= counterOf(e)
    ) {
      errors.add('revocation_invalid')
      continue
    }
    if ((await authorize(e)) === undefined) {
      notAuthorized()
      continue
    }
    revocations.push(e)
  }
  const revoked = new Set<string>()
  for (const [thumb, current] of certified) {
    if (
      revocations.some(
        (r) => r.statement['approval_key'] === thumb && counterOf(r) > counterOf(current),
      )
    ) {
      revoked.add(thumb)
    }
  }

  // Step 5: freeze.
  const counted: string[] = []
  for (const e of mine(PERSON_FREEZE_TYPE)) {
    if ((await authorize(e)) === undefined) notAuthorized()
    else counted.push(e.hash)
  }
  const lifted = new Set<string>()
  for (const e of mine(PERSON_UNFREEZE_TYPE)) {
    if (forked) continue
    if (e.statement['recovery_key'] !== Q) {
      // One naming a replaced recovery key of the tenure lifts nothing now
      // but was sound when made, so it reports no code (§1.13.10 step 1).
      if (!chain.tenureRecovery.includes(e.statement['recovery_key'] as string)) {
        errors.add('recovery_signature_invalid')
      }
      continue
    }
    lifted.add(e.statement['freeze_hash'] as string)
  }
  const freezes = sortedUnique(counted.filter((hash) => !lifted.has(hash)))

  // A forked chain reads as frozen, so a fork never hides a freeze.
  return { certified, revoked, freezes, frozen: forked || freezes.length > 0, errors, authorize }
}

/** One certified approval key in the approval walk's output (§1.13.10). */
export interface ApprovalKeyReport {
  approval_key: P256Jwk
  approval_key_thumbprint: string
  approval_kind: 'secure-enclave' | 'passkey'
  approval_name: string | null
  may_approve: string[] | null
  origins: string[] | null
  rp_id: string | null
  statement_hash: string
  revoked: boolean
}

/** The approval walk's output for one chain (§1.13.10). */
export interface ApprovalChainOutcome {
  person_anchor: string
  person_anchored: boolean
  person_key: string
  person_head_hash: string
  person_forked: boolean
  /** Another chain also holds this chain's current key; consumers act on neither. */
  person_ambiguous: boolean
  person_frozen: boolean
  freezes: string[]
  approval_keys: ApprovalKeyReport[]
  errors: PersonWalkError[]
}

export interface EvaluateApprovalKeysOptions {
  /** Trusted anchors `A`: statement hashes of genesis person statements. */
  anchors?: readonly string[]
}

const APPROVAL_FAMILY = new Set<unknown>([
  APPROVAL_KEY_STATEMENT_TYPE,
  APPROVAL_KEY_REVOCATION_TYPE,
  PERSON_FREEZE_TYPE,
  PERSON_UNFREEZE_TYPE,
])

/**
 * The §1.13.10 approval walk: for each chain in `statements` (from the
 * trusted anchors when supplied), the approval keys its current person key
 * certified, which of them are revoked, and whether the chain is frozen.
 * Offline, deterministic, and never throws on malformed input.
 */
export async function evaluateApprovalKeys(
  statements: readonly unknown[],
  options: EvaluateApprovalKeysOptions = {},
): Promise<ApprovalChainOutcome[]> {
  const { entries, byHash } = await mergeEntries(statements.filter(isRecord))
  const { chains, linkErrors } = await buildChains(entries, options.anchors)
  const out: ApprovalChainOutcome[] = []
  for (const chain of [...chains].sort((a, b) => hashCompare(a.anchor, b.anchor))) {
    const state = await approvalState(chain, entries, byHash)
    const errors = new Set(state.errors)
    for (const e of entries) {
      const type = e.statement['statement_type']
      const personKey = e.statement['person_key']
      const prev = e.statement['prev']
      const inChain = typeof personKey === 'string' && chain.keys.includes(personKey)
      if (APPROVAL_FAMILY.has(type) && inChain) {
        for (const code of e.errors) errors.add(code)
      } else if (
        (type === PERSON_STATEMENT_TYPE || type === PERSON_ROTATION_TYPE) &&
        (inChain || (typeof prev === 'string' && chain.links.has(prev)))
      ) {
        for (const code of e.errors) errors.add(code)
        for (const code of linkErrors.get(e.hash) ?? []) errors.add(code)
      }
    }
    const approvalKeys: ApprovalKeyReport[] = [...state.certified.entries()]
      .sort(([a], [b]) => hashCompare(a, b))
      .map(([thumb, e]) => {
        const claims = decode(e.raws[0]).claims as unknown as ApprovalKeyStatementClaims
        return {
          approval_key: claims.approval_key,
          approval_key_thumbprint: thumb,
          approval_kind: claims.approval_kind,
          approval_name: claims.approval_name ?? null,
          may_approve: claims.may_approve ?? null,
          origins: claims.origins ?? null,
          rp_id: claims.rp_id ?? null,
          statement_hash: e.hash,
          revoked: state.revoked.has(thumb),
        }
      })
    out.push({
      person_anchor: chain.anchor,
      person_anchored: options.anchors !== undefined,
      person_key: chain.currentKey,
      person_head_hash: chain.headHash,
      person_forked: chain.forked,
      person_ambiguous: chains.filter((c) => c.keys.includes(chain.currentKey)).length > 1,
      person_frozen: state.frozen,
      freezes: state.freezes,
      approval_keys: approvalKeys,
      errors: sortedUnique(errors),
    })
  }
  return out
}

// ── Person walk (§1.13.7), continued ─────────────────────────────────

/**
 * The §1.13.7 person walk. Returns `null` when the §1.11.4 walk is
 * ambiguous or when no object in `statements` names the principal as its
 * `machine_key`. Offline, deterministic, and never throws on malformed
 * input: bad statements become error codes.
 */
export async function evaluatePerson(
  record: DelegatedRecord,
  genesis: DelegatedRecord | null,
  certificates: DelegationCertificate[],
  statements: readonly unknown[],
  options: EvaluatePersonOptions = {},
): Promise<PersonOutcome | null> {
  // Step 1: principal.
  const delegation = await evaluateDelegation(record, genesis, certificates, {
    ...(options.revokedKeys ? { revokedKeys: options.revokedKeys } : {}),
    ...(options.trustedTimeMs !== undefined ? { trustedTimeMs: options.trustedTimeMs } : {}),
    ...(options.scopeFacts ? { scopeFacts: options.scopeFacts } : {}),
  })
  if (delegation.delegation_ambiguous === true) return null
  const P = delegation.depth === 1 ? delegation.principal_key : record.creator_key
  if (typeof P !== 'string') return null
  const objects = statements.filter(isRecord)
  if (
    !objects.some((o) => {
      const key = decode(o).claims?.['machine_key']
      return isJwk(key) && key.x === P
    })
  )
    return null

  const trustedTimeValid =
    options.trustedTimeMs !== undefined &&
    Number.isSafeInteger(options.trustedTimeMs) &&
    options.trustedTimeMs >= 0
  const t = trustedTimeValid ? options.trustedTimeMs! : record.timestamp
  const timeBasis: PersonOutcome['time_basis'] =
    options.trustedTimeMs === undefined
      ? 'record_timestamp_claim'
      : trustedTimeValid
        ? 'trusted_verifier_time'
        : 'invalid_trusted_time'

  const { entries, byHash } = await mergeEntries(objects)

  // Step 2: chains.
  const { chains, linkErrors } = await buildChains(entries, options.anchors)
  const chainsOf = (key: string) => chains.filter((c) => c.keys.includes(key))
  // The approval walk's state per chain, computed when first needed.
  const states = new Map<Chain, Promise<ApprovalState>>()
  const stateOf = (chain: Chain): Promise<ApprovalState> => {
    let state = states.get(chain)
    if (state === undefined) {
      state = approvalState(chain, entries, byHash)
      states.set(chain, state)
    }
    return state
  }
  // §1.13.5: an off-log revocation with signer_key counts when the
  // approval walk authorizes its signer for the one chain whose current key
  // is its person_key (§1.13.10 step 3), and keeps counting after that key
  // is revoked. On a forked chain only the person key is authorized, and no
  // signer code is reported there.
  const signerVerdict = async (e: Entry): Promise<'authorized' | 'refused' | 'forked'> => {
    if (e.statement['signer_key'] === undefined) return 'authorized'
    const owning = chains.filter((c) => c.keys.includes(e.statement['person_key'] as string))
    if (owning.length !== 1 || owning[0]!.currentKey !== e.statement['person_key']) return 'refused'
    if (owning[0]!.forked) return 'forked'
    const state = await stateOf(owning[0]!)
    return (await state.authorize(e)) !== undefined ? 'authorized' : 'refused'
  }
  const signerAuthorized = async (e: Entry): Promise<boolean> =>
    (await signerVerdict(e)) === 'authorized'
  const retired = (key: string) => chainsOf(key).some((c) => c.currentKey !== key)

  // Off-log revocation validity (§1.13.5 1): reference resolves, is a valid
  // machine statement with the same keys, and has a lower counter.
  const revocationValid = (e: Entry): boolean => {
    if (e.errors.length > 0) return false
    const rev = e.statement as unknown as RevocationView
    const target = byHash.get(rev.machine_statement_hash)
    if (target === undefined || target.errors.length > 0) return false
    const ms = target.statement as unknown as MachineView
    return (
      target.statement['statement_type'] === MACHINE_STATEMENT_TYPE &&
      ms.person_key === rev.person_key &&
      ms.machine_key === rev.machine_key &&
      ms.counter < rev.counter
    )
  }

  // Step 3: machine statements naming P, grouped.
  const anchored = options.anchors !== undefined
  const machineEntries = entries.filter(
    (e) =>
      e.errors.length === 0 &&
      e.statement['statement_type'] === MACHINE_STATEMENT_TYPE &&
      e.statement['machine_key'] === P,
  )
  interface Group {
    chain: Chain | null
    key: string
    members: Entry[]
  }
  const groups = new Map<string, Group>()
  const contestedEntries: Entry[] = []
  for (const e of machineEntries) {
    const personKey = e.statement['person_key'] as string
    const owning = chainsOf(personKey)
    if (owning.length > 1) {
      contestedEntries.push(e)
      continue
    }
    let id: string
    let chain: Chain | null
    if (owning.length > 0) {
      chain = owning[0]!
      id = `chain:${chain.anchor}`
    } else {
      if (anchored) continue
      chain = null
      id = `key:${personKey}`
    }
    const group = groups.get(id) ?? {
      chain,
      key: chain ? chain.currentKey : personKey,
      members: [],
    }
    group.members.push(e)
    groups.set(id, group)
  }

  const chosen: Entry[] = []
  const forked: Entry[] = []
  const groupForks = new Set<string>()
  const supersededPicks: { entry: Entry; chain: Chain }[] = []
  for (const [id, group] of [...groups.entries()].sort(([a], [b]) => hashCompare(a, b))) {
    const current = group.members.filter((e) => e.statement['person_key'] === group.key)
    const superseded = group.members.filter((e) => e.statement['person_key'] !== group.key)
    if (current.length > 0) {
      const counterOf = (e: Entry) => e.statement['counter'] as number
      let counter: number
      if (trustedTimeValid) {
        const inForce = current.filter((e) => {
          const w = windowOf(e.statement as unknown as MachineView)
          if (!(w.from <= t && t < w.to)) return false
          return !current.some(
            (o) =>
              counterOf(o) > counterOf(e) &&
              windowOf(o.statement as unknown as MachineView).from <= t,
          )
        })
        const pool = inForce.length > 0 ? inForce : current
        counter = Math.max(...pool.map(counterOf))
      } else {
        counter = Math.max(...current.map(counterOf))
      }
      const atCounter = current
        .filter((e) => counterOf(e) === counter)
        .sort((a, b) => hashCompare(a.hash, b.hash))
      const distinct = [...new Map(atCounter.map((e) => [e.hash, e])).values()]
      if (distinct.length > 1) {
        groupForks.add(id)
        forked.push(...distinct)
      } else {
        chosen.push(distinct[0]!)
      }
    } else if (superseded.length > 0 && group.chain !== null) {
      const chain = group.chain
      const rank = (e: Entry) => chain.keys.indexOf(e.statement['person_key'] as string)
      const pick = [...superseded].sort(
        (a, b) =>
          rank(b) - rank(a) ||
          (b.statement['counter'] as number) - (a.statement['counter'] as number) ||
          hashCompare(a.hash, b.hash),
      )[0]!
      supersededPicks.push({ entry: pick, chain })
    }
  }

  const anchorOf = (personKey: string): string | null => {
    const owning = chainsOf(personKey)
    return owning.length === 1 ? owning[0]!.anchor : null
  }
  const toCandidate = (e: Entry): PersonCandidate => ({
    machine_statement_hash: e.hash,
    person_key: e.statement['person_key'] as string,
    person_anchor: anchorOf(e.statement['person_key'] as string),
  })

  let reported: Entry | null = null
  let reportedChain: Chain | null = null
  let rotated = false
  let ambiguous = false
  let candidates: PersonCandidate[] | undefined
  const inForkedChain = (e: Entry) =>
    chainsOf(e.statement['person_key'] as string).some((c) => c.forked)
  if (chosen.length + forked.length + contestedEntries.length > 0) {
    if (
      chosen.length === 1 &&
      forked.length === 0 &&
      contestedEntries.length === 0 &&
      !inForkedChain(chosen[0]!)
    ) {
      reported = chosen[0]!
      const owning = chainsOf(reported.statement['person_key'] as string)
      reportedChain = owning[0] ?? null
    } else {
      ambiguous = true
      candidates = [...chosen, ...forked, ...contestedEntries].map(toCandidate)
    }
  } else if (supersededPicks.length === 1) {
    reported = supersededPicks[0]!.entry
    reportedChain = supersededPicks[0]!.chain
    rotated = true
  } else if (supersededPicks.length > 1) {
    ambiguous = true
    candidates = supersededPicks.map((p) => toCandidate(p.entry))
  }
  if (candidates) {
    candidates = [...new Map(candidates.map((c) => [c.machine_statement_hash, c])).values()].sort(
      (a, b) => hashCompare(a.machine_statement_hash, b.machine_statement_hash),
    )
  }

  // Step 6: revocation.
  // A log index that is not a non-negative safe integer counts as not
  // supplied, so bad input can only make an answer unordered, never "after".
  const isIndex = (v: unknown): v is number =>
    typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
  const rIndex = isIndex(options.recordLogIndex) ? options.recordLogIndex : undefined
  const logRevocations = (options.revocations ?? []).filter(
    (r) => isRecord(r) && typeof r.revoked_key === 'string' && canonicalKey(r.revoked_key) === P,
  )
  const accepted = logRevocations
    .filter((r) => r.status === 'accepted')
    .sort(
      (a, b) =>
        (isIndex(a.log_index) ? a.log_index : Infinity) -
          (isIndex(b.log_index) ? b.log_index : Infinity) ||
        hashCompare(String(a.revocation_reason), String(b.revocation_reason)),
    )
  const unresolved = logRevocations.filter((r) => r.status === 'unresolved')
  const ordered = (r: PersonRevocationEvidence) => rIndex !== undefined && isIndex(r.log_index)
  const offLog: Entry[] = []
  if (reported !== null) {
    const ms = reported.statement as unknown as MachineView
    for (const e of entries) {
      if (e.statement['statement_type'] !== MACHINE_REVOCATION_TYPE) continue
      if (!revocationValid(e)) continue
      const rev = e.statement as unknown as RevocationView
      // §1.13.3: a rotation retires the off-log revocations its key signed.
      if (retired(rev.person_key)) continue
      if (!(await signerAuthorized(e))) continue
      if (
        rev.person_key === ms.person_key &&
        rev.machine_key === ms.machine_key &&
        rev.counter > ms.counter
      ) {
        offLog.push(e)
      }
    }
  }
  let machineRevoked: boolean | null = false
  let revocationOrdered: boolean | null = null
  let revocationReason: string | null = null
  const acceptedBefore = accepted.filter((r) => ordered(r) && r.log_index < rIndex!)
  const acceptedUnordered = accepted.filter((r) => !ordered(r))
  if (acceptedBefore.length > 0) {
    machineRevoked = true
    revocationOrdered = true
    revocationReason = acceptedBefore[0]!.revocation_reason
  } else if (acceptedUnordered.length > 0) {
    machineRevoked = true
    revocationOrdered = false
    revocationReason = acceptedUnordered[0]!.revocation_reason
  } else if (offLog.length > 0) {
    machineRevoked = true
    revocationOrdered = false
    const top = [...offLog].sort(
      (a, b) =>
        (b.statement['counter'] as number) - (a.statement['counter'] as number) ||
        hashCompare(a.hash, b.hash),
    )[0]!
    revocationReason = top.statement['revocation_reason'] as string
  } else if (unresolved.some((r) => !ordered(r) || r.log_index < rIndex!)) {
    machineRevoked = null
    revocationOrdered = false
  } else if (accepted.length > 0) {
    machineRevoked = false
    revocationOrdered = true
  }

  // Errors (§1.13.7 table scope).
  const errors = new Set<PersonWalkError>()
  const namingP = entries.filter((e) => e.statement['machine_key'] === P)
  const relatedPersonKeys = new Set(
    namingP.map((e) => e.statement['person_key']).filter((k): k is string => typeof k === 'string'),
  )
  for (const e of namingP) {
    for (const code of e.errors) errors.add(code)
    if (e.errors.length === 0 && e.statement['statement_type'] === MACHINE_REVOCATION_TYPE) {
      if (!revocationValid(e)) errors.add('revocation_invalid')
      else if (
        !retired(e.statement['person_key'] as string) &&
        (await signerVerdict(e)) === 'refused'
      ) {
        errors.add('signer_not_authorized')
      }
    }
  }
  for (const e of entries) {
    const type = e.statement['statement_type']
    if (type !== PERSON_STATEMENT_TYPE && type !== PERSON_ROTATION_TYPE) continue
    const prev = e.statement['prev']
    const inScope =
      relatedPersonKeys.has(e.statement['person_key'] as string) ||
      (typeof prev === 'string' &&
        chains.some((c) => c.links.has(prev) && c.keys.some((k) => relatedPersonKeys.has(k))))
    if (!inScope) continue
    for (const code of e.errors) errors.add(code)
    for (const code of linkErrors.get(e.hash) ?? []) errors.add(code)
  }
  if (groupForks.size > 0) errors.add('machine_statement_fork')
  if (
    anchored &&
    machineEntries.length > 0 &&
    !machineEntries.some((e) => chainsOf(e.statement['person_key'] as string).length > 0)
  ) {
    errors.add('anchor_not_resolved')
  }

  const outcome: PersonOutcome = {
    machine_key: P,
    machine_name: null,
    machine_statement_hash: null,
    in_window: null,
    time_basis: null,
    time_trusted: null,
    scope_attenuation_ok: null,
    machine_revoked: machineRevoked,
    revocation_ordered: revocationOrdered,
    revocation_reason: machineRevoked === true ? revocationReason : null,
    person_key: null,
    person_anchor: null,
    person_anchored: false,
    person_head_hash: null,
    recovery_key: null,
    person_rotated: false,
    successor_key: null,
    person_frozen: false,
    person_ambiguous: ambiguous,
    errors: sortedUnique(errors),
  }
  if (candidates) outcome.candidates = candidates

  if (reported !== null) {
    const ms = reported.statement as unknown as MachineView
    const w = windowOf(ms)
    outcome.machine_name = ms.machine_name
    outcome.machine_statement_hash = reported.hash
    outcome.in_window = w.from <= t && t < w.to
    outcome.time_basis = timeBasis
    outcome.time_trusted = trustedTimeValid
    // Step 5: attenuation.
    if (delegation.depth === 1 && !scopeIsEmpty(ms.scope)) {
      const cert = certificates.find((c) => {
        try {
          return delegationCertHash(c) === delegation.cert_hash
        } catch {
          return false
        }
      })
      outcome.scope_attenuation_ok = cert ? scopeWithin(cert.scope, ms.scope) : false
    }
    outcome.person_key = ms.person_key
    if (reportedChain !== null) {
      outcome.person_anchor = reportedChain.anchor
      outcome.person_anchored = anchored
      outcome.person_head_hash = reportedChain.headHash
      outcome.recovery_key = reportedChain.currentRecovery
      outcome.person_frozen = (await stateOf(reportedChain)).frozen
    }
    if (rotated && reportedChain !== null) {
      outcome.person_rotated = true
      outcome.successor_key = reportedChain.currentKey
    }
  }
  return outcome
}
