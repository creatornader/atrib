// SPDX-License-Identifier: Apache-2.0

/**
 * Person and machine statements per spec §1.13 (D193, D194).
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
 * This module holds the statement primitives (decoding, signing, hash,
 * standalone validity, the scope "within" check), the commit-then-reveal
 * join code (§1.13.6), and the person walk (§1.13.7). Every output of the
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

ed.hashes.sha512 = sha512
ed.hashes.sha512Async = (m) => Promise.resolve(sha512(m))

const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

export const PERSON_STATEMENT_TYPE = 'atrib/person-statement/v1'
export const PERSON_ROTATION_TYPE = 'atrib/person-rotation/v1'
export const MACHINE_STATEMENT_TYPE = 'atrib/machine-statement/v1'
export const MACHINE_REVOCATION_TYPE = 'atrib/machine-revocation/v1'

/** The JWS `typ` header value each statement type carries (§1.13.1). */
export const STATEMENT_TYP: Readonly<Record<string, string>> = {
  [PERSON_STATEMENT_TYPE]: 'atrib-person-statement+json',
  [PERSON_ROTATION_TYPE]: 'atrib-person-rotation+json',
  [MACHINE_STATEMENT_TYPE]: 'atrib-machine-statement+json',
  [MACHINE_REVOCATION_TYPE]: 'atrib-machine-revocation+json',
}

/** The RFC 9864 fully specified JOSE algorithm identifier. */
export const STATEMENT_ALG = 'Ed25519'

/** An Ed25519 public key as a JWK (RFC 7517, RFC 8037), with no other members. */
export interface Ed25519Jwk {
  crv: 'Ed25519'
  kty: 'OKP'
  x: string
}

/** One entry of a JWS General JSON Serialization `signatures` array. */
export interface StatementSignature {
  protected: string
  signature: string
}

/** A statement: a JWS in the General JSON Serialization (RFC 7515 §7.2.1). */
export interface Statement {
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
  statement_type: typeof MACHINE_REVOCATION_TYPE
}

export type StatementClaims =
  PersonStatementClaims | PersonRotationClaims | MachineStatementClaims | MachineRevocationClaims

/** Error codes from the §1.13.7 table. */
export type PersonWalkError =
  | 'anchor_not_resolved'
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
  | 'statement_malformed'
  | 'statement_type_unknown'
  | 'successor_signature_invalid'
  | 'unknown_field'
  | 'window_invalid'

/**
 * Signer roles in the fixed order of the `signatures` array (§1.13.1).
 * `recovery` is the recovery key the statement names on a genesis, and
 * the recovery key in force at `prev` otherwise, which only the walk knows.
 */
type Role = 'person_key' | 'machine_key' | 'recovery' | 'successor_key' | 'successor_recovery_key'

const ROLES: Record<string, readonly Role[]> = {
  [PERSON_STATEMENT_TYPE]: ['person_key', 'recovery'],
  [PERSON_ROTATION_TYPE]: ['person_key', 'recovery', 'successor_key', 'successor_recovery_key'],
  [MACHINE_STATEMENT_TYPE]: ['person_key', 'machine_key'],
  [MACHINE_REVOCATION_TYPE]: ['person_key'],
}

