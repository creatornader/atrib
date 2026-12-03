// SPDX-License-Identifier: Apache-2.0

/**
 * Person-key signer client (§1.13.11, D196).
 *
 * A tool that needs a person-key signature, such as a relay passing a
 * machine's join to the person's holder, asks the holder over a Unix socket
 * instead of reading the person key. The holder (an app that asks the person
 * for a press) keeps the key; this client checks every answer against the
 * pinned person key before it returns it. It reuses the framing of the D190
 * record signer, one newline-terminated JSON request per connection answered
 * by one newline-terminated JSON response, on its own setting:
 *
 *   join-commit     {"v":1,"op":"join-commit","commitment":"sha256:<hex>"}
 *                   -> {"v":1,"ok":true,"holder_nonce":"<b64u 32 bytes>"}
 *   join-reveal     {"v":1,"op":"join-reveal","commitment":...,"join_request":J,"machine_nonce":"<b64u>"}
 *                   -> {"v":1,"ok":true,"statement":{machine statement with the person's entry}}
 *   sign-statement  {"v":1,"op":"sign-statement","payload":"<b64u of the JCS claims>"}
 *                   -> {"v":1,"ok":true,"statement":{the statement with the person's entry}}
 *   refusal         {"v":1,"ok":false,"error":"<reason>"}
 *
 * The holder signs only machine statements, after the §1.13.6 join, and
 * revocations the person key signs alone: machine revocations and
 * approval-key revocations without `signer_key`. Never a person statement,
 * rotation, approval-key statement, freeze or unfreeze, a record or other
 * bytes.
 *
 * Configuration comes from the environment through `personSignerFromEnv`:
 *
 *   ATRIB_PERSON_SIGNER_SOCK        socket path.
 *   ATRIB_PERSON_SIGNER_PUBKEY      pinned person key `x` (base64url). Required.
 *   ATRIB_PERSON_SIGNER_TIMEOUT_MS  bound on one request, the person's press
 *                                   included. Default 120000.
 */

import { connect } from 'node:net'
import { lstatSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import * as ed from '@noble/ed25519'
import canonicalize from 'canonicalize'
import { base64urlDecode, base64urlEncode } from '@atrib/mcp'
import {
  APPROVAL_KEY_REVOCATION_TYPE,
  MACHINE_REVOCATION_TYPE,
  MACHINE_STATEMENT_TYPE,
  STATEMENT_ALG,
  STATEMENT_TYP,
  joinCommitment,
  jwkThumbprint,
  machineStatementMatchesJoin,
  statementErrors,
  type ApprovalKeyRevocationClaims,
  type JoinRequest,
  type MachineRevocationClaims,
  type MachineStatementClaims,
  type Statement,
} from './person-machine.js'

export const ATRIB_PERSON_SIGNER_SOCK_ENV = 'ATRIB_PERSON_SIGNER_SOCK'
export const ATRIB_PERSON_SIGNER_PUBKEY_ENV = 'ATRIB_PERSON_SIGNER_PUBKEY'
export const ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV = 'ATRIB_PERSON_SIGNER_TIMEOUT_MS'

const DEFAULT_TIMEOUT_MS = 120_000
/** setTimeout's largest delay; a larger one fires at once. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const MAX_RESPONSE_BYTES = 64 * 1024
const COMMITMENT_PATTERN = /^sha256:[0-9a-f]{64}$/
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** A revocation the person key signs alone, the only statements `signStatement` sends. */
export type PersonTakeAwayClaims = MachineRevocationClaims | ApprovalKeyRevocationClaims

/** A client for a person-key holder reached over a local socket. */
export interface PersonSigner {
  readonly source: 'person-signer-socket'
  readonly socketPath: string
  /** Pinned person key `x` (base64url). Every answer is checked against it. */
  readonly personKey: string
  /** §1.13.6 step 2: pass the joining machine's commitment, get the holder's nonce. */
  joinCommit(commitment: string): Promise<Uint8Array>
  /**
   * §1.13.6 steps 3 to 5: pass the reveal. The person types the code the
   * joining machine shows into the holder, which answers with the machine
   * statement carrying the person's entry. Rejects unless that entry is by
   * the pinned key and the statement matches the request.
   */
  joinReveal(commitment: string, request: JoinRequest, machineNonce: Uint8Array): Promise<Statement>
  /** Ask for a revocation the person key signs alone. Rejects unless the answer is valid. */
  signStatement(claims: PersonTakeAwayClaims): Promise<Statement>
}

export interface PersonSignerOptions {
  socketPath: string
  /** Pinned person key `x` (base64url, 32 bytes). */
  personKey: string
  timeoutMs?: number
}

/**
 * Build a person signer from the environment. Returns null when
 * ATRIB_PERSON_SIGNER_SOCK is unset. Throws when it is set but the pinned
 * key is missing or invalid, so callers fail closed.
 */
export function personSignerFromEnv(
  env: Record<string, string | undefined> = process.env,
): PersonSigner | null {
  const socketPath = env[ATRIB_PERSON_SIGNER_SOCK_ENV]
  if (socketPath === undefined || socketPath === '') return null
  const personKey = env[ATRIB_PERSON_SIGNER_PUBKEY_ENV]
  if (personKey === undefined || personKey === '') {
    throw new Error(
      `atrib: ${ATRIB_PERSON_SIGNER_SOCK_ENV} is set but ${ATRIB_PERSON_SIGNER_PUBKEY_ENV} is not; refusing to ask without a pinned person key`,
    )
  }
  const rawTimeout = env[ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV]
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`atrib: ${ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV} must be a positive number`)
  }
  return createPersonSigner({ socketPath, personKey, timeoutMs })
}

