/**
 * Generate spec §1.9 conformance corpus fixtures.
 *
 * Run with: pnpm --filter @atrib/log-dev tsx scripts/generate-conformance-1.9.ts
 *
 * Output: spec/conformance/1.9/cases/*.json + manifest.json
 *
 * Two case families:
 *
 *   1. The verification_state pair: pre-revocation-record (signed before
 *      revocation, retains 'signature_valid') + post-revocation-record
 *      (signed after, becomes 'revoked_after_revocation'). These exercise
 *      the verification_state flip that is §1.9.3's central contract.
 *   2. Revoker authorization (`kind: "revoker_authorization"`), §1.9.2
 *      rules 1 and 2. Rule 2 cases carry the portable evidence for one
 *      anchored directory state: a signed `directory_anchor` body, its log
 *      proof bundle under a signed checkpoint, and the directory's lookup
 *      of the revoked key at that anchor's epoch. The directory is the
 *      in-process AKD from @atrib/directory (HardCodedAkdVRF), so roots and
 *      proofs are real; the log is a local RFC 6962 tree.
 *
 * The seed and timestamps are hardcoded so successive regenerations
 * produce byte-identical files unless the inputs change.
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import * as ed from '@noble/ed25519'
import {
  AtribDirectory,
  directoryVrfPublicKey,
  signClaim,
  type IdentityClaim,
} from '@atrib/directory'
import {
  base64urlEncode,
  canonicalRecord,
  computeInclusionProof,
  computeRoot,
  genesisChainRoot,
  getPublicKey,
  leafHash,
  serializeEntry,
  signRecord,
  type AtribRecord,
} from '@atrib/mcp'
import { sha256, sha512 } from '@noble/hashes/sha2.js'

// @noble/ed25519 v3 needs sha512 wired via the hashes object (same wiring
// as packages/mcp/src/signing.ts; repeated here because pnpm may give this
// script its own module instance).
ed.hashes.sha512 = sha512
ed.hashes.sha512Async = (m: Uint8Array) => Promise.resolve(sha512(m))

const ALICE_SEED = new Uint8Array(32).fill(0x11)
const REFERENCE_TIME_MS = Date.UTC(2026, 0, 1, 0, 0, 0)
const CONTEXT_ID = '11111111111111111111111111111111'

const EMERGENCY_SEED = new Uint8Array(32).fill(0x33)
const STRANGER_SEED = new Uint8Array(32).fill(0x44)
const DIRECTORY_OPERATOR_SEED = new Uint8Array(32).fill(0x55)
const LOG_SEED = new Uint8Array(32).fill(0x66)
const DIRECTORY_ORIGIN = 'directory.conformance.atrib.test/v6'
const LOG_ORIGIN = 'log.conformance.atrib.test/v1'
const DIRECTORY_ANCHOR_URI = 'https://atrib.dev/v1/types/directory_anchor'
const KEY_REVOCATION_URI = 'https://atrib.dev/v1/types/key_revocation'
const utf8 = new TextEncoder()

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS_ROOT = resolve(HERE, '../../../spec/conformance/1.9')
const CASES_DIR = join(CORPUS_ROOT, 'cases')

mkdirSync(CASES_DIR, { recursive: true })

function recordHash(record: AtribRecord): string {
  return 'sha256:' + Buffer.from(sha256(canonicalRecord(record))).toString('hex')
}

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex')
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64')
}

/**
 * JCS (RFC 8785) for the objects this script signs: string and integer
 * values, nested objects, no arrays. Sorted keys and JSON.stringify
 * escaping give the same bytes.
 */
function jcs(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${jcs(obj[k])}`)
    .join(',')}}`
}

interface AnchorBody {
  chain_root: string
  content_id: string
  context_id: string
  creator_key: string
  event_type: string
  metadata: { directory_origin: string; directory_root: string; directory_epoch: number }
  spec_version: string
  timestamp: number
  signature: string
}

