// SPDX-License-Identifier: Apache-2.0

/**
 * Machine-key signer client (§1.13.12, D197).
 *
 * A machine key certifies the run keys that sign a machine's records
 * (§1.11) and co-signs its machine statements (§1.13.4). A holder keeps the
 * machine key out of reach of the processes that sign records and answers a
 * few typed operations over a Unix socket, with the framing of the D190
 * record signer:
 *
 *   public-key      {"v":1,"op":"public-key"}
 *                   -> {"v":1,"ok":true,"machine_key":"<x>"}
 *   load-statement  {"v":1,"op":"load-statement","statement":S,"chain":[...]}
 *                   -> {"v":1,"ok":true}
 *   run-key         {"v":1,"op":"run-key","namespace":"<ns>","session_id":"<id>"}
 *                   -> {"v":1,"ok":true,"certificate":C}
 *   sign-run        {"v":1,"op":"sign-run","namespace":"<ns>","session_id":"<id>","record":R}
 *                   -> {"v":1,"ok":true,"signature":"<b64u>"}
 *   cosign          {"v":1,"op":"cosign","statement":S}
 *                   -> {"v":1,"ok":true,"statement":S with the machine's entry added}
 *   bind-device     {"v":1,"op":"bind-device","device":{"box","device","join","workspace"}}
 *                   -> {"v":1,"ok":true,"binding":B}, that device's binding (§1.13.13, D198)
 *   refusal         {"v":1,"ok":false,"error":"<reason>","retryable":true|false}
 *
 * The holder never receives a raw context_id and never returns a seed. It
 * derives a run's context from the namespace and session id
 * (`runContextId`), keeps the run seed itself, and signs only records of a
 * run it holds. It never answers D190's plain `sign`. This client checks
 * every answer against the pinned machine key before returning it.
 *
 * Configuration comes from the environment through `machineSignerFromEnv`:
 *
 *   ATRIB_MACHINE_SIGNER_SOCK        socket path.
 *   ATRIB_MACHINE_SIGNER_PUBKEY      pinned machine key `x` (base64url). Required.
 *   ATRIB_MACHINE_SIGNER_UID         uid of the service account the holder runs
 *                                    as, when it is neither root nor the caller.
 *   ATRIB_MACHINE_SIGNER_TIMEOUT_MS  bound on one request. Default 10000.
 */

import * as ed from '@noble/ed25519'
import canonicalize from 'canonicalize'
import {
  base64urlDecode,
  base64urlEncode,
  canonicalSigningInput,
  type AtribRecord,
} from '@atrib/mcp'
import { sha256 } from '@noble/hashes/sha2.js'
import {
  delegationCertErrors,
  delegationCertHash,
  type DelegationCertificate,
} from './delegation.js'
import {
  checkDeviceBinding,
  deviceBindingClaims,
  machineDeviceError,
  type MachineDevice,
} from './device-binding.js'
import {
  MACHINE_STATEMENT_TYPE,
  STATEMENT_ALG,
  STATEMENT_TYP,
  jwkThumbprint,
  statementErrors,
  type Statement,
} from './person-machine.js'
import { checkHolderSocket, isRecord, requestHolder } from './signer-socket.js'

export const ATRIB_MACHINE_SIGNER_SOCK_ENV = 'ATRIB_MACHINE_SIGNER_SOCK'
export const ATRIB_MACHINE_SIGNER_PUBKEY_ENV = 'ATRIB_MACHINE_SIGNER_PUBKEY'
export const ATRIB_MACHINE_SIGNER_UID_ENV = 'ATRIB_MACHINE_SIGNER_UID'
export const ATRIB_MACHINE_SIGNER_TIMEOUT_MS_ENV = 'ATRIB_MACHINE_SIGNER_TIMEOUT_MS'

const DEFAULT_TIMEOUT_MS = 10_000
const MAX_TIMEOUT_MS = 2 ** 31 - 1
const NAMESPACE_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/
const MAX_SESSION_ID_LENGTH = 256
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/**
 * The members a record may carry in a `sign-run` request: the §1.2.1 table,
 * `annotates` (§1.2.7) and `revises` (§1.2.9), less `signers`.
 */
