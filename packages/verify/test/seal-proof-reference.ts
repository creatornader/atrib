// SPDX-License-Identifier: Apache-2.0

/**
 * Reference reading of spec §2.13 for the conformance corpus. It is test code:
 * no published package reads or writes seal proofs yet.
 */

import {
  canonicalRecord,
  computeRoot,
  genesisChainRoot,
  hexDecode,
  hexEncode,
  leafHash,
  serializeEntry,
  sha256,
  verifyInclusion,
  verifyRecord,
  type AtribRecord,
} from '@atrib/mcp'
import { verifyOperatorCheckpoint } from '../src/witness.js'

export const BATCH_TYPE = 'https://atrib.dev/v1/types/record_batch'
export const SEAL_TYPE = 'https://atrib.dev/v1/types/seal'
const REVOCATION_TYPE = 'https://atrib.dev/v1/types/key_revocation'
const DIRECTORY_ANCHOR_TYPE = 'https://atrib.dev/v1/types/directory_anchor'
const TRANSACTION_TYPE = 'https://atrib.dev/v1/types/transaction'
const LATE_MS = 24 * 60 * 60 * 1000
const SKEW_MS = 5 * 60 * 1000
const MIN_SEAL_SIZE = 256
const HASH = /^sha256:[0-9a-f]{64}$/

export interface OpenedTree {
  record: AtribRecord
  root: string
  size: number
  index: number
  path: string[]
}

export interface SealProof {
  proof_type: string
  record_hash: string
  batch: OpenedTree
  seal: OpenedTree
  log_proofs: unknown[]
}

export type SealProofResult =
  | { valid: false; errors: string[] }
  | {
      valid: true
      errors: []
      log_positions: Record<string, number>
      batch_size: number
      batch_key: string
      seal_key: string
      seal_time_claim_ms: number
      seal_padded: boolean
      sealed_late: boolean
      record_after_seal: boolean
    }

const utf8 = new TextEncoder()
const raw = (hash: string): Uint8Array => hexDecode(hash.slice('sha256:'.length))
const base64 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'))

export function recordHash(record: AtribRecord): string {
  return `sha256:${hexEncode(sha256(canonicalRecord(record)))}`
}

export function treeCommitment(root: string, size: number): string {
  return `sha256:${hexEncode(sha256(utf8.encode(JSON.stringify({ root, size }))))}`
}

export function treeRoot(leaves: string[]): string {
  const root = leaves.length === 0 ? sha256(new Uint8Array(0)) : computeRoot(leaves.map(raw))
  return `sha256:${hexEncode(root)}`
}

export function entryBytes(record: AtribRecord): Uint8Array {
  return serializeEntry({
    record_hash_hex: recordHash(record).slice('sha256:'.length),
    creator_key_b64url: record.creator_key,
    context_id: record.context_id,
    timestamp: record.timestamp,
    event_type: record.event_type,
  })
}

/** RFC 6962 path length for one leaf: one step per split on the way down. */
function pathLength(index: number, size: number): number {
  let steps = 0
  while (size > 1) {
    let k = 1
    while (k * 2 < size) k *= 2
    if (index < k) size = k
    else {
      index -= k
      size -= k
    }
    steps++
  }
  return steps
}

/** §2.13.2: the signed record, its type, and the tree it commits to. */
export async function treeRecordValid(
  tree: Pick<OpenedTree, 'record' | 'root' | 'size'>,
  eventType: string,
): Promise<boolean> {
  return (
    HASH.test(tree.root) &&
    Number.isSafeInteger(tree.size) &&
    tree.size >= 0 &&
    tree.record.event_type === eventType &&
    !('args_salt' in tree.record) &&
    tree.record.args_hash === treeCommitment(tree.root, tree.size) &&
    (await verifyRecord(tree.record))
  )
}

function pathLeadsTo(
  index: number,
  size: number,
  leaf: Uint8Array,
  path: Uint8Array[],
  root: Uint8Array,
): boolean {
  return (
    index < size &&
    path.length === pathLength(index, size) &&
    verifyInclusion(index, size, leaf, path, root)
  )
}

const covers = (tree: OpenedTree, leaf: string): boolean =>
  pathLeadsTo(tree.index, tree.size, leafHash(raw(leaf)), tree.path.map(base64), raw(tree.root))

interface LogElement {
  log_id: string
  log_index: number
  checkpoint: string
  inclusion_proof: string[]
}

/** §2.11.9 plus log_index. Anything else is skipped, never a reason to reject. */
function logElement(value: unknown): LogElement | null {
  if (typeof value !== 'object' || value === null) return null
  const element = value as Record<string, unknown>
  const type = element.anchor_type
  if ((type !== undefined && type !== 'atrib-log') || 'proof' in element) return null
  return typeof element.log_id === 'string' &&
    count(element.log_index) &&
    typeof element.checkpoint === 'string' &&
    hashPath(element.inclusion_proof)
    ? (element as unknown as LogElement)
    : null
}

/** §2.13.5 step 6: the lowest proved index in each trusted log. */
async function logPositions(
  proof: SealProof,
  trustedLogs: Record<string, string>,
): Promise<Record<string, number>> {
  const positions: Record<string, number> = {}
  const leaf = leafHash(entryBytes(proof.seal.record))
  for (const value of proof.log_proofs) {
    const element = logElement(value)
    if (element === null || !Object.hasOwn(trustedLogs, element.log_id)) continue
    const checked = await verifyOperatorCheckpoint(element.checkpoint, {
      name: element.log_id,
      publicKey: trustedLogs[element.log_id]!,
    })
    if (!checked.valid || checked.checkpoint === undefined) continue
    const { treeSize, rootHash } = checked.checkpoint
    const path = element.inclusion_proof.map(base64)
    if (!pathLeadsTo(element.log_index, treeSize, leaf, path, rootHash)) continue
    const known = positions[element.log_id]
    if (known === undefined || element.log_index < known) {
      positions[element.log_id] = element.log_index
    }
  }
  return positions
}