const ROLE_ERROR: Record<Role, PersonWalkError> = {
  person_key: 'signature_invalid',
  machine_key: 'machine_signature_invalid',
  recovery: 'recovery_signature_invalid',
  successor_key: 'successor_signature_invalid',
  successor_recovery_key: 'successor_signature_invalid',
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
const HASH_FIELDS = ['prev', 'machine_statement_hash']
const MACHINE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/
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

interface Decoded {
  /** The envelope has exactly `payload` and `signatures`, each well formed. */
  envelopeOk: boolean
  payloadB64: string | null
  /** Exact payload bytes, or null when not canonical base64url. */
  payloadBytes: Uint8Array | null
  claims: Record<string, unknown> | null
  entries: DecodedEntry[]
}

function decode(statement: unknown): Decoded {
  const out: Decoded = {
    envelopeOk: false,
    payloadB64: null,
    payloadBytes: null,
    claims: null,
    entries: [],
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
  let entriesOk = Array.isArray(signatures) && signatures.length > 0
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
  const keys = Object.keys(statement).sort()
  out.envelopeOk =
    keys.length === 2 &&
    keys[0] === 'payload' &&
    keys[1] === 'signatures' &&
    typeof payload === 'string' &&
    entriesOk
  return out
}

/**
 * The claims of a statement with each JWK key replaced by its `x` (the
 * §1.4.1 form records use) and `nbf` / `exp` converted to milliseconds as
 * `not_before` / `not_after`. Lenient: values that do not have the right
 * shape pass through unchanged, and an undecodable statement gives `{}`.
 * Validity is `statementErrors`'s job; the walk reads this view.
 */
export function statementView(statement: unknown): Record<string, unknown> {
  const claims = decode(statement).claims
  if (claims === null) return {}
  const view: Record<string, unknown> = { ...claims }
  for (const field of KEY_FIELDS) {
    if (isJwk(view[field])) view[field] = (view[field] as Ed25519Jwk).x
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
 * then machine key for a machine statement; person key for a revocation.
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
 * rotation's recovery signature, and an off-log revocation's reference,
 * depend on other statements and are checked by the walk. Never throws.
 */
export async function statementErrors(statement: unknown): Promise<PersonWalkError[]> {
  const d = decode(statement)
  if (!d.envelopeOk) return ['statement_malformed']
  // Headers: exactly alg, kid, typ; alg is Ed25519; one typ for every entry.
  const headerTypes = new Set<unknown>()
  for (const entry of d.entries) {
    const h = entry.header
    if (h === null) return ['statement_malformed']
    const hk = Object.keys(h).sort()
    if (hk.length !== 3 || hk[0] !== 'alg' || hk[1] !== 'kid' || hk[2] !== 'typ') {
      return ['statement_malformed']
    }
    if (
      h['alg'] !== STATEMENT_ALG ||
      typeof h['kid'] !== 'string' ||
      typeof h['typ'] !== 'string'
    ) {
      return ['statement_malformed']
    }
    headerTypes.add(h['typ'])
  }
  if (headerTypes.size !== 1) return ['statement_malformed']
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
  if (!headerTypes.has(STATEMENT_TYP[type as string])) return ['statement_malformed']
  const roles = ROLES[type as string]!
  if (d.entries.length !== roles.length) return ['statement_malformed']

  const errors: PersonWalkError[] = []
  const allowed = new Set([...spec.required, ...spec.optional])
  if (Object.keys(claims).some((field) => !allowed.has(field))) errors.push('unknown_field')

  let malformed = spec.required.some((field) => claims[field] === undefined)
  for (const field of KEY_FIELDS) {
    if (allowed.has(field) && claims[field] !== undefined && !isJwk(claims[field])) {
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
  if (type === MACHINE_STATEMENT_TYPE) {
    if (typeof claims['machine_name'] !== 'string') malformed = true
    if (!isSeconds(claims['exp'])) malformed = true
    if (claims['nbf'] !== undefined && !isSeconds(claims['nbf'])) malformed = true
    if (claims['scope'] !== undefined && !isRecord(claims['scope'])) malformed = true
  }
  if (
    type === MACHINE_REVOCATION_TYPE &&
    claims['revocation_reason'] !== 'retirement' &&
    claims['revocation_reason'] !== 'compromise'
  ) {
    malformed = true
  }
  if (malformed) return sortedUnique([...errors, 'statement_malformed'])

  const counter = claims['counter']
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0) {
    errors.push('counter_invalid')
  } else if (type === PERSON_STATEMENT_TYPE && claims['prev'] === undefined && counter !== 0) {
    errors.push('counter_invalid')
  }

  const v = statementView(statement) as Record<string, string>
  const keyOf = (role: Role): string | undefined =>
    role === 'recovery'
      ? type === PERSON_STATEMENT_TYPE && claims['prev'] === undefined
        ? v['recovery_key']
        : undefined
      : v[role]
  for (let i = 0; i < roles.length; i++) {
    const role = roles[i]!
    const x = keyOf(role)
    if (x === undefined) continue // checked by the walk
    if (!(await entryVerifies(d, i, x))) errors.push(ROLE_ERROR[role])
  }

  if (type === PERSON_STATEMENT_TYPE) {
    if (v['recovery_key'] === v['person_key']) errors.push('self_statement')
  } else if (type === PERSON_ROTATION_TYPE) {
    const keys = [v['person_key'], v['successor_key'], v['successor_recovery_key']]
    if (new Set(keys).size !== keys.length) errors.push('self_statement')
  } else if (type === MACHINE_STATEMENT_TYPE) {
    if (v['machine_key'] === v['person_key']) errors.push('self_statement')
    if (!MACHINE_NAME_RE.test(v['machine_name']!)) errors.push('machine_name_invalid')
    const notBefore = (claims['nbf'] as number | undefined) ?? 0
    if (notBefore >= (claims['exp'] as number)) errors.push('window_invalid')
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
      } else {
        const recovery = st['recovery_key'] as string
        if (!chain.recoveryKeys.includes(recovery)) chain.recoveryKeys.push(recovery)
        chain.currentRecovery = recovery
      }
      chain.headHash = link.hash
      headCounter = st['counter'] as number
    }
    chains.push(chain)
  }
  return { chains, linkErrors }
}

function hashCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function windowOf(st: MachineView): { from: number; to: number } {
  return { from: st.not_before ?? 0, to: st.not_after }
}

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

  // One entry per statement: objects with one statement hash (the same
  // claims, from two sources or with different signature entries) are one
  // statement, valid iff one of them is valid. Validate before merging, and
  // keep every valid copy, so a copy with a broken signature cannot hide a
  // valid one: the walk checks recovery entries against each kept copy.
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

  // Step 2: chains.
  const { chains, linkErrors } = await buildChains(entries, options.anchors)
  const chainsOf = (key: string) => chains.filter((c) => c.keys.includes(key))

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
    (r) => isRecord(r) && r.revoked_key === P,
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
      if (chainsOf(rev.person_key).some((c) => c.currentKey !== rev.person_key)) continue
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
    if (
      e.errors.length === 0 &&
      e.statement['statement_type'] === MACHINE_REVOCATION_TYPE &&
      !revocationValid(e)
    ) {
      errors.add('revocation_invalid')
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
    }
    if (rotated && reportedChain !== null) {
      outcome.person_rotated = true
      outcome.successor_key = reportedChain.currentKey
    }
  }
  return outcome
}