export const SIGN_RUN_RECORD_FIELDS: readonly string[] = Object.freeze([
  'annotates',
  'args_hash',
  'args_salt',
  'chain_root',
  'checkpoint',
  'content_id',
  'context_id',
  'creator_key',
  'delegation_cert_hash',
  'event_type',
  'informed_by',
  'provenance_token',
  'result_hash',
  'result_salt',
  'revises',
  'session_token',
  'signature',
  'spec_version',
  'timestamp',
  'timestamp_granularity',
  'tool_name',
])
const SIGN_RUN_FIELD_SET: ReadonlySet<string> = new Set(SIGN_RUN_RECORD_FIELDS)

const TRANSACTION_TYPE = 'https://atrib.dev/v1/types/transaction'
const KEY_REVOCATION_TYPES: ReadonlySet<string> = new Set([
  'key_revocation',
  'https://atrib.dev/v1/types/key_revocation',
])
/** The holder signs only records timestamped within this of its own time (§1.13.12). */
const MAX_SKEW_MS = 5 * 60 * 1000
/** The holder stops treating a run key as live this long before it ends (§1.13.12). */
const LIVE_MARGIN_MS = 10 * 60 * 1000

/** A refusal from the holder. `retryable` is true when the holder was not ready or rate-limited. */
export class MachineSignerRefusal extends Error {
  readonly reason: string
  readonly retryable: boolean
  constructor(reason: string, retryable: boolean) {
    super(`atrib: machine signer refused: ${reason}${retryable ? ' (retryable)' : ''}`)
    this.name = 'MachineSignerRefusal'
    this.reason = reason
    this.retryable = retryable
  }
}

/**
 * The context of a run (§1.13.12): the first 32 hex digits of
 * SHA-256(UTF-8(namespace + ":" + session_id)). A holder computes it
 * itself, so a caller cannot name another producer's context.
 */
export function runContextId(namespace: string, sessionId: string): string {
  checkRunInputs(namespace, sessionId)
  return hex(sha256(encoder.encode(`${namespace}:${sessionId}`))).slice(0, 32)
}

/** A client for a machine-key holder reached over a local socket. */
export interface MachineSigner {
  readonly source: 'machine-signer-socket'
  readonly socketPath: string
  /** Pinned machine key `x` (base64url). Every answer is checked against it. */
  readonly machineKey: string
  /** Ask the holder for its key; rejects unless it is the pinned key. */
  publicKey(): Promise<string>
  /**
   * Hand the holder the machine statement and the other statements the
   * §1.13.7 walk needs: the person chain, and any off-log machine revocation
   * with what it references. A revocation reaches the holder only as a
   * signed statement in `chain`.
   */
  loadStatement(statement: Statement, chain: ReadonlyArray<Statement>): Promise<void>
  /** The §1.11 certificate for this run's key, minted by the holder if needed. */
  runKey(namespace: string, sessionId: string): Promise<DelegationCertificate>
  /**
   * Sign one record under the run's live key. The record's `signature` is
   * ignored and its `creator_key` must be the run key the holder certified.
   * Without a certificate for the run whose window is open, asks `run-key`
   * first. Before sending, checks the holder's rules it can see: record
   * members only, no transaction or `key_revocation`, a timestamp within five
   * minutes, the run's context and key, and a genesis `delegation_cert_hash`
   * that names the run's certificate. The statement's scope is the holder's
   * to check. Returns the signed record.
   */
  signRun<T extends AtribRecord>(namespace: string, sessionId: string, record: T): Promise<T>
  /** Add the machine's entry to a machine statement that carries the person's. */
  cosign(statement: Statement): Promise<Statement>
  /**
   * The device binding (§1.13.13) of one of this machine's device keys. The
   * holder signs only for a device its own configuration lists.
   */
  bindDevice(device: MachineDevice): Promise<Statement>
}

export interface MachineSignerOptions {
  socketPath: string
  /** Pinned machine key `x` (base64url, 32 bytes). */
  machineKey: string
  /** uid of the holder's service account, accepted beside root and the caller. */
  holderUid?: number
  timeoutMs?: number
  /** Clock for the certificate window check. */
  now?: () => number
}

/**
 * Build a machine signer from the environment. Returns null when
 * ATRIB_MACHINE_SIGNER_SOCK is unset. Throws when it is set but the pinned
 * key is missing or invalid, so callers fail closed.
 */
