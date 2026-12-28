/**
 * Generate the sealed-commitment conformance corpus (spec §2.13, D206).
 *
 * Run with: pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-2.13.ts
 *
 * Output: spec/conformance/2.13/cases/*.json + manifest.json
 *
 * Every record signature, Merkle path, log entry and log checkpoint is real.
 * Seeds and timestamps are fixed, so a second run writes the same bytes.
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as ed from '@noble/ed25519'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import {
  base64urlEncode,
  canonicalRecord,
  computeContentId,
  computeInclusionProof,
  computeRoot,
  genesisChainRoot,
  getPublicKey,
  hexDecode,
  hexEncode,
  issueDelegationCertificate,
  serializeEntry,
  signRecord,
  type AtribRecord,
} from '@atrib/mcp'

ed.hashes.sha512 = sha512

const BATCH_TYPE = 'https://atrib.dev/v1/types/record_batch'
const SEAL_TYPE = 'https://atrib.dev/v1/types/seal'
const TRANSACTION_TYPE = 'https://atrib.dev/v1/types/transaction'
const DIRECTORY_ANCHOR_TYPE = 'https://atrib.dev/v1/types/directory_anchor'
const REVOCATION_TYPE = 'https://atrib.dev/v1/types/key_revocation'
const OBSERVATION_TYPE = 'https://atrib.dev/v1/types/observation'
const T0 = Date.UTC(2026, 11, 1, 9, 0, 0)
const MINUTE = 60_000
const SEAL_SIZE = 256
const LOG_ORIGIN = 'log.example.test/v1'
const OTHER_LOG_ORIGIN = 'log.other.test/v1'

const seed = (first: number): Uint8Array => Uint8Array.from({ length: 32 }, (_, i) => first + i)
const SEEDS = {
  machine: seed(1),
  session: seed(33),
  batch: seed(65),
  otherMachine: seed(97),
  otherBatch: seed(129),
  service: seed(161),
  log: seed(193),
  otherLog: seed(3),
  secondBatch: seed(5),
}

const BATCH_CONTEXT = 'b1'.repeat(16)
const OTHER_BATCH_CONTEXT = 'b2'.repeat(16)
const SEAL_CONTEXT = '5e'.repeat(16)
const SESSION_CONTEXT = 'a1'.repeat(16)

const here = dirname(fileURLToPath(import.meta.url))
const CORPUS = resolve(here, '../../../spec/conformance/2.13')
mkdirSync(join(CORPUS, 'cases'), { recursive: true })

const utf8 = new TextEncoder()
const hex = (b: Uint8Array): string => hexEncode(b)
const b64 = (b: Uint8Array): string => Buffer.from(b).toString('base64')
const ref = (record: AtribRecord): string => `sha256:${hex(sha256(canonicalRecord(record)))}`
const raw = (hash: string): Uint8Array => hexDecode(hash.slice('sha256:'.length))
const label = (text: string): string => `sha256:${hex(sha256(utf8.encode(text)))}`

/** §2.3.1: the 90 bytes the log stores for a record. */
const entryBytes = (record: AtribRecord): Uint8Array =>
  serializeEntry({
    record_hash_hex: ref(record).slice('sha256:'.length),
    creator_key_b64url: record.creator_key,
    context_id: record.context_id,
    timestamp: record.timestamp,
    event_type: record.event_type,
  })

/** §2.13.2: the commitment both record kinds carry in args_hash. JCS sorts root before size. */
const treeCommitment = (root: string, size: number): string => label(JSON.stringify({ root, size }))

const treeRoot = (leaves: string[]): string =>
  leaves.length === 0
    ? `sha256:${hex(sha256(new Uint8Array(0)))}`
    : `sha256:${hex(computeRoot(leaves.map(raw)))}`

const treePath = (leaves: string[], index: number): string[] =>
  computeInclusionProof(index, leaves.map(raw)).map(b64)

interface TreeRecord {
  record: AtribRecord
  leaves: string[]
}

async function signTree(options: {
  type: string
  key: Uint8Array
  context: string
  prior?: AtribRecord
  timestamp: number
  leaves: string[]
  extra?: Partial<AtribRecord> & { delegation_cert_hash?: string }
}): Promise<TreeRecord> {
  const record = await signRecord(
    {
      spec_version: 'atrib/1.0',
      creator_key: base64urlEncode(await getPublicKey(options.key)),
      chain_root: options.prior ? ref(options.prior) : genesisChainRoot(options.context),
      event_type: options.type,
      context_id: options.context,
      timestamp: options.timestamp,
      args_hash: treeCommitment(treeRoot(options.leaves), options.leaves.length),
      ...options.extra,
      signature: '',
    } as AtribRecord,
    options.key,
  )
  return { record, leaves: options.leaves }
}

