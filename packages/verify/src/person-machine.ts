// SPDX-License-Identifier: Apache-2.0

/**
 * Person and machine statements per spec §1.13 (D193).
 *
 * A person key certifies machine keys through machine statements that the
 * machine key co-signs; each machine key is then a depth-0 §1.11 principal
 * for its run keys. The person's chain starts at a genesis person
 * statement (the anchor) and links each later person statement and person
 * rotation to the one before it by hash, with a co-signature from the
 * recovery key in force.
 *
 * This module holds the statement primitives (signing input, hash,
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

export const PERSON_STATEMENT_TYPE = 'atrib/person-statement/v1'
export const PERSON_ROTATION_TYPE = 'atrib/person-rotation/v1'
export const MACHINE_STATEMENT_TYPE = 'atrib/machine-statement/v1'
export const MACHINE_REVOCATION_TYPE = 'atrib/machine-revocation/v1'

export interface PersonStatement {
  counter: number
  person_key: string
  prev?: string
  recovery_key: string
  recovery_signature: string
  signature: string
  statement_type: typeof PERSON_STATEMENT_TYPE
}

export interface PersonRotation {
  counter: number
  person_key: string
  prev: string
  recovery_signature: string
  signature: string
  statement_type: typeof PERSON_ROTATION_TYPE
  successor_key: string
  successor_recovery_key: string
  successor_recovery_signature: string
  successor_signature: string
}

export interface MachineStatement {
  counter: number
  machine_key: string
  machine_name: string
  machine_signature: string
  not_after: number
  not_before?: number
  person_key: string
  scope?: DelegationScope
  signature: string
  statement_type: typeof MACHINE_STATEMENT_TYPE
}

export interface MachineRevocation {
  counter: number
  machine_key: string
  machine_statement_hash: string
  person_key: string
  revocation_reason: 'retirement' | 'compromise'
  signature: string
  statement_type: typeof MACHINE_REVOCATION_TYPE
}

export type PersonMachineStatement =
  PersonStatement | PersonRotation | MachineStatement | MachineRevocation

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

const SIGNATURE_FIELDS = [
  'machine_signature',
  'recovery_signature',
  'signature',
  'successor_recovery_signature',
  'successor_signature',
] as const

interface FieldSpec {
  required: readonly string[]
  optional: readonly string[]
}

const FIELDS: Record<string, FieldSpec> = {
  [PERSON_STATEMENT_TYPE]: {
    required: [
      'counter',
      'person_key',
      'recovery_key',
      'recovery_signature',
      'signature',
      'statement_type',
    ],
    optional: ['prev'],
  },
  [PERSON_ROTATION_TYPE]: {
    required: [
      'counter',
      'person_key',
      'prev',
      'recovery_signature',
      'signature',
      'statement_type',
      'successor_key',
      'successor_recovery_key',
      'successor_recovery_signature',
      'successor_signature',
    ],
    optional: [],
  },
  [MACHINE_STATEMENT_TYPE]: {
    required: [
      'counter',
      'machine_key',
      'machine_name',
      'machine_signature',
      'not_after',
      'person_key',
      'signature',
      'statement_type',
    ],
    optional: ['not_before', 'scope'],
  },
  [MACHINE_REVOCATION_TYPE]: {
    required: [
      'counter',
      'machine_key',
      'machine_statement_hash',
      'person_key',
      'revocation_reason',
      'signature',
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isKey(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return false
  try {
    // Canonical encoding only: the two unused trailing bits must be zero, so
    // that one key has one string and key comparisons can be by string.
    const bytes = base64urlDecode(value)
    return bytes.length === 32 && base64urlEncode(bytes) === value
  } catch {
    return false
  }
}

function isSignature(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{86}$/.test(value)) return false
  try {
    return base64urlDecode(value).length === 64
  } catch {
    return false
  }
}

function isTime(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** Signing input (§1.13.1): UTF-8(JCS(statement with every signature field omitted)). */
export function statementSigningInput(statement: object): Uint8Array {
  const unsigned: Record<string, unknown> = { ...(statement as Record<string, unknown>) }
  for (const field of SIGNATURE_FIELDS) delete unsigned[field]
  const json = canonicalize(unsigned)
  if (json === undefined) throw new Error('atrib: statement canonicalization produced undefined')
  return encoder.encode(json)
}