export function machineSignerFromEnv(
  env: Record<string, string | undefined> = process.env,
): MachineSigner | null {
  const socketPath = env[ATRIB_MACHINE_SIGNER_SOCK_ENV]
  if (socketPath === undefined || socketPath === '') return null
  const machineKey = env[ATRIB_MACHINE_SIGNER_PUBKEY_ENV]
  if (machineKey === undefined || machineKey === '') {
    throw new Error(
      `atrib: ${ATRIB_MACHINE_SIGNER_SOCK_ENV} is set but ${ATRIB_MACHINE_SIGNER_PUBKEY_ENV} is not; refusing to ask without a pinned machine key`,
    )
  }
  const rawUid = env[ATRIB_MACHINE_SIGNER_UID_ENV]
  let holderUid: number | undefined
  if (rawUid !== undefined && rawUid !== '') {
    holderUid = /^\d+$/.test(rawUid) ? Number(rawUid) : Number.NaN
    if (!Number.isSafeInteger(holderUid) || holderUid < 0) {
      throw new Error(`atrib: ${ATRIB_MACHINE_SIGNER_UID_ENV} must be a non-negative integer`)
    }
  }
  const rawTimeout = env[ATRIB_MACHINE_SIGNER_TIMEOUT_MS_ENV]
  const timeoutMs =
    rawTimeout === undefined || rawTimeout === ''
      ? DEFAULT_TIMEOUT_MS
      : /^\d+$/.test(rawTimeout)
        ? Number(rawTimeout)
        : Number.NaN
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`atrib: ${ATRIB_MACHINE_SIGNER_TIMEOUT_MS_ENV} must be a positive number`)
  }
  return createMachineSigner({
    socketPath,
    machineKey,
    timeoutMs,
    ...(holderUid !== undefined ? { holderUid } : {}),
  })
}