const opened = (tree: TreeRecord, leaf: string) => {
  const index = tree.leaves.indexOf(leaf)
  return {
    record: tree.record,
    root: treeRoot(tree.leaves),
    size: tree.leaves.length,
    index,
    path: treePath(tree.leaves, index),
  }
}

/** A seal's leaves: the waiting hashes at scattered positions among random ones. */
function sealLeaves(tag: string, waiting: string[], size = SEAL_SIZE): string[] {
  const leaves = Array.from({ length: size }, (_, i) => label(`filler ${tag} ${i}`))
  waiting.forEach((hash, i) => {
    leaves[(i * 97 + 41) % size] = hash
  })
  return leaves
}

type OpenedTree = ReturnType<typeof opened>
interface EditableProof {
  proof_type: string
  note?: string
  record_hash: string
  batch: OpenedTree
  seal: OpenedTree
  log_proofs: unknown
}

interface Log {
  entries: Uint8Array[]
  add(record: AtribRecord): number
  prove(index: number): Promise<Record<string, unknown>>
}

function makeLog(origin = LOG_ORIGIN, key = SEEDS.log): Log {
  const entries: Uint8Array[] = []
  return {
    entries,
    add(record) {
      entries.push(entryBytes(record))
      return entries.length - 1
    },
    async prove(index) {
      const body = `${origin}\n${entries.length}\n${b64(computeRoot(entries))}\n`
      const publicKey = await getPublicKey(key)
      // C2SP signed-note key id: first 4 bytes of SHA-256(name || 0x0A || 0x01 || key).
      const keyId = sha256(
        Uint8Array.from([...utf8.encode(origin), 0x0a, 0x01, ...publicKey]),
      ).slice(0, 4)
      const signature = await ed.signAsync(utf8.encode(body), key)
      const line = `\u2014 ${origin} ${b64(Uint8Array.from([...keyId, ...signature]))}`
      return {
        log_id: origin,
        log_index: index,
        checkpoint: `${body}\n${line}\n`,
        inclusion_proof: computeInclusionProof(index, entries).map(b64),
      }
    },
  }
}

const manifest: { file: string; name: string }[] = []
function writeCase(
  name: string,
  description: string,
  input: Record<string, unknown>,
  expected: Record<string, unknown>,
): void {
  manifest.push({ file: `cases/${name}.json`, name })
  const body = { name, spec_section: '2.13', description, input, expected }
  writeFileSync(join(CORPUS, 'cases', `${name}.json`), JSON.stringify(body, null, 2) + '\n')
}