const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0

const hashPath = (value: unknown): value is string[] =>
  Array.isArray(value) &&
  value.every(
    (item) =>
      typeof item === 'string' &&
      base64(item).length === 32 &&
      Buffer.from(item, 'base64').toString('base64') === item,
  )

const only = (value: unknown, members: string[]): value is Record<string, unknown> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.keys(value).length === members.length &&
  members.every((member) => member in value)

function openedTreeShape(value: unknown): boolean {
  return (
    only(value, ['record', 'root', 'size', 'index', 'path']) &&
    typeof value.record === 'object' &&
    value.record !== null &&
    !Array.isArray(value.record) &&
    typeof value.root === 'string' &&
    HASH.test(value.root) &&
    count(value.size) &&
    count(value.index) &&
    hashPath(value.path)
  )
}

function wellFormed(proof: unknown): boolean {
  return (
    only(proof, ['proof_type', 'record_hash', 'batch', 'seal', 'log_proofs']) &&
    proof.proof_type === 'atrib/seal-proof/v1' &&
    typeof proof.record_hash === 'string' &&
    HASH.test(proof.record_hash) &&
    openedTreeShape(proof.batch) &&
    openedTreeShape(proof.seal) &&
    Array.isArray(proof.log_proofs)
  )
}

/** §2.13.5: the checks in order. The first one that fails is the answer. */
export async function verifySealProof(
  record: AtribRecord,
  proof: SealProof,
  trustedLogs: Record<string, string>,
): Promise<SealProofResult> {
  const no = (error: string): SealProofResult => ({ valid: false, errors: [error] })
  if (!wellFormed(proof)) return no('malformed')
  if (recordHash(record) !== proof.record_hash) return no('record_hash_mismatch')
  if (!(await verifyRecord(record))) return no('record_signature_invalid')
  if (!(await treeRecordValid(proof.batch, BATCH_TYPE))) return no('batch_invalid')
  if (!covers(proof.batch, proof.record_hash)) return no('record_not_in_batch')
  if (!(await treeRecordValid(proof.seal, SEAL_TYPE))) return no('seal_invalid')
  if (!covers(proof.seal, recordHash(proof.batch.record))) return no('batch_not_in_seal')
  const positions = await logPositions(proof, trustedLogs)
  if (Object.keys(positions).length === 0) return no('seal_not_in_log')
  const sealTime = proof.seal.record.timestamp
  return {
    valid: true,
    errors: [],
    log_positions: positions,
    batch_size: proof.batch.size,
    batch_key: proof.batch.record.creator_key,
    seal_key: proof.seal.record.creator_key,
    seal_time_claim_ms: sealTime,
    ...boundedFacts(sealTime - record.timestamp, proof.seal.size),
  }
}

const powerOfTwo = (n: bigint): boolean => (n & (n - 1n)) === 0n

/** §2.13.5: the facts that depend on a bound. */
export function boundedFacts(recordBeforeSealMs: number, sealSize: number) {
  return {
    seal_padded: sealSize >= MIN_SEAL_SIZE && powerOfTwo(BigInt(sealSize)),
    sealed_late: recordBeforeSealMs > LATE_MS,
    record_after_seal: -recordBeforeSealMs > SKEW_MS,
  }
}

/**
 * §2.13.5: a sealed record against a revocation, both as log positions by
 * log_id. Only the log the verifier chose beforehand counts, because anyone can
 * seal the record again or copy the revocation in another log later. The caller
 * has looked the revocation up, and passes positions in trusted logs only.
 */
export function orderAgainst(
  record: Record<string, number>,
  revocation: Record<string, number>,
  log: string,
): 'before' | 'after' | 'unknown' | 'no_revocation' {
  // §1.9.3: a revocation takes effect only through its own log entry.
  if (Object.keys(revocation).length === 0) return 'no_revocation'
  const [position, revoked] = [record[log], revocation[log]]
  if (position === undefined || revoked === undefined) return 'unknown'
  return position < revoked ? 'before' : 'after'
}

/** §2.13.3: the facts about the shown batches of one stream. */
export function streamFacts(batches: AtribRecord[]) {
  const shown = new Map(batches.map((batch) => [recordHash(batch), batch]))
  const priors = [...shown.values()].map((batch) => batch.chain_root)
  const missing = new Set(priors.filter((prior) => !shown.has(prior)))
  return {
    gaps: Math.max(0, missing.size - 1),
    forks: new Set(priors.filter((prior, i) => priors.indexOf(prior) !== i)).size,
    from_genesis: batches.some((batch) => batch.chain_root === genesisChainRoot(batch.context_id)),
  }
}

/** §2.13.7. Directory anchors and seals are the ones their own services make. */
export function publicationAction(
  level: string | null,
  eventType: string,
  signerPublishes = false,
): 'held' | 'sealed' | 'submitted' {
  if (eventType === BATCH_TYPE) return 'held'
  if (eventType === REVOCATION_TYPE) return signerPublishes ? 'submitted' : 'held'
  if (eventType === DIRECTORY_ANCHOR_TYPE || eventType === SEAL_TYPE) return 'submitted'
  const effective = level ?? 'sealed'
  if (effective === 'public') return 'submitted'
  if (effective !== 'sealed') return 'held'
  return eventType === TRANSACTION_TYPE ? 'submitted' : 'sealed'
}