/** §6.2.4 directory_anchor body, built the way services/directory-node does. */
async function buildAnchor(
  operatorKey: string,
  epoch: number,
  rootHex: string,
  timestamp: number,
  previousAnchorHash: string | null,
): Promise<{ body: AnchorBody; hash: string }> {
  const contextId = hex(sha256(utf8.encode(DIRECTORY_ORIGIN))).slice(0, 32)
  const unsigned = {
    chain_root: previousAnchorHash ?? 'sha256:' + hex(sha256(utf8.encode(contextId))),
    content_id: 'sha256:' + hex(sha256(utf8.encode(`${DIRECTORY_ORIGIN}:directory_anchor`))),
    context_id: contextId,
    creator_key: operatorKey,
    event_type: DIRECTORY_ANCHOR_URI,
    metadata: { directory_origin: DIRECTORY_ORIGIN, directory_root: rootHex, directory_epoch: epoch },
    spec_version: 'atrib/1.0',
    timestamp,
  }
  const sig = await ed.signAsync(utf8.encode(jcs(unsigned)), DIRECTORY_OPERATOR_SEED)
  const body = { ...unsigned, signature: base64urlEncode(sig) }
  return { body, hash: 'sha256:' + hex(sha256(utf8.encode(jcs(body)))) }
}

/** §2.5 log entry bytes for a record hash plus its commitment fields. */
function entryBytes(
  hash: string,
  fields: { creator_key: string; context_id: string; timestamp: number; event_type: string },
): Uint8Array {
  return serializeEntry({
    record_hash_hex: hash.slice('sha256:'.length),
    creator_key_b64url: fields.creator_key,
    context_id: fields.context_id,
    timestamp: fields.timestamp,
    event_type: fields.event_type,
  })
}

/** §2.4.2 key_id = SHA-256(key_name || 0x0A || 0x01 || public_key_bytes)[:4] */
function checkpointKeyId(origin: string, publicKey: Uint8Array): Uint8Array {
  const name = utf8.encode(origin)
  const preimage = new Uint8Array(name.length + 2 + publicKey.length)
  preimage.set(name, 0)
  preimage[name.length] = 0x0a
  preimage[name.length + 1] = 0x01
  preimage.set(publicKey, name.length + 2)
  return sha256(preimage).slice(0, 4)
}

/** A `GET /v1/proof/<hash>` bundle for leaf `index` under a signed checkpoint. */
async function proofBundle(
  leaves: Uint8Array[],
  index: number,
  logPub: Uint8Array,
): Promise<{ log_index: number; checkpoint: string; inclusion_proof: string[]; leaf_hash: string }> {
  const body = `${LOG_ORIGIN}\n${leaves.length}\n${b64(computeRoot(leaves))}\n`
  const sig = await ed.signAsync(utf8.encode(body), LOG_SEED)
  const keyId = checkpointKeyId(LOG_ORIGIN, logPub)
  const payload = new Uint8Array(keyId.length + sig.length)
  payload.set(keyId, 0)
  payload.set(sig, keyId.length)
  return {
    log_index: index,
    checkpoint: `${body}\n— ${LOG_ORIGIN} ${b64(payload)}\n`,
    inclusion_proof: computeInclusionProof(index, leaves).map(b64),
    leaf_hash: b64(leafHash(leaves[index] as Uint8Array)),
  }
}

/**
 * §1.9.2 revoker-authorization cases. The owner (alice) publishes a claim
 * without emergency keys (epoch 1), then one listing the emergency key
 * (epoch 2). Each epoch is anchored. The emergency key later signs a
 * `compromise` revocation of alice's key.
 */