async function main(): Promise<void> {
  const sessionKey = base64urlEncode(await getPublicKey(SEEDS.session))
  const logKey = base64urlEncode(await getPublicKey(SEEDS.log))
  const observe = (index: number, timestamp: number, chain: string) =>
    signRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: computeContentId('https://tools.example.test', `step_${index}`),
        creator_key: sessionKey,
        chain_root: chain,
        event_type: OBSERVATION_TYPE,
        context_id: SESSION_CONTEXT,
        timestamp,
        signature: '',
      } as AtribRecord,
      SEEDS.session,
    )

  const issue = async (principal: Uint8Array, run: Uint8Array, context: string) =>
    issueDelegationCertificate(principal, {
      run_pubkey: base64urlEncode(await getPublicKey(run)),
      context_id: context,
      not_before: T0 - 60 * MINUTE,
      not_after: T0 + 48 * 60 * MINUTE,
    })

  // One session's records, sealed in the first batch of its machine.
  const records: AtribRecord[] = []
  for (let i = 0; i < 3; i++) {
    records.push(
      await observe(
        i,
        T0 + i * 1000,
        i === 0 ? genesisChainRoot(SESSION_CONTEXT) : ref(records[i - 1]!),
      ),
    )
  }
  const batch1 = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    timestamp: T0 + 60_000,
    leaves: records.map(ref),
  })

  const log = makeLog()
  // Entries that belong to someone else, so the seals are not at index 0.
  for (let i = 0; i < 5; i++) {
    log.add(await observe(100 + i, T0 - (10 - i) * MINUTE, label(`unrelated ${i}`)))
  }

  const seal1 = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    timestamp: T0 + 5 * MINUTE,
    leaves: sealLeaves('one', [ref(batch1.record)]),
  })
  const seal1Index = log.add(seal1.record)
  const revocationIndex = seal1Index + 1
  log.add(await observe(200, T0 + 6 * MINUTE, label('stands in for the revocation')))

  // The next interval holds nobody's hash. It is published all the same.
  const quiet = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    prior: seal1.record,
    timestamp: T0 + 10 * MINUTE,
    leaves: sealLeaves('quiet', []),
  })
  log.add(quiet.record)

  // A one-record batch and an empty one, sealed after the revocation index.
  const lateRecord = await observe(3, T0 + 2000, ref(records[2]!))
  const batch2 = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    prior: batch1.record,
    timestamp: T0 + 26 * 60 * MINUTE,
    leaves: [ref(lateRecord)],
  })
  const batch3 = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    prior: batch2.record,
    timestamp: T0 + 26 * 60 * MINUTE + 1000,
    leaves: [],
  })
  const strangerBatch = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.otherBatch,
    context: OTHER_BATCH_CONTEXT,
    timestamp: T0 + 2 * MINUTE,
    leaves: [ref(records[0]!), label('something else')],
  })
  const seal3 = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    prior: quiet.record,
    timestamp: T0 + 26 * 60 * MINUTE + 5 * MINUTE,
    leaves: sealLeaves('three', [
      ref(batch2.record),
      ref(batch3.record),
      ref(strangerBatch.record),
    ]),
  })
  const seal3Index = log.add(seal3.record)
  const tiny = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    prior: seal3.record,
    timestamp: T0 + 26 * 60 * MINUTE + 10 * MINUTE,
    leaves: sealLeaves('tiny', [ref(batch1.record)], 3),
  })
  const tinyIndex = log.add(tiny.record)

  const proofFor = async (
    record: string,
    batch: TreeRecord,
    seal: TreeRecord,
    index: number,
  ): Promise<Record<string, unknown>> => ({
    proof_type: 'atrib/seal-proof/v1',
    record_hash: record,
    batch: opened(batch, record),
    seal: opened(seal, ref(batch.record)),
    log_proofs: [await log.prove(index)],
  })
  const trust = { trusted_logs: { [LOG_ORIGIN]: logKey } }
  const serviceKey = base64urlEncode(await getPublicKey(SEEDS.service))
  const batchKey = base64urlEncode(await getPublicKey(SEEDS.batch))

  const good = await proofFor(ref(records[1]!), batch1, seal1, seal1Index)
  const goodFacts = {
    log_positions: { [LOG_ORIGIN]: seal1Index },
    batch_size: 3,
    batch_key: batchKey,
    seal_key: serviceKey,
    seal_time_claim_ms: seal1.record.timestamp,
    seal_padded: true,
    sealed_late: false,
    record_after_seal: false,
  }
  const accept = (facts: Record<string, unknown>) => ({ valid: true, errors: [], ...facts })
  const reject = (error: string) => ({ valid: false, errors: [error] })
  const edit = (change: (p: EditableProof) => void): Record<string, unknown> => {
    const copy = structuredClone(good)
    change(copy as unknown as EditableProof)
    return copy
  }

  writeCase(
    'valid-three-record-batch',
    'The middle record of a three-record batch, proved through the batch, the seal and the log. The log position is the seal entry’s index.',
    { record: records[1], proof: good, ...trust },
    accept(goodFacts),
  )

  const lateProof = await proofFor(ref(lateRecord), batch2, seal3, seal3Index)
  writeCase(
    'valid-single-record-batch-sealed-late',
    'A batch of one has an empty path. The record’s own time is more than 24 hours before the seal’s, so sealed_late is true. That is a signal, and the proof stays valid.',
    { record: lateRecord, proof: lateProof, ...trust },
    accept({
      ...goodFacts,
      log_positions: { [LOG_ORIGIN]: seal3Index },
      batch_size: 1,
      seal_time_claim_ms: seal3.record.timestamp,
      sealed_late: true,
    }),
  )

  const early = await observe(4, T0 + 60 * MINUTE, ref(lateRecord))
  const earlyBatch = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    prior: batch3.record,
    timestamp: T0 + 7 * MINUTE,
    leaves: [ref(early)],
  })
  const earlyLog = makeLog()
  const earlySeal = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    timestamp: T0 + 10 * MINUTE,
    leaves: sealLeaves('early', [ref(earlyBatch.record)]),
  })
  const earlyIndex = earlyLog.add(earlySeal.record)
  writeCase(
    'record-time-after-seal',
    'The record claims a time 50 minutes after the seal that covers it. The proof is valid and record_after_seal is true, because the record existed before the time it states.',
    {
      record: early,
      proof: {
        proof_type: 'atrib/seal-proof/v1',
        record_hash: ref(early),
        batch: opened(earlyBatch, ref(early)),
        seal: opened(earlySeal, ref(earlyBatch.record)),
        log_proofs: [await earlyLog.prove(earlyIndex)],
      },
      ...trust,
    },
    accept({
      ...goodFacts,
      log_positions: { [LOG_ORIGIN]: earlyIndex },
      batch_size: 1,
      seal_time_claim_ms: earlySeal.record.timestamp,
      record_after_seal: true,
    }),
  )

  writeCase(
    'seal-too-small',
    'A three-leaf seal still proves the record. seal_padded is false, because its size shows how few hashes shared it.',
    {
      record: records[1],
      proof: await proofFor(ref(records[1]!), batch1, tiny, tinyIndex),
      ...trust,
    },
    accept({
      ...goodFacts,
      log_positions: { [LOG_ORIGIN]: tinyIndex },
      seal_time_claim_ms: tiny.record.timestamp,
      seal_padded: false,
      sealed_late: true,
    }),
  )

  const otherLog = makeLog(OTHER_LOG_ORIGIN, SEEDS.otherLog)
  // Here the revocation came first.
  const otherRevocationIndex = otherLog.add(
    await observe(201, T0 + 4 * MINUTE, label('stands in for the revocation, other log')),
  )
  const otherIndex = otherLog.add(seal1.record)
  const otherCopyIndex = otherLog.add(
    await observe(202, T0 + 8 * MINUTE, label('stands in for a copy of the revocation')),
  )
  const seal1Again = log.add(seal1.record)
  const bothLogs = {
    trusted_logs: {
      [LOG_ORIGIN]: logKey,
      [OTHER_LOG_ORIGIN]: base64urlEncode(await getPublicKey(SEEDS.otherLog)),
    },
  }
  const twoLogs = {
    ...good,
    log_proofs: [
      await log.prove(seal1Again),
      await otherLog.prove(otherIndex),
      await log.prove(seal1Index),
    ],
  }
  writeCase(
    'valid-lowest-position-per-log',
    'The same seal is proved twice in one log and once in another. Each log has its own position, and the lowest index counts whatever the order of the elements.',
    { record: records[1], proof: twoLogs, ...bothLogs },
    accept({
      ...goodFacts,
      log_positions: { [LOG_ORIGIN]: seal1Index, [OTHER_LOG_ORIGIN]: otherIndex },
    }),
  )
  const goodElement = await log.prove(seal1Index)
  const laterElement = await log.prove(seal1Again)
  writeCase(
    'valid-unusable-log-proofs-skipped',
    'Elements that are malformed, of another anchor type, from a log the caller does not trust, or false are skipped. One good element is enough. The elements with a proof member would have given a lower position.',
    {
      record: records[1],
      proof: {
        ...good,
        log_proofs: [
          null,
          { log_id: LOG_ORIGIN },
          { ...goodElement, log_index: String(seal1Index) },
          { ...goodElement, log_index: seal1Index + 0.5 },
          { ...goodElement, log_index: 0 },
          { ...goodElement, checkpoint: 'not a checkpoint' },
          await otherLog.prove(otherIndex),
          {
            anchor_type: 'opentimestamps',
            anchor_id: 'calendar.example.test',
            proof: { ots_b64: '', commitment_hex: '00', status: 'pending' },
          },
          { ...goodElement, proof: {} },
          { ...goodElement, anchor_type: 'atrib-log', proof: {} },
          laterElement,
        ],
      },
      ...trust,
    },
    accept({ ...goodFacts, log_positions: { [LOG_ORIGIN]: seal1Again } }),
  )
  writeCase(
    'reject-first-failure-batch',
    'The batch record was changed after signing and the path is wrong. The batch record comes first in the order of the checks.',
    {
      record: records[1],
      proof: edit((p) => {
        p.batch.record.timestamp += 1
        p.batch.index = 0
      }),
      ...trust,
    },
    reject('batch_invalid'),
  )
  writeCase(
    'reject-first-failure-path',
    'The batch path and the seal size are both wrong. The path comes first in the order of the checks.',
    {
      record: records[1],
      proof: edit((p) => {
        p.batch.index = 0
        p.seal.size = 512
      }),
      ...trust,
    },
    reject('record_not_in_batch'),
  )
  writeCase(
    'reject-malformed-path-encoding',
    'A path element that decodes to 32 bytes but is not padded base64.',
    {
      record: records[1],
      proof: edit((p) => (p.batch.path[0] = p.batch.path[0]!.replace(/=+$/, ''))),
      ...trust,
    },
    reject('malformed'),
  )
  writeCase(
    'reject-malformed-record',
    'An array in place of the batch record.',
    {
      record: records[1],
      proof: edit((p) => (p.batch.record = [] as unknown as AtribRecord)),
      ...trust,
    },
    reject('malformed'),
  )
  writeCase(
    'reject-first-failure',
    'The batch size and the log proof are both wrong. The verifier reports the first failure in the order of the checks.',
    {
      record: records[1],
      proof: edit((p) => {
        p.batch.size = 4
        p.log_proofs = []
      }),
      ...trust,
    },
    reject('batch_invalid'),
  )
  writeCase(
    'reject-malformed-proof-type',
    'A proof of a type the verifier does not know.',
    {
      record: records[1],
      proof: edit((p) => (p.proof_type = 'atrib/seal-proof/v2')),
      ...trust,
    },
    reject('malformed'),
  )
  writeCase(
    'reject-malformed-path',
    'A path element that is not the base64 of 32 bytes.',
    { record: records[1], proof: edit((p) => (p.batch.path[0] = 'AAAA')), ...trust },
    reject('malformed'),
  )
  writeCase(
    'reject-malformed-index',
    'A negative index.',
    { record: records[1], proof: edit((p) => (p.batch.index = -1)), ...trust },
    reject('malformed'),
  )
  writeCase(
    'reject-index-past-size',
    'An index equal to the number of leaves.',
    { record: records[1], proof: edit((p) => (p.batch.index = 3)), ...trust },
    reject('record_not_in_batch'),
  )
  const saltedBatch = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    timestamp: T0 + MINUTE,
    leaves: records.map(ref),
    extra: { args_salt: base64urlEncode(seed(7).slice(0, 16)) },
  })
  writeCase(
    'reject-batch-salted',
    'args_salt says that args_hash is a salted commitment, so a batch record can’t carry it.',
    {
      record: records[1],
      proof: edit((p) => (p.batch = opened(saltedBatch, ref(records[1]!)))),
      ...trust,
    },
    reject('batch_invalid'),
  )
  const notASeal = await signRecord(
    { ...seal1.record, event_type: OBSERVATION_TYPE, signature: '' },
    SEEDS.service,
  )
  writeCase(
    'reject-seal-wrong-event-type',
    'A signed observation with a valid tree commitment is not a seal.',
    { record: records[1], proof: edit((p) => (p.seal.record = notASeal)), ...trust },
    reject('seal_invalid'),
  )
  writeCase(
    'reject-seal-signature',
    'The seal record was changed after signing.',
    { record: records[1], proof: edit((p) => (p.seal.record.timestamp += 1)), ...trust },
    reject('seal_invalid'),
  )
  const saltedSeal = await signTree({
    type: SEAL_TYPE,
    key: SEEDS.service,
    context: SEAL_CONTEXT,
    timestamp: T0 + 5 * MINUTE,
    leaves: seal1.leaves,
    extra: { args_salt: base64urlEncode(seed(7).slice(0, 16)) },
  })
  writeCase(
    'reject-seal-salted',
    'A seal record can’t carry args_salt either.',
    {
      record: records[1],
      proof: edit((p) => (p.seal = opened(saltedSeal, ref(batch1.record)))),
      ...trust,
    },
    reject('seal_invalid'),
  )
  writeCase(
    'reject-malformed-extra-member',
    'A member the format does not define is an error, so nothing unverified travels inside a proof.',
    { record: records[1], proof: edit((p) => (p.note = 'signed by nobody')), ...trust },
    reject('malformed'),
  )
  const altered = { ...records[1]!, timestamp: records[1]!.timestamp + 1 }
  const alteredBatch = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.batch,
    context: BATCH_CONTEXT,
    timestamp: T0 + MINUTE,
    leaves: [ref(altered)],
  })
  writeCase(
    'reject-record-signature',
    'The record was changed after signing and its new hash was put in a batch. Being sealed does not make it signed.',
    {
      record: altered,
      proof: edit((p) => {
        p.record_hash = ref(altered)
        p.batch = opened(alteredBatch, ref(altered))
      }),
      ...trust,
    },
    reject('record_signature_invalid'),
  )
  writeCase(
    'reject-record-hash-mismatch',
    'The proof is genuine but belongs to another record.',
    { record: records[0], proof: good, ...trust },
    reject('record_hash_mismatch'),
  )
  writeCase(
    'reject-record-not-in-batch',
    'The path was made for another position in the same batch.',
    { record: records[1], proof: edit((p) => (p.batch.index = 0)), ...trust },
    reject('record_not_in_batch'),
  )
  writeCase(
    'reject-batch-size-altered',
    'The stated batch size is not the one the batch record commits to, so "one of 3" can’t be shown as "one of 4".',
    { record: records[1], proof: edit((p) => (p.batch.size = 4)), ...trust },
    reject('batch_invalid'),
  )
  const impostor = await signRecord(
    { ...batch1.record, event_type: OBSERVATION_TYPE, signature: '' },
    SEEDS.batch,
  )
  writeCase(
    'reject-batch-wrong-event-type',
    'A signed observation with a valid tree commitment is not a batch record.',
    { record: records[1], proof: edit((p) => (p.batch.record = impostor)), ...trust },
    reject('batch_invalid'),
  )
  writeCase(
    'reject-batch-signature',
    'The batch record was changed after signing.',
    { record: records[1], proof: edit((p) => (p.batch.record.timestamp += 1)), ...trust },
    reject('batch_invalid'),
  )
  writeCase(
    'reject-seal-size-altered',
    'The stated seal size is not the one the seal record commits to.',
    { record: records[1], proof: edit((p) => (p.seal.size = 512)), ...trust },
    reject('seal_invalid'),
  )
  writeCase(
    'reject-batch-not-in-seal',
    'The batch is genuine, but this seal does not cover it.',
    {
      record: lateRecord,
      proof: { ...lateProof, seal: good.seal, log_proofs: good.log_proofs },
      ...trust,
    },
    reject('batch_not_in_seal'),
  )
  writeCase(
    'reject-seal-not-in-log',
    'The log proof is genuine but proves the next seal’s entry.',
    {
      record: records[1],
      proof: edit((p) => (p.log_proofs = lateProof.log_proofs)),
      ...trust,
    },
    reject('seal_not_in_log'),
  )
  writeCase(
    'reject-untrusted-log-key',
    'The log checkpoint does not verify under the key the caller trusts for that log.',
    { record: records[1], proof: good, trusted_logs: { [LOG_ORIGIN]: sessionKey } },
    reject('seal_not_in_log'),
  )
  writeCase(
    'reject-extra-path-element',
    'A path longer than the RFC 6962 path for the stated index and size is refused.',
    {
      record: records[1],
      proof: edit((p) => p.batch.path.push(p.batch.path[0]!)),
      ...trust,
    },
    reject('record_not_in_batch'),
  )

  const hexTrapLeaves = records.map((r) => utf8.encode(ref(r)))
  writeCase(
    'tree-leaves-are-raw-bytes',
    'Leaves are the raw 32 bytes of each record hash. A tree over the "sha256:<hex>" strings has a different root.',
    { leaves: records.map(ref) },
    {
      root: treeRoot(records.map(ref)),
      root_over_strings: `sha256:${hex(computeRoot(hexTrapLeaves))}`,
      args_hash: batch1.record.args_hash,
    },
  )
  writeCase(
    'empty-batch',
    'A batch with no records commits to the RFC 6962 empty-tree root and size 0. It is a valid record that a machine can send on a schedule, so the service can’t tell a quiet interval from a busy one.',
    { record: batch3.record },
    { valid: true, root: treeRoot([]), size: 0 },
  )
  writeCase(
    'seal-entry-shape',
    'The public entries of a seal that covers a batch and of one that covers nothing differ only in the record hash and the timestamp. Both trees have 256 leaves.',
    { busy: seal1.record, quiet: quiet.record },
    {
      busy_entry_hex: hex(entryBytes(seal1.record)),
      quiet_entry_hex: hex(entryBytes(quiet.record)),
      event_type_byte: 0xff,
      size: SEAL_SIZE,
      busy_root: treeRoot(seal1.leaves),
      quiet_root: treeRoot(quiet.leaves),
    },
  )

  const inFirstLog = { [LOG_ORIGIN]: revocationIndex }
  const inBothLogs = { ...inFirstLog, [OTHER_LOG_ORIGIN]: otherRevocationIndex }
  const onlyOtherLog = { ...good, log_proofs: [await otherLog.prove(otherIndex)] }
  const orders = [
    {
      name: 'sealed first',
      record: records[1],
      proof: good,
      revocation_positions: inFirstLog,
      order: 'before',
    },
    {
      name: 'sealed later, with an earlier timestamp',
      record: lateRecord,
      proof: lateProof,
      revocation_positions: inFirstLog,
      order: 'after',
    },
    {
      name: 'record not in the chosen log',
      record: records[1],
      proof: onlyOtherLog,
      revocation_positions: inFirstLog,
      order: 'unknown',
    },
    {
      name: 'revocation not in the chosen log',
      record: records[1],
      proof: twoLogs,
      revocation_positions: { [OTHER_LOG_ORIGIN]: otherRevocationIndex },
      order: 'unknown',
    },
    {
      name: 'sealed again in another log after the revocation there',
      record: records[1],
      proof: twoLogs,
      revocation_positions: inBothLogs,
      order: 'before',
    },
    {
      name: 'revocation copied into another log after the record',
      record: records[1],
      proof: onlyOtherLog,
      revocation_positions: { ...inFirstLog, [OTHER_LOG_ORIGIN]: otherCopyIndex },
      order: 'unknown',
    },
    {
      name: 'revocation in no trusted log',
      record: records[1],
      proof: good,
      revocation_positions: {},
      order: 'no_revocation',
    },
  ]
  writeCase(
    'revocation-order',
    'The order of a sealed record and a revocation comes from order_log, the one log the verifier chose beforehand. The record’s own time and what another log holds say nothing. A revocation with no entry of its own in a trusted log has no effect, so there is nothing to order.',
    {
      order_log: LOG_ORIGIN,
      rows: orders.map(({ order: _order, ...row }) => row),
      ...bothLogs,
    },
    { orders: orders.map(({ order }) => order) },
  )

  const machineKey = base64urlEncode(await getPublicKey(SEEDS.machine))
  const sessionCert = await issue(SEEDS.machine, SEEDS.session, SESSION_CONTEXT)
  const batchCert = await issue(SEEDS.machine, SEEDS.batch, BATCH_CONTEXT)
  const otherCert = await issue(SEEDS.otherMachine, SEEDS.otherBatch, OTHER_BATCH_CONTEXT)
  const certificates = [sessionCert, batchCert, otherCert]
  const machineBatch = await signTree({
    type: BATCH_TYPE,
    key: SEEDS.machine,
    context: BATCH_CONTEXT,
    timestamp: T0 + 2 * MINUTE,
    leaves: records.map(ref),
  })
  const strangerProof = await proofFor(ref(records[0]!), strangerBatch, seal3, seal3Index)
  const signers = [
    { name: 'two keys of one machine', batch: batch1.record, certificates, same: true },
    { name: 'the machine key itself', batch: machineBatch.record, certificates, same: true },
    { name: 'another machine', batch: strangerBatch.record, certificates, same: false },
    { name: 'no certificates', batch: batch1.record, certificates: [], same: false },
  ]
  writeCase(
    'batch-signer-principal',
    'The batch size, gaps and forks speak for the record’s machine only when the batch signer and the record signer resolve to the same principal. A key with no certificate stands for itself. The proof made with another machine’s batch still gives the log position.',
    {
      machine_key: machineKey,
      record: records[0],
      other_machine_proof: strangerProof,
      rows: signers.map(({ name, batch, certificates: certs }) => ({
        name,
        batch,
        certificates: certs,
      })),
      ...trust,
    },
    { proof_valid: true, same_principal: signers.map(({ same }) => same) },
  )

  const secondBatchCert = await issue(SEEDS.machine, SEEDS.secondBatch, BATCH_CONTEXT)
  const strangerCert = await issue(SEEDS.otherMachine, SEEDS.otherBatch, BATCH_CONTEXT)
  const secondAfterFirst = (key: Uint8Array) =>
    signTree({
      type: BATCH_TYPE,
      key,
      context: BATCH_CONTEXT,
      prior: batch1.record,
      timestamp: T0 + 26 * 60 * MINUTE,
      leaves: [label('a different second batch')],
    })
  const forked = await secondAfterFirst(SEEDS.batch)
  const forkedByOtherKey = await secondAfterFirst(SEEDS.secondBatch)
  const stranger = await secondAfterFirst(SEEDS.otherBatch)
  const stream = [batch1.record, batch2.record, batch3.record]
  const rows = [
    { name: 'whole stream', batches: stream, gaps: 0, forks: 0, genesis: true },
    {
      name: 'order shown does not matter',
      batches: [...stream].reverse(),
      gaps: 0,
      forks: 0,
      genesis: true,
    },
    {
      name: 'the same batch twice',
      batches: [...stream, batch1.record],
      gaps: 0,
      forks: 0,
      genesis: true,
    },
    { name: 'from the middle', batches: stream.slice(1), gaps: 0, forks: 0, genesis: false },
    {
      name: 'one skipped',
      batches: [batch1.record, batch3.record],
      gaps: 1,
      forks: 0,
      genesis: true,
    },
    {
      name: 'fork by one key',
      batches: [...stream, forked.record],
      gaps: 0,
      forks: 1,
      genesis: true,
    },
    {
      name: 'fork by two keys of one principal',
      batches: [...stream, forkedByOtherKey.record],
      gaps: 0,
      forks: 1,
      genesis: true,
    },
    {
      name: 'a stranger on the same context is another stream',
      batches: [...stream, stranger.record],
      gaps: 0,
      forks: 0,
      genesis: true,
    },
    {
      name: 'a fork whose shared parent is not shown is no gap',
      batches: [batch2.record, forked.record],
      gaps: 0,
      forks: 1,
      genesis: false,
    },
  ]
  writeCase(
    'batch-stream',
    'Gaps and forks in the stream of the first batch in each row.',
    {
      certificates: [batchCert, secondBatchCert, strangerCert],
      rows: rows.map(({ name, batches }) => ({ name, batches })),
    },
    {
      rows: rows.map(({ gaps, forks, genesis }) => ({ gaps, forks, from_genesis: genesis })),
    },
  )

  const DAY = 24 * 60 * MINUTE
  const facts = [
    { record_before_seal_ms: DAY, size: 256, late: false, after: false, padded: true },
    { record_before_seal_ms: DAY + 1, size: 512, late: true, after: false, padded: true },
    { record_before_seal_ms: -5 * MINUTE, size: 128, late: false, after: false, padded: false },
    { record_before_seal_ms: -5 * MINUTE - 1, size: 384, late: false, after: true, padded: false },
    {
      record_before_seal_ms: 0,
      size: Number.MAX_SAFE_INTEGER,
      late: false,
      after: false,
      padded: false,
    },
  ]
  writeCase(
    'fact-bounds',
    'The bounds behind sealed_late, record_after_seal and seal_padded, at and just past each limit.',
    {
      rows: facts.map(({ record_before_seal_ms, size }) => ({ record_before_seal_ms, size })),
    },
    {
      rows: facts.map(({ late, after, padded }) => ({
        sealed_late: late,
        record_after_seal: after,
        seal_padded: padded,
      })),
    },
  )

  type Action = 'held' | 'sealed' | 'submitted'
  const levels: [string | null, string, Action, boolean?][] = [
    ['off', OBSERVATION_TYPE, 'held'],
    ['sealed', OBSERVATION_TYPE, 'sealed'],
    ['public', OBSERVATION_TYPE, 'submitted'],
    [null, OBSERVATION_TYPE, 'sealed'],
    ['unrecognized', OBSERVATION_TYPE, 'held'],
    ['off', TRANSACTION_TYPE, 'held'],
    ['sealed', TRANSACTION_TYPE, 'submitted'],
    ['public', TRANSACTION_TYPE, 'submitted'],
    ['off', REVOCATION_TYPE, 'submitted', true],
    ['sealed', REVOCATION_TYPE, 'submitted', true],
    ['public', REVOCATION_TYPE, 'submitted', true],
    ['sealed', REVOCATION_TYPE, 'held', false],
    ['public', REVOCATION_TYPE, 'held', false],
    ['sealed', BATCH_TYPE, 'held'],
    ['public', BATCH_TYPE, 'held'],
    ['off', DIRECTORY_ANCHOR_TYPE, 'submitted'],
    ['sealed', DIRECTORY_ANCHOR_TYPE, 'submitted'],
    ['sealed', SEAL_TYPE, 'submitted'],
  ]
  writeCase(
    'publication-level',
    'What happens to a signed record at each level. Null means that no level is configured. signer_publishes says whether the signer of a key_revocation chose to publish it. The directory_anchor and seal rows are the services’ own records.',
    {
      rows: levels.map(([level, event_type, , signer_publishes]) => ({
        level,
        event_type,
        ...(signer_publishes === undefined ? {} : { signer_publishes }),
      })),
    },
    { actions: levels.map(([, , action]) => action) },
  )

  const manifestBody = {
    spec_section: '2.13',
    spec_title: 'Sealed Commitments',
    decision_link: 'D206',
    generator: 'packages/log-dev/scripts/generate-conformance-2.13.ts',
    cases: manifest,
  }
  writeFileSync(join(CORPUS, 'manifest.json'), JSON.stringify(manifestBody, null, 2) + '\n')
  console.log(`wrote ${manifest.length} cases`)
}

await main()