/** Statement hash (§1.13.1): "sha256:" + hex(SHA-256(UTF-8(JCS(full signed statement)))). */
export function statementHash(statement: object): string {
  const json = canonicalize(statement)
  if (json === undefined) throw new Error('atrib: statement canonicalization produced undefined')
  return `sha256:${hexEncode(sha256(encoder.encode(json)))}`
}

function safeHash(statement: unknown): string {
  try {
    return statementHash(statement as object)
  } catch {
    return ''
  }
}

/** Sign a statement's signing input with a 32-byte seed; returns the b64u signature. */
export async function signStatementInput(statement: object, seed: Uint8Array): Promise<string> {
  return base64urlEncode(await ed.signAsync(statementSigningInput(statement), seed))
}

async function signatureVerifies(
  signature: unknown,
  statement: object,
  key: unknown,
): Promise<boolean> {
  if (!isSignature(signature) || !isKey(key)) return false
  try {
    return await ed.verifyAsync(
      base64urlDecode(signature),
      statementSigningInput(statement),
      base64urlDecode(key),
    )
  } catch {
    return false
  }
}

function sortedUnique<T extends string>(codes: Iterable<T>): T[] {
  return [...new Set(codes)].sort()
}

/**
 * Standalone validity errors for one statement (empty = valid). Checks the
 * type, the field set, field shapes, the key-distinctness rules, counters,
 * names, windows, and every signature whose key the statement itself names.
 * A later person statement's or rotation's `recovery_signature`, and an
 * off-log revocation's reference, depend on other statements and are
 * checked by the walk. Never throws.
 */