export function createMachineSigner(options: MachineSignerOptions): MachineSigner {
  const pinned = options.machineKey.trim()
  let pinnedBytes: Uint8Array
  try {
    pinnedBytes = base64urlDecode(pinned)
  } catch {
    throw new Error('atrib: machine signer key is not valid base64url')
  }
  if (pinnedBytes.length !== 32 || base64urlEncode(pinnedBytes) !== pinned) {
    throw new Error('atrib: machine signer key must be the canonical base64url of 32 bytes')
  }
  const requested = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(requested) || requested <= 0) {
    throw new Error('atrib: machine signer timeout must be a positive number')
  }
  const timeoutMs = Math.min(requested, MAX_TIMEOUT_MS)
  const socketPath = options.socketPath
  const now = options.now ?? Date.now
  const allowedUids: number[] = [0]
  if (typeof process.getuid === 'function') allowedUids.push(process.getuid())
  if (options.holderUid !== undefined) allowedUids.push(options.holderUid)
  /** The certificate the holder last returned for each run, by context. */
  const certified = new Map<string, DelegationCertificate>()

  const ask = async (body: Record<string, unknown>): Promise<Record<string, unknown>> => {
    checkHolderSocket(socketPath, 'machine signer', allowedUids)
    const response = await requestHolder(socketPath, { v: 1, ...body }, timeoutMs, 'machine signer')
    if (response['ok'] !== true) {
      const reason =
        typeof response['error'] === 'string' ? response['error'] : 'malformed response'
      throw new MachineSignerRefusal(reason, response['retryable'] === true)
    }
    return response
  }

  const checkCertificate = async (
    value: unknown,
    contextId: string,
  ): Promise<DelegationCertificate> => {
    const fail = (why: string): never => {
      throw new Error(`atrib: machine signer returned a certificate ${why}`)
    }
    if (!isRecord(value)) return fail('that is not an object')
    const cert = value as unknown as DelegationCertificate
    const errors = await delegationCertErrors(cert)
    if (errors.length > 0) return fail(`that is invalid (${errors.join(', ')})`)
    if (cert.principal_key !== pinned) return fail('by another key than the pinned machine key')
    if (cert.context_id !== contextId) return fail('for another context than the run’s')
    if (certificateEnd(cert) <= now()) return fail('whose window has ended')
    // The holder sets not_before at most five minutes before its own time;
    // one far ahead of ours is not a certificate this run can use now.
    if (typeof cert.not_before === 'number' && cert.not_before > now() + MAX_SKEW_MS) {
      return fail('whose window has not begun')
    }
    return cert
  }

  /** The cached certificate for a run while its window is open, else a fresh one. */
  const certificateFor = async (
    namespace: string,
    sessionId: string,
    contextId: string,
  ): Promise<DelegationCertificate> => {
    const cached = certified.get(contextId)
    // Past the holder's live margin it has minted the next key, so ask again.
    if (cached !== undefined && certificateEnd(cached) - LIVE_MARGIN_MS > now()) return cached
    return runKeyFor(namespace, sessionId, contextId)
  }

  const runKeyFor = async (
    namespace: string,
    sessionId: string,
    contextId: string,
  ): Promise<DelegationCertificate> => {
    const response = await ask({ op: 'run-key', namespace, session_id: sessionId })
    const cert = await checkCertificate(response['certificate'], contextId)
    certified.set(contextId, cert)
    return cert
  }

  return {
    source: 'machine-signer-socket',
    socketPath,
    machineKey: pinned,

    async publicKey(): Promise<string> {
      const response = await ask({ op: 'public-key' })
      if (response['machine_key'] !== pinned) {
        throw new Error('atrib: machine signer holds another key than the pinned one')
      }
      return pinned
    },

    async loadStatement(statement: Statement, chain: ReadonlyArray<Statement>): Promise<void> {
      const claims = await machineClaims(statement)
      if (claims === null) throw new Error('atrib: statement to load is not a machine statement')
      if (machineKeyOf(claims) !== pinned) {
        throw new Error('atrib: statement to load names another machine key than the pinned one')
      }
      const errors = await statementErrors(statement)
      if (errors.length > 0) {
        throw new Error(`atrib: statement to load is invalid: ${errors.join(', ')}`)
      }
      await ask({ op: 'load-statement', statement, chain })
    },

    async runKey(namespace: string, sessionId: string): Promise<DelegationCertificate> {
      return runKeyFor(namespace, sessionId, runContextId(namespace, sessionId))
    },

    async signRun<T extends AtribRecord>(
      namespace: string,
      sessionId: string,
      record: T,
    ): Promise<T> {
      const contextId = runContextId(namespace, sessionId)
      const fields = record as unknown as Record<string, unknown>
      for (const key of Object.keys(fields)) {
        if (!SIGN_RUN_FIELD_SET.has(key)) {
          throw new Error(`atrib: the machine signer signs only record fields; ${key} is not one`)
        }
      }
      if (record.event_type === TRANSACTION_TYPE) {
        throw new Error('atrib: the machine signer does not sign transaction records')
      }
      if (KEY_REVOCATION_TYPES.has(record.event_type)) {
        throw new Error('atrib: the machine signer does not sign key_revocation records')
      }
      if (!Number.isFinite(record.timestamp) || Math.abs(record.timestamp - now()) > MAX_SKEW_MS) {
        throw new Error('atrib: record timestamp is not within five minutes of now')
      }
      if (record.context_id !== contextId) {
        throw new Error('atrib: record context_id is not the run’s context')
      }
      // Always against a certificate this client checked: a cold call asks
      // for the run's certificate first, so the signature below is checked
      // under the key the holder certified, not under any key the caller names.
      const cert = await certificateFor(namespace, sessionId, contextId)
      if (record.creator_key !== cert.run_pubkey) {
        throw new Error('atrib: record creator_key is not the run key the holder certified')
      }
      // §1.11.4 step 3: the record's time must fall in the certificate's window.
      if (
        (typeof cert.not_before === 'number' && record.timestamp < cert.not_before) ||
        record.timestamp > certificateEnd(cert)
      ) {
        throw new Error('atrib: record timestamp is outside the run certificate’s window')
      }
      const certHash = fields['delegation_cert_hash']
      if (certHash !== undefined) {
        // §1.11.3: only the context's genesis record carries the hash.
        const genesisRoot = `sha256:${hex(sha256(encoder.encode(contextId)))}`
        if (record.chain_root !== genesisRoot) {
          throw new Error('atrib: only a genesis record carries delegation_cert_hash')
        }
        if (certHash !== delegationCertHash(cert)) {
          throw new Error('atrib: record delegation_cert_hash is not the run certificate’s hash')
        }
      }
      const unsigned = { ...record, signature: '' }
      const response = await ask({
        op: 'sign-run',
        namespace,
        session_id: sessionId,
        record: unsigned,
      })
      const signature = canonicalBytes(response['signature'])
      if (signature === null || signature.length !== 64) {
        throw new Error('atrib: machine signer returned a signature that is not 64 bytes')
      }
      const verified = await ed
        .verifyAsync(
          signature,
          canonicalSigningInput(unsigned),
          base64urlDecode(record.creator_key),
          {
            zip215: false,
          },
        )
        .catch(() => false)
      if (!verified) {
        throw new Error('atrib: machine signer returned a signature that does not verify')
      }
      return { ...record, signature: base64urlEncode(signature) }
    },

    async cosign(statement: Statement): Promise<Statement> {
      const claims = await machineClaims(statement)
      if (claims === null) throw new Error('atrib: only a machine statement can be co-signed')
      if (machineKeyOf(claims) !== pinned) {
        throw new Error('atrib: statement names another machine key than the pinned one')
      }
      const response = await ask({ op: 'cosign', statement })
      const answer = response['statement']
      const fail = (why: string): never => {
        throw new Error(`atrib: machine signer returned a statement ${why}`)
      }
      if (!isRecord(answer) || answer['payload'] !== statement.payload) {
        return fail('over other claims')
      }
      const entries = answer['signatures']
      if (!Array.isArray(entries) || entries.length !== statement.signatures.length + 1) {
        return fail('without exactly one added entry')
      }
      const sent = new Set(statement.signatures.map((e) => JSON.stringify(e)))
      const added = entries.filter((e: unknown) => !sent.has(JSON.stringify(e)))
      if (added.length !== 1) return fail('that changed an entry it was sent')
      const expected = base64urlEncode(
        encoder.encode(
          canonicalize({
            alg: STATEMENT_ALG,
            kid: jwkThumbprint(pinned),
            typ: STATEMENT_TYP[MACHINE_STATEMENT_TYPE],
          })!,
        ),
      )
      const entry: unknown = added[0]
      if (!isRecord(entry) || entry['protected'] !== expected) {
        return fail('whose added entry is not the pinned machine key’s')
      }
      const errors = await statementErrors(answer)
      if (errors.length > 0) return fail(`that is invalid: ${errors.join(', ')}`)
      return answer as unknown as Statement
    },

    async bindDevice(device: MachineDevice): Promise<Statement> {
      const why = machineDeviceError(device, pinned)
      if (why !== null) throw new Error(`atrib: device to bind is not valid: ${why}`)
      const { box, device: key, join, workspace } = device
      const asked: MachineDevice = { box, device: key, join, workspace }
      const response = await ask({ op: 'bind-device', device: asked })
      const binding = response['binding']
      const claims = await checkDeviceBinding(binding, pinned)
      if (typeof claims === 'string') {
        throw new Error(
          `atrib: machine signer returned a device binding that is invalid: ${claims}`,
        )
      }
      if (canonicalize(claims) !== canonicalize(deviceBindingClaims(asked, pinned))) {
        throw new Error('atrib: machine signer returned a binding of another device')
      }
      return binding as Statement
    },
  }
}