async function revokerAuthorizationCases(
  aliceKey: string,
  successorKey: string,
): Promise<{ name: string; body: Record<string, unknown> }[]> {
  const emergencyKey = base64urlEncode(await getPublicKey(EMERGENCY_SEED))
  const strangerKey = base64urlEncode(await getPublicKey(STRANGER_SEED))
  const operatorKey = base64urlEncode(await ed.getPublicKeyAsync(DIRECTORY_OPERATOR_SEED))
  const logPub = await ed.getPublicKeyAsync(LOG_SEED)
  const vrfKey = await directoryVrfPublicKey()

  const claimV1 = await signClaim(
    {
      creator_key: aliceKey,
      claim_type: 'self_attested',
      claim_method: 'self',
      claim_subject: { display_name: 'alice' },
    },
    ALICE_SEED,
  )
  const claimV2 = await signClaim(
    {
      creator_key: aliceKey,
      claim_type: 'self_attested',
      claim_method: 'self',
      claim_subject: { display_name: 'alice' },
      emergency_keys: [emergencyKey],
    },
    ALICE_SEED,
  )

  // Epoch 1 from a directory that holds only the first publish; epoch 2
  // from one that holds both. Replay is deterministic, so this is the
  // lookup a directory replayed to epoch 1 serves for `?at=1`.
  const atEpoch1 = await AtribDirectory.create()
  await atEpoch1.publishSigned(claimV1)
  const atEpoch2 = await AtribDirectory.create()
  await atEpoch2.publishSigned(claimV1)
  await atEpoch2.publishSigned(claimV2)
  const snap1 = await atEpoch1.currentSnapshot()
  const snap2 = await atEpoch2.currentSnapshot()
  const lookup1 = await atEpoch1.lookup(aliceKey)
  const lookup2 = await atEpoch2.lookup(aliceKey)
  if (snap1.epoch !== 1 || snap2.epoch !== 2 || lookup1.version !== 1 || lookup2.version !== 2) {
    throw new Error('directory epochs or versions are not the expected 1 and 2')
  }

  const anchor1 = await buildAnchor(operatorKey, 1, snap1.root_hash, REFERENCE_TIME_MS + 10_000, null)
  const anchor2 = await buildAnchor(
    operatorKey,
    2,
    snap2.root_hash,
    REFERENCE_TIME_MS + 11_000,
    anchor1.hash,
  )

  async function revocation(
    seed: Uint8Array,
    signerKey: string,
    reason: string,
    fields: Record<string, string>,
    contentByte: string,
  ): Promise<AtribRecord> {
    return signRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:' + contentByte.repeat(32),
        creator_key: signerKey,
        chain_root: genesisChainRoot(CONTEXT_ID),
        event_type: KEY_REVOCATION_URI,
        context_id: CONTEXT_ID,
        timestamp: REFERENCE_TIME_MS + 20_000,
        revoked_key: aliceKey,
        revocation_reason: reason,
        ...fields,
        signature: '',
      } as unknown as AtribRecord,
      seed,
    )
  }

  const emergencyRevocation = await revocation(
    EMERGENCY_SEED,
    emergencyKey,
    'compromise',
    { emergency_signed_by: emergencyKey },
    'e0',
  )

  // Log A: anchor 1, anchor 2, then the revocation. Log B puts the
  // revocation between the two anchors, so the anchor that lists the
  // emergency key comes after it.
  const anchorEntry = (a: { body: AnchorBody; hash: string }): Uint8Array =>
    entryBytes(a.hash, { ...a.body, event_type: DIRECTORY_ANCHOR_URI })
  const revocationEntry = entryBytes(recordHash(emergencyRevocation), emergencyRevocation)
  const logA = [anchorEntry(anchor1), anchorEntry(anchor2), revocationEntry]
  const logB = [anchorEntry(anchor1), revocationEntry, anchorEntry(anchor2)]

  const b64u = (bytes: Uint8Array): string => base64urlEncode(bytes)
  const evidence = async (
    anchor: { body: AnchorBody },
    leaves: Uint8Array[],
    index: number,
    lookup: { claim: IdentityClaim | null; version: number | null; proof: Uint8Array; epoch: number },
    claimOverride?: IdentityClaim,
  ): Promise<Record<string, unknown>> => ({
    anchor: anchor.body,
    anchor_proof: await proofBundle(leaves, index, logPub),
    lookup: {
      claim: claimOverride ?? lookup.claim,
      version: lookup.version,
      proof: b64u(lookup.proof),
      epoch: lookup.epoch,
    },
  })

  const trust = {
    directory_operator_key: operatorKey,
    directory_origin: DIRECTORY_ORIGIN,
    log_checkpoint_key: { name: LOG_ORIGIN, public_key_b64u: b64u(logPub) },
    directory_vrf_public_key_b64u: b64u(vrfKey),
  }
  const registered = await evidence(anchor2, logA, 1, lookup2)

  const make = (
    name: string,
    description: string,
    input: Record<string, unknown>,
    expected: Record<string, unknown>,
  ): { name: string; body: Record<string, unknown> } => ({
    name,
    body: {
      name,
      spec_section: '1.9',
      kind: 'revoker_authorization',
      description,
      input: { trust, ...input },
      expected,
    },
  })

  return [
    make(
      'valid-rotation',
      'Rule 1: a rotation signed by the key being retired, naming a successor.',
      {
        revocation: await revocation(ALICE_SEED, aliceKey, 'rotation', { successor_key: successorKey }, 'c1'),
        revocation_log_index: 2,
      },
      { authorized: true, rule: 'retired_key' },
    ),
    make(
      'valid-retirement',
      'Rule 1: a retirement signed by the key being retired, with no successor.',
      { revocation: await revocation(ALICE_SEED, aliceKey, 'retirement', {}, 'c2'), revocation_log_index: 2 },
      { authorized: true, rule: 'retired_key' },
    ),
    make(
      'valid-compromise-emergency',
      'Rule 2: a compromise revocation signed by an emergency key that the ' +
        "revoked key's claim listed in a directory state anchored at a lower log index.",
      { revocation: emergencyRevocation, revocation_log_index: 2, emergency_registration: registered },
      { authorized: true, rule: 'emergency_key' },
    ),
    make(
      'invalid-wrong-signer',
      'Signed by an unrelated key with no rule 2, 3 or 4 field: no authorization path.',
      { revocation: await revocation(STRANGER_SEED, strangerKey, 'compromise', {}, 'c3'), revocation_log_index: 2 },
      { authorized: false, reason: 'no_authorization_path' },
    ),
    make(
      'invalid-emergency-wrong-signer',
      'An unrelated key claims to be an emergency key. The anchored claim lists a different key.',
      {
        revocation: await revocation(
          STRANGER_SEED,
          strangerKey,
          'compromise',
          { emergency_signed_by: strangerKey },
          'c4',
        ),
        revocation_log_index: 2,
        emergency_registration: registered,
      },
      { authorized: false, reason: 'emergency_emergency_key_not_registered' },
    ),
    make(
      'invalid-emergency-not-registered',
      'The evidence is the epoch-1 state, whose claim lists no emergency key.',
      {
        revocation: emergencyRevocation,
        revocation_log_index: 2,
        emergency_registration: await evidence(anchor1, logA, 0, lookup1),
      },
      { authorized: false, reason: 'emergency_emergency_key_not_registered' },
    ),
    make(
      'invalid-emergency-registered-after-revocation',
      'The anchor that lists the emergency key sits after the revocation in the log.',
      {
        revocation: emergencyRevocation,
        revocation_log_index: 1,
        emergency_registration: await evidence(anchor2, logB, 2, lookup2),
      },
      { authorized: false, reason: 'emergency_anchor_not_before_revocation' },
    ),
    make(
      'invalid-emergency-for-non-compromise',
      'Rule 2 covers compromise only: an emergency key signing a rotation is rejected.',
      {
        revocation: await revocation(
          EMERGENCY_SEED,
          emergencyKey,
          'rotation',
          { emergency_signed_by: emergencyKey, successor_key: successorKey },
          'c5',
        ),
        revocation_log_index: 2,
        emergency_registration: registered,
      },
      { authorized: false, reason: 'emergency_reason_not_permitted' },
    ),
    make(
      'invalid-emergency-claim-not-proved',
      'The epoch-1 proof served with the epoch-2 claim: the proof commits to other claim bytes.',
      {
        revocation: emergencyRevocation,
        revocation_log_index: 2,
        emergency_registration: {
          ...(await evidence(anchor1, logA, 0, lookup1, claimV2)),
        },
      },
      { authorized: false, reason: 'emergency_claim_not_proved' },
    ),
    make(
      'invalid-emergency-no-evidence',
      'A rule 2 record with no registration evidence is not authorized.',
      { revocation: emergencyRevocation, revocation_log_index: 2 },
      { authorized: false, reason: 'emergency_registration_not_resolved' },
    ),
  ]
}