export function createPersonSigner(options: PersonSignerOptions): PersonSigner {
  const pinned = options.personKey.trim()
  let pinnedBytes: Uint8Array
  try {
    pinnedBytes = base64urlDecode(pinned)
  } catch {
    throw new Error('atrib: person signer key is not valid base64url')
  }
  if (pinnedBytes.length !== 32 || base64urlEncode(pinnedBytes) !== pinned) {
    throw new Error('atrib: person signer key must be the canonical base64url of 32 bytes')
  }
  const requested = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error('atrib: person signer timeout must be a positive number')
  }
  const timeoutMs = Math.min(requested, MAX_TIMEOUT_MS)
  const socketPath = options.socketPath

  const ask = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    checkSocketOwnership(socketPath)
    const response = await request(socketPath, { v: 1, ...body }, timeoutMs)
    if (response['ok'] !== true) {
      const reason =
        typeof response['error'] === 'string' ? response['error'] : 'malformed response'
      const counter = response['counter']
      const required =
        typeof counter === 'number' && Number.isSafeInteger(counter) ? ` (counter ${counter})` : ''
      throw new Error(`atrib: person signer refused: ${reason}${required}`)
    }
    return response
  }

  return {
    source: 'person-signer-socket',
    socketPath,
    personKey: pinned,

    async joinCommit(commitment: string): Promise<Uint8Array> {
      if (!COMMITMENT_PATTERN.test(commitment)) {
        throw new Error('atrib: join commitment must be sha256: and 64 lowercase hex digits')
      }
      const response = await ask({ op: 'join-commit', commitment })
      const nonce = canonicalBytes(response['holder_nonce'])
      if (nonce === null || nonce.length !== 32) {
        throw new Error('atrib: person signer returned a holder nonce that is not 32 bytes')
      }
      return nonce
    },

    async joinReveal(
      commitment: string,
      joinRequest: JoinRequest,
      machineNonce: Uint8Array,
    ): Promise<Statement> {
      if (joinRequest.person_key?.x !== pinned) {
        throw new Error('atrib: join request names another person key than the pinned one')
      }
      if (joinCommitment(joinRequest, machineNonce) !== commitment) {
        throw new Error('atrib: the reveal does not match the join commitment')
      }
      const response = await ask({
        op: 'join-reveal',
        commitment,
        join_request: joinRequest,
        machine_nonce: base64urlEncode(machineNonce),
      })
      const statement = response['statement']
      const claims = await personEntryClaims(statement, pinned, MACHINE_STATEMENT_TYPE)
      if (!machineClaimsWellFormed(claims)) {
        throw new Error('atrib: person signer returned a malformed machine statement')
      }
      if (!machineStatementMatchesJoin(claims as unknown as MachineStatementClaims, joinRequest)) {
        throw new Error(
          'atrib: person signer returned a machine statement that does not match the join',
        )
      }
      return statement as Statement
    },

    async signStatement(claims: PersonTakeAwayClaims): Promise<Statement> {
      const type = (claims as { statement_type?: unknown }).statement_type
      if (type !== MACHINE_REVOCATION_TYPE && type !== APPROVAL_KEY_REVOCATION_TYPE) {
        throw new Error(
          'atrib: the person signer signs only machine revocations and approval-key revocations',
        )
      }
      if ('signer_key' in claims || 'signer_statement_hash' in claims) {
        throw new Error('atrib: a revocation with signer_key is signed by its approval key')
      }
      if (claims.person_key?.x !== pinned) {
        throw new Error('atrib: revocation names another person key than the pinned one')
      }
      const json = canonicalize(claims)
      if (json === undefined) throw new Error('atrib: claims canonicalization produced undefined')
      const payload = base64urlEncode(encoder.encode(json))
      const response = await ask({ op: 'sign-statement', payload })
      const statement = response['statement']
      if (!isRecord(statement) || statement['payload'] !== payload) {
        throw new Error('atrib: person signer returned a statement over other claims')
      }
      await personEntryClaims(statement, pinned, type)
      const errors = await statementErrors(statement)
      if (errors.length > 0) {
        throw new Error(`atrib: person signer returned an invalid statement: ${errors.join(', ')}`)
      }
      return statement as unknown as Statement
    },
  }
}