async function machineClaims(statement: unknown): Promise<Record<string, unknown> | null> {
  if (!isRecord(statement)) return null
  const bytes = canonicalBytes(statement['payload'])
  if (bytes === null) return null
  try {
    const claims: unknown = JSON.parse(decoder.decode(bytes))
    if (!isRecord(claims) || claims['statement_type'] !== MACHINE_STATEMENT_TYPE) return null
    return claims
  } catch {
    return null
  }
}

/** §1.11.1: a certificate ends at the earlier of `not_after` and `scope.expires_at`. */
function certificateEnd(cert: DelegationCertificate): number {
  const notAfter = typeof cert.not_after === 'number' ? cert.not_after : Number.NEGATIVE_INFINITY
  const expiresAt = cert.scope?.expires_at
  return typeof expiresAt === 'number' ? Math.min(notAfter, expiresAt) : notAfter
}

function machineKeyOf(claims: Record<string, unknown>): unknown {
  const key = claims['machine_key']
  return isRecord(key) ? key['x'] : undefined
}

function checkRunInputs(namespace: string, sessionId: string): void {
  if (typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace)) {
    throw new Error('atrib: run namespace must match ^[a-z0-9][a-z0-9-]{0,63}$')
  }
  if (
    typeof sessionId !== 'string' ||
    sessionId.length === 0 ||
    sessionId.length > MAX_SESSION_ID_LENGTH ||
    !/^[\x21-\x7e]+$/.test(sessionId)
  ) {
    throw new Error('atrib: run session id must be 1 to 256 printable ASCII characters')
  }
}

function hex(bytes: Uint8Array): string {
  let out = ''
  for (const b of bytes) out += b.toString(16).padStart(2, '0')
  return out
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