async function main(): Promise<void> {
  const alicePub = await getPublicKey(ALICE_SEED)
  const aliceKey = base64urlEncode(alicePub)
  const successorSeed = new Uint8Array(32).fill(0x22)
  const successorPub = await getPublicKey(successorSeed)
  const successorKey = base64urlEncode(successorPub)

  // The records form a 4-step sequence. log_index ordering is:
  //   0: a tool_call by Alice (pre-revocation)
  //   1: another tool_call by Alice (pre-revocation)
  //   2: key_revocation by Alice (the act of retirement)
  //   3: a tool_call by Alice (post-revocation; should flip)

  const r0 = await signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'a0'.repeat(32),
      creator_key: aliceKey,
      chain_root: genesisChainRoot(CONTEXT_ID),
      event_type: 'https://atrib.dev/v1/types/tool_call',
      context_id: CONTEXT_ID,
      timestamp: REFERENCE_TIME_MS + 1000,
      signature: '',
    },
    ALICE_SEED,
  )

  const r1 = await signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'a1'.repeat(32),
      creator_key: aliceKey,
      chain_root: genesisChainRoot(CONTEXT_ID),
      event_type: 'https://atrib.dev/v1/types/tool_call',
      context_id: CONTEXT_ID,
      timestamp: REFERENCE_TIME_MS + 2000,
      signature: '',
    },
    ALICE_SEED,
  )

  // §1.9.1 revocation record. extra fields (revoked_key, revocation_reason,
  // successor_key) are part of the canonical body; signRecord canonicalizes
  // the full record including those fields, so the signature covers them.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const revocation = await signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'r0'.repeat(32),
      creator_key: aliceKey,
      chain_root: genesisChainRoot(CONTEXT_ID),
      event_type: 'https://atrib.dev/v1/types/key_revocation',
      context_id: CONTEXT_ID,
      timestamp: REFERENCE_TIME_MS + 3000,
      revoked_key: aliceKey,
      revocation_reason: 'rotation',
      successor_key: successorKey,
      signature: '',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    ALICE_SEED,
  )

  const r3 = await signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'a3'.repeat(32),
      creator_key: aliceKey,
      chain_root: genesisChainRoot(CONTEXT_ID),
      event_type: 'https://atrib.dev/v1/types/tool_call',
      context_id: CONTEXT_ID,
      timestamp: REFERENCE_TIME_MS + 4000,
      signature: '',
    },
    ALICE_SEED,
  )

  const sequence = [
    { log_index: 0, record: r0, comment: 'pre-revocation tool_call by Alice' },
    { log_index: 1, record: r1, comment: 'pre-revocation tool_call by Alice' },
    { log_index: 2, record: revocation, comment: 'key_revocation by Alice (rotation)' },
    { log_index: 3, record: r3, comment: 'post-revocation tool_call by Alice' },
  ]

  const preCase = {
    name: 'pre-revocation-record',
    spec_section: '1.9',
    description:
      'A record signed by the retired key with log_index < revocation log_index ' +
      'retains its original verification_state. Past attribution remains valid ' +
      'after revocation.',
    input: {
      log_entries: sequence,
      directory_state: { note: 'directory not consulted for this verification step' },
    },
    expected: {
      record_hashes: {
        '0': recordHash(r0),
        '1': recordHash(r1),
        '2': recordHash(revocation),
        '3': recordHash(r3),
      },
      verification_states: {
        '0': 'signature_valid',
        '1': 'signature_valid',
        '2': 'signature_valid',
        '3': 'revoked_after_revocation',
      },
    },
  }

  const postCase = {
    name: 'post-revocation-record',
    spec_section: '1.9',
    description:
      'A record signed by the retired key with log_index > revocation log_index ' +
      'is flagged revoked_after_revocation per §1.9.3. The signature is still ' +
      'valid cryptographically but the record MUST NOT contribute to attribution.',
    input: {
      log_entries: sequence,
      directory_state: { note: 'directory not consulted for this verification step' },
    },
    expected: {
      record_hashes: {
        '0': recordHash(r0),
        '1': recordHash(r1),
        '2': recordHash(revocation),
        '3': recordHash(r3),
      },
      verification_states: {
        '0': 'signature_valid',
        '1': 'signature_valid',
        '2': 'signature_valid',
        '3': 'revoked_after_revocation',
      },
    },
  }

  writeFileSync(join(CASES_DIR, 'pre-revocation-record.json'), JSON.stringify(preCase, null, 2) + '\n')
  writeFileSync(join(CASES_DIR, 'post-revocation-record.json'), JSON.stringify(postCase, null, 2) + '\n')

  const authorization = await revokerAuthorizationCases(aliceKey, successorKey)
  for (const c of authorization) {
    writeFileSync(join(CASES_DIR, `${c.name}.json`), JSON.stringify(c.body, null, 2) + '\n')
  }

  const manifest = {
    spec_section: '1.9',
    generated_at: REFERENCE_TIME_MS,
    cases: [
      { file: 'cases/pre-revocation-record.json', name: 'pre-revocation-record' },
      { file: 'cases/post-revocation-record.json', name: 'post-revocation-record' },
      ...authorization.map((c) => ({
        file: `cases/${c.name}.json`,
        name: c.name,
        kind: 'revoker_authorization',
      })),
    ],
    keys: {
      alice_pubkey: aliceKey,
      successor_pubkey: successorKey,
    },
    note:
      'pre-revocation-record and post-revocation-record share an identical input sequence; ' +
      'they exist as two named cases so an implementation can identify which expected ' +
      'verification_state contract it failed to satisfy. The revoker_authorization cases ' +
      'check §1.9.2 rules 1 and 2; each carries its own trust roots, and rule 2 cases carry ' +
      'one anchored directory state as evidence. They check who may sign a revocation, not ' +
      "the record's own signature (§1.4.3).",
  }

  writeFileSync(join(CORPUS_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')

  console.log('Generated spec/conformance/1.9/ corpus:')
  console.log('  cases/pre-revocation-record.json')
  console.log('  cases/post-revocation-record.json')
  for (const c of authorization) console.log(`  cases/${c.name}.json`)
  console.log('  manifest.json')
}

void main()