/**
 * Check that `statement` has exactly the members `payload` and
 * `signatures`, one entry, by the pinned key, for a statement of `type`
 * whose `person_key` is the pinned key, and return its claims.
 */
async function personEntryClaims(
  statement: unknown,
  pinned: string,
  type: string,
): Promise<Record<string, unknown>> {
  const fail = (why: string): never => {
    throw new Error(`atrib: person signer returned a statement ${why}`)
  }
  if (!isRecord(statement)) return fail('that is not an object')
  const members = Object.keys(statement).sort()
  if (members.length !== 2 || members[0] !== 'payload' || members[1] !== 'signatures') {
    return fail('with members other than payload and signatures')
  }
  const payloadBytes = canonicalBytes(statement['payload'])
  if (payloadBytes === null) return fail('whose payload is not canonical base64url')
  let claims: unknown
  let text: string
  try {
    text = decoder.decode(payloadBytes)
    claims = JSON.parse(text)
  } catch {
    return fail('whose payload is not JSON')
  }
  if (canonicalize(claims) !== text) return fail('whose payload is not JCS')
  if (!isRecord(claims) || claims['statement_type'] !== type) {
    return fail(`that is not of type ${type}`)
  }
  const personKey = claims['person_key']
  if (!isRecord(personKey) || personKey['x'] !== pinned) {
    return fail('for another person key than the pinned one')
  }
  const signatures = statement['signatures']
  if (!Array.isArray(signatures) || signatures.length !== 1) {
    return fail('without exactly one signature entry')
  }
  const entry: unknown = signatures[0]
  if (!isRecord(entry) || Object.keys(entry).length !== 2) {
    return fail('whose entry has members other than protected and signature')
  }
  const expected = base64urlEncode(
    encoder.encode(
      canonicalize({ alg: STATEMENT_ALG, kid: jwkThumbprint(pinned), typ: STATEMENT_TYP[type] })!,
    ),
  )
  if (entry['protected'] !== expected) return fail('whose protected header is not the pinned key’s')
  const signature = canonicalBytes(entry['signature'])
  let verified = false
  if (signature !== null && signature.length === 64) {
    try {
      verified = await ed.verifyAsync(
        signature,
        encoder.encode(`${expected}.${statement['payload'] as string}`),
        base64urlDecode(pinned),
      )
    } catch {
      verified = false
    }
  }
  if (!verified) return fail('whose entry does not verify under the pinned person key')
  return claims
}

const MACHINE_FIELDS = new Set([
  'counter',
  'exp',
  'machine_key',
  'machine_name',
  'nbf',
  'person_key',
  'scope',
  'statement_type',
])

const isNumericDate = (v: unknown): boolean =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && Number.isSafeInteger(v * 1000)

const isEd25519Jwk = (v: unknown): boolean =>
  isRecord(v) &&
  Object.keys(v).length === 3 &&
  v['crv'] === 'Ed25519' &&
  v['kty'] === 'OKP' &&
  canonicalBytes(v['x'])?.length === 32