export async function statementErrors(statement: unknown): Promise<PersonWalkError[]> {
  if (!isRecord(statement)) return ['statement_malformed']
  const type = statement['statement_type']
  const spec = typeof type === 'string' && Object.hasOwn(FIELDS, type) ? FIELDS[type] : undefined
  if (spec === undefined) return ['statement_type_unknown']

  const errors: PersonWalkError[] = []
  const allowed = new Set([...spec.required, ...spec.optional])
  if (Object.keys(statement).some((field) => !allowed.has(field))) errors.push('unknown_field')

  let malformed = spec.required.some((field) => statement[field] === undefined)
  for (const field of KEY_FIELDS) {
    if (allowed.has(field) && statement[field] !== undefined && !isKey(statement[field])) {
      malformed = true
    }
  }
  for (const field of HASH_FIELDS) {
    const value = statement[field]
    if (
      allowed.has(field) &&
      value !== undefined &&
      !(typeof value === 'string' && HASH_RE.test(value))
    ) {
      malformed = true
    }
  }
  for (const field of SIGNATURE_FIELDS) {
    if (
      allowed.has(field) &&
      statement[field] !== undefined &&
      typeof statement[field] !== 'string'
    ) {
      malformed = true
    }
  }
  if (type === MACHINE_STATEMENT_TYPE) {
    if (typeof statement['machine_name'] !== 'string') malformed = true
    if (!isTime(statement['not_after'])) malformed = true
    if (statement['not_before'] !== undefined && !isTime(statement['not_before'])) malformed = true
    if (statement['scope'] !== undefined && !isRecord(statement['scope'])) malformed = true
  }
  if (
    type === MACHINE_REVOCATION_TYPE &&
    statement['revocation_reason'] !== 'retirement' &&
    statement['revocation_reason'] !== 'compromise'
  ) {
    malformed = true
  }
  if (malformed) return sortedUnique([...errors, 'statement_malformed'])

  const counter = statement['counter']
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0) {
    errors.push('counter_invalid')
  } else if (type === PERSON_STATEMENT_TYPE && statement['prev'] === undefined && counter !== 0) {
    errors.push('counter_invalid')
  }

  const s = statement as Record<string, string>
  if (type === PERSON_STATEMENT_TYPE) {
    if (s['recovery_key'] === s['person_key']) errors.push('self_statement')
    if (!(await signatureVerifies(s['signature'], statement, s['person_key']))) {
      errors.push('signature_invalid')
    }
    if (
      statement['prev'] === undefined &&
      !(await signatureVerifies(s['recovery_signature'], statement, s['recovery_key']))
    ) {
      errors.push('recovery_signature_invalid')
    }
  } else if (type === PERSON_ROTATION_TYPE) {
    const keys = [s['person_key'], s['successor_key'], s['successor_recovery_key']]
    if (new Set(keys).size !== keys.length) errors.push('self_statement')
    if (!(await signatureVerifies(s['signature'], statement, s['person_key']))) {
      errors.push('signature_invalid')
    }
    if (
      !(await signatureVerifies(s['successor_signature'], statement, s['successor_key'])) ||
      !(await signatureVerifies(
        s['successor_recovery_signature'],
        statement,
        s['successor_recovery_key'],
      ))
    ) {
      errors.push('successor_signature_invalid')
    }
  } else if (type === MACHINE_STATEMENT_TYPE) {
    if (s['machine_key'] === s['person_key']) errors.push('self_statement')
    if (!MACHINE_NAME_RE.test(s['machine_name']!)) errors.push('machine_name_invalid')
    const notBefore = (statement['not_before'] as number | undefined) ?? 0
    if (notBefore >= (statement['not_after'] as number)) errors.push('window_invalid')
    if (!(await signatureVerifies(s['signature'], statement, s['person_key']))) {
      errors.push('signature_invalid')
    }
    if (!(await signatureVerifies(s['machine_signature'], statement, s['machine_key']))) {
      errors.push('machine_signature_invalid')
    }
  } else {
    if (!(await signatureVerifies(s['signature'], statement, s['person_key']))) {
      errors.push('signature_invalid')
    }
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
  machine_key: string
  machine_name: string
  person_key: string
  scope?: DelegationScope
  not_before?: number
  not_after?: number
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
 * Step 5, the joining machine's check before it adds `machine_signature`:
 * keys and name equal the request's, and scope and window no broader,
 * earlier or later than the request's when it carries them.
 */
export function machineStatementMatchesJoin(
  statement: Omit<MachineStatement, 'machine_signature'> & { machine_signature?: string },
  request: JoinRequest,
): boolean {
  if (statement.machine_key !== request.machine_key) return false
  if (statement.machine_name !== request.machine_name) return false
  if (statement.person_key !== request.person_key) return false
  if (
    !scopeIsEmpty(request.scope) &&
    (scopeIsEmpty(statement.scope) || !scopeWithin(statement.scope, request.scope))
  ) {
    return false
  }
  if (request.not_before !== undefined && (statement.not_before ?? 0) < request.not_before) {
    return false
  }
  if (request.not_after !== undefined && statement.not_after > request.not_after) return false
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
  statement: Record<string, unknown>
  hash: string
  errors: PersonWalkError[]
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
    const g = genesis.statement as unknown as PersonStatement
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
        if (!(await signatureVerifies(st['recovery_signature'], st, chain.currentRecovery))) {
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

function windowOf(st: MachineStatement): { from: number; to: number } {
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
  if (!objects.some((o) => o['machine_key'] === P)) return null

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

  // One entry per statement: a statement that arrives twice (two sources
  // merged) is the same statement, not a fork or a second chain.
  const entries: Entry[] = []
  const byHash = new Map<string, Entry>()
  for (const statement of objects) {
    const hash = safeHash(statement)
    if (hash !== '' && byHash.has(hash)) continue
    const entry = { statement, hash, errors: await statementErrors(statement) }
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
    const rev = e.statement as unknown as MachineRevocation
    const target = byHash.get(rev.machine_statement_hash)
    if (target === undefined || target.errors.length > 0) return false
    const ms = target.statement as unknown as MachineStatement
    return (
      ms.statement_type === MACHINE_STATEMENT_TYPE &&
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
          const w = windowOf(e.statement as unknown as MachineStatement)
          if (!(w.from <= t && t <= w.to)) return false
          return !current.some(
            (o) =>
              counterOf(o) > counterOf(e) &&
              windowOf(o.statement as unknown as MachineStatement).from <= t,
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
    const ms = reported.statement as unknown as MachineStatement
    for (const e of entries) {
      if (e.statement['statement_type'] !== MACHINE_REVOCATION_TYPE) continue
      if (!revocationValid(e)) continue
      const rev = e.statement as unknown as MachineRevocation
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
    const ms = reported.statement as unknown as MachineStatement
    const w = windowOf(ms)
    outcome.machine_name = ms.machine_name
    outcome.machine_statement_hash = reported.hash
    outcome.in_window = w.from <= t && t <= w.to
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
