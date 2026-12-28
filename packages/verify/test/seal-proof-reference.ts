// SPDX-License-Identifier: Apache-2.0

/**
 * Reference reading of spec §2.13 for the conformance corpus. It is test code:
 * no published package reads or writes seal proofs yet.
 */

import {
  canonicalRecord,
  computeRoot,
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
  log_proofs: {
    log_id: string
    log_index: number
    checkpoint: string
    inclusion_proof: string[]
    anchor_type?: string
  }[]
}

export type SealProofResult =
  | { valid: false; errors: string[] }
  | {
      valid: true
      errors: []
      log_index: number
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
    tree.record.args_hash === treeCommitment(tree.root, tree.size) &&
    (await verifyRecord(tree.record))
  )
}

function covers(tree: OpenedTree, leaf: string): boolean {
  return (
    Number.isSafeInteger(tree.index) &&
    tree.index >= 0 &&
    tree.index < tree.size &&
    tree.path.length === pathLength(tree.index, tree.size) &&
    verifyInclusion(
      tree.index,
      tree.size,
      leafHash(raw(leaf)),
      tree.path.map(base64),
      raw(tree.root),
    )
  )
}

async function logPosition(
  proof: SealProof,
  trustedLogs: Record<string, string>,
): Promise<number | null> {
  for (const element of proof.log_proofs) {
    if (element.anchor_type !== undefined && element.anchor_type !== 'atrib-log') continue
    const key = trustedLogs[element.log_id]
    if (key === undefined) continue
    const checked = await verifyOperatorCheckpoint(element.checkpoint, {
      name: element.log_id,
      publicKey: new Uint8Array(Buffer.from(key, 'base64url')),
    })
    if (!checked.valid) continue
    const { treeSize, rootHash } = checked.checkpoint
    const path = element.inclusion_proof.map(base64)
    if (
      element.log_index < treeSize &&
      path.length === pathLength(element.log_index, treeSize) &&
      verifyInclusion(
        element.log_index,
        treeSize,
        leafHash(entryBytes(proof.seal.record)),
        path,
        rootHash,
      )
    ) {
      return element.log_index
    }
  }
  return null
}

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
    typeof value.root === 'string' &&
    HASH.test(value.root) &&
    Number.isSafeInteger(value.size) &&
    Number.isSafeInteger(value.index) &&
    Array.isArray(value.path) &&
    value.path.every((item) => typeof item === 'string')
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
  const index = await logPosition(proof, trustedLogs)
  if (index === null) return no('seal_not_in_log')
  const sealTime = proof.seal.record.timestamp
  const size = proof.seal.size
  return {
    valid: true,
    errors: [],
    log_index: index,
    batch_size: proof.batch.size,
    batch_key: proof.batch.record.creator_key,
    seal_key: proof.seal.record.creator_key,
    seal_time_claim_ms: sealTime,
    seal_padded: size >= MIN_SEAL_SIZE && Number.isInteger(Math.log2(size)),
    sealed_late: sealTime - record.timestamp > LATE_MS,
    record_after_seal: record.timestamp - sealTime > SKEW_MS,
  }
}

/** §2.13.6: how two batch records on one context relate. */
export function batchRelation(a: AtribRecord, b: AtribRecord): 'linked' | 'gap' | 'fork' {
  if (a.chain_root === b.chain_root && recordHash(a) !== recordHash(b)) return 'fork'
  return b.chain_root === recordHash(a) ? 'linked' : 'gap'
}

/**
 * §2.13.7: what a producer does with a record it signed. A revocation is one
 * its signer has decided to publish.
 */
export function publicationAction(
  level: string | null,
  hasService: boolean,
  eventType: string,
): 'hold' | 'seal' | 'submit' {
  const effective = level ?? 'sealed'
  if (eventType === REVOCATION_TYPE) return 'submit'
  if (effective !== 'sealed' && effective !== 'public') return 'hold'
  if (eventType === BATCH_TYPE) return hasService ? 'seal' : 'hold'
  if (effective === 'public' || eventType === TRANSACTION_TYPE) return 'submit'
  return hasService ? 'seal' : 'hold'
}