/**
 * The §1.13.4 claim shapes the person's entry alone can be checked for:
 * known fields, two different keys in §1.13.1 JWK form, a safe counter, a
 * non-empty NumericDate window and a valid name; the machine's own entry and the scope's shape are checked once
 * the joining machine completes the statement.
 */
function machineClaimsWellFormed(claims: Record<string, unknown>): boolean {
  if (!Object.keys(claims).every((k) => MACHINE_FIELDS.has(k))) return false
  const counter = claims['counter']
  if (typeof counter !== 'number' || !Number.isSafeInteger(counter) || counter < 0) return false
  const exp = claims['exp']
  const nbf = claims['nbf'] === undefined ? 0 : claims['nbf']
  if (!isNumericDate(exp) || !isNumericDate(nbf) || (nbf as number) >= (exp as number)) {
    return false
  }
  const machineKey = claims['machine_key']
  const personKey = claims['person_key']
  if (!isEd25519Jwk(machineKey) || !isEd25519Jwk(personKey)) return false
  const name = claims['machine_name']
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return false
  return (
    (machineKey as Record<string, unknown>)['x'] !== (personKey as Record<string, unknown>)['x']
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Decode canonical unpadded base64url, or null. */
function canonicalBytes(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value)) return null
  try {
    const bytes = base64urlDecode(value)
    return base64urlEncode(bytes) === value ? bytes : null
  } catch {
    return null
  }
}

/**
 * The holder runs as the calling user (an app that asks for a press), so a
 * socket the caller owns is accepted: the statements are not secret, and
 * the pinned key and the person's press are the checks. Another account
 * must not be able to plant it, so the socket must be the caller's or
 * root's, not a symbolic link, in a directory the caller or root owns and
 * no group or other user can write. Only that directory is checked, not its
 * ancestors.
 */
function checkSocketOwnership(socketPath: string): void {
  let sock: ReturnType<typeof lstatSync>
  let dir: ReturnType<typeof statSync>
  try {
    sock = lstatSync(socketPath)
    dir = statSync(dirname(socketPath))
  } catch (error) {
    throw new Error(`atrib: person signer socket: ${(error as Error).message}`, { cause: error })
  }
  if (sock.isSymbolicLink()) {
    throw new Error('atrib: person signer socket is a symbolic link')
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null && sock.uid !== uid && sock.uid !== 0) {
    throw new Error('atrib: person signer socket belongs to another account')
  }
  if (uid !== null && dir.uid !== uid && dir.uid !== 0) {
    throw new Error('atrib: person signer socket directory belongs to another account')
  }
  if ((dir.mode & 0o022) !== 0) {
    throw new Error('atrib: person signer socket directory is writable by group or others')
  }
}

function request(
  socketPath: string,
  body: unknown,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect({ path: socketPath })
    const streamDecoder = new TextDecoder()
    let text = ''
    let size = 0
    let settled = false
    const finish = (error: Error | null, value?: Record<string, unknown>): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error) reject(error)
      else resolve(value as Record<string, unknown>)
    }
    const timer = setTimeout(
      () => finish(new Error(`atrib: person signer timed out after ${timeoutMs}ms`)),
      timeoutMs,
    )
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(body)}\n`)
    })
    socket.on('data', (chunk: Uint8Array) => {
      size += chunk.length
      if (size > MAX_RESPONSE_BYTES) {
        finish(new Error('atrib: person signer response too large'))
        return
      }
      text += streamDecoder.decode(chunk, { stream: true })
      const newline = text.indexOf('\n')
      if (newline === -1) return
      try {
        const parsed: unknown = JSON.parse(text.slice(0, newline))
        if (!isRecord(parsed) || parsed['v'] !== 1) {
          finish(new Error('atrib: person signer response is not a v1 object'))
          return
        }
        finish(null, parsed)
      } catch {
        finish(new Error('atrib: person signer response is not JSON'))
      }
    })
    socket.on('error', (error: Error) =>
      finish(new Error(`atrib: person signer socket: ${error.message}`)),
    )
    socket.on('end', () =>
      finish(new Error('atrib: person signer closed the connection without answering')),
    )
  })
}
