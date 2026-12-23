// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest'
import * as ed from '@noble/ed25519'
import { sha512 } from '@noble/hashes/sha2.js'
import canonicalize from 'canonicalize'
import {
  base64urlEncode,
  canonicalRecord,
  hexEncode,
  leafHash,
  serializeEntry,
  sha256,
  signRecord,
  signTransactionRecord,
  type AtribRecord,
} from '@atrib/mcp'
import {
  checkpointKeyId,
  createWitnessCosignature,
  handoffClaimsFromEvidencePacket,
  verifyHandoffClaims,
} from '../src/index.js'

ed.hashes.sha512 = sha512

const NOW_MS = Date.now()

function hashJson(value: unknown): string {
  const encoded = canonicalize(value)
  if (encoded === undefined) throw new Error('test value is not JCS-encodable')
  return `sha256:${hexEncode(sha256(new TextEncoder().encode(encoded)))}`
}

function recordHash(record: AtribRecord): string {
  return `sha256:${hexEncode(sha256(canonicalRecord(record)))}`
}

async function buildClaimRecord(seedByte: number, body: unknown): Promise<AtribRecord> {
  const seed = new Uint8Array(32).fill(seedByte)
  const creatorKey = base64urlEncode(await ed.getPublicKeyAsync(seed))
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: hashJson({ claim: 'pattern3', body }),
      creator_key: creatorKey,
      chain_root: 'sha256:' + '1'.repeat(64),
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: '2'.repeat(32),
      timestamp: NOW_MS - 1_000,
      args_hash: hashJson(body),
      signature: '',
    } as AtribRecord,
    seed,
  )
}

async function buildUncommittedClaimRecord(seedByte: number, body: unknown): Promise<AtribRecord> {
  const seed = new Uint8Array(32).fill(seedByte)
  const creatorKey = base64urlEncode(await ed.getPublicKeyAsync(seed))
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: hashJson({ claim: 'pattern3', body }),
      creator_key: creatorKey,
      chain_root: 'sha256:' + '1'.repeat(64),
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: '2'.repeat(32),
      timestamp: NOW_MS - 1_000,
      signature: '',
    } as AtribRecord,
    seed,
  )
}

async function buildMalformedSaltClaimRecord(
  seedByte: number,
  body: unknown,
): Promise<AtribRecord> {
  const seed = new Uint8Array(32).fill(seedByte)
  const creatorKey = base64urlEncode(await ed.getPublicKeyAsync(seed))
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: hashJson({ claim: 'pattern3-malformed-salt', body }),
      creator_key: creatorKey,
      chain_root: 'sha256:' + '1'.repeat(64),
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: '2'.repeat(32),
      timestamp: NOW_MS - 1_000,
      args_hash: 'sha256:' + '0'.repeat(64),
      args_salt: 'not base64url?',
      signature: '',
    } as AtribRecord,
    seed,
  )
}

async function buildFutureClaimRecord(seedByte: number, body: unknown): Promise<AtribRecord> {
  const seed = new Uint8Array(32).fill(seedByte)
  const creatorKey = base64urlEncode(await ed.getPublicKeyAsync(seed))
  return signRecord(
    {
      spec_version: 'atrib/1.0',
      content_id: hashJson({ claim: 'pattern3-future', body }),
      creator_key: creatorKey,
      chain_root: 'sha256:' + '1'.repeat(64),
      event_type: 'https://atrib.dev/v1/types/observation',
      context_id: '2'.repeat(32),
      timestamp: NOW_MS + 60_000,
      args_hash: hashJson(body),
      signature: '',
    } as AtribRecord,
    seed,
  )
}

describe('verifyHandoffClaims', () => {
  it.each(['statement', 'transaction'])('retains a signed %s in a handoff packet', async (kind) => {
    const seed = new Uint8Array(32).fill(11)
    const original = await buildClaimRecord(11, { summary: 'handoff' })
    const { content_id: _contentId, ...statement } = original
    const signed =
      kind === 'statement'
        ? await signRecord(
            { ...statement, event_type: 'https://atrib.dev/evidence/v1/request' },
            seed,
          )
        : await signTransactionRecord(
            { ...original, event_type: 'https://atrib.dev/v1/types/transaction' },
            seed,
          )
    const { signature: _signature, ...transaction } = signed
    const record = (kind === 'statement' ? signed : transaction) as AtribRecord
    const claims = handoffClaimsFromEvidencePacket({ records: [{ record }] })
    expect(claims).toHaveLength(1)
    expect(claims[0]?.record).toEqual(record)
    const result = await verifyHandoffClaims(claims, { trusted_creator_keys: [record.creator_key] })
    expect(result.accepted_record_hashes).toEqual([recordHash(record)])
  })

  it('rejects malformed optional string fields and missing kind-specific fields in packets', async () => {
    const original = await buildClaimRecord(11, {})
    const { signature: _signature, ...transaction } = await signTransactionRecord(
      { ...original, event_type: 'https://atrib.dev/v1/types/transaction' },
      new Uint8Array(32).fill(11),
    )
    const { content_id: _contentId, ...withoutContentId } = transaction
    for (const record of [
      { ...original, content_id: null },
      { ...original, content_id: undefined },
      { ...original, content_id: 7 },
      { ...transaction, signature: null },
      { ...transaction, signature: undefined },
      { ...transaction, signature: 7 },
      { ...transaction, signers: [{ creator_key: original.creator_key, signature: 7 }] },
      { ...transaction, signers: [{ creator_key: 'other', signature: 'sig' }] },
      withoutContentId,
      { ...transaction, event_type: 'https://atrib.dev/evidence/v1/request' },
    ]) {
      const claims = handoffClaimsFromEvidencePacket({
        records: [{ record: record as unknown as AtribRecord }],
      })
      expect(claims).toEqual([])
    }
  })

  it('accepts a fresh trusted claim with matching record hash and body commitment', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([hash])
    expect(result.rejected).toEqual([])
    expect(result.accepted[0]?.record_hash).toBe(hash)
    expect(result.accepted[0]?.signature_ok).toBe(true)
    expect(result.accepted[0]?.body?.args_hash_ok).toBe(true)
  })

  it('rejects a claim without proof when log inclusion is required', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      require_body: true,
      require_body_commitment: true,
      require_log_inclusion: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('proof_missing')
  })

  it('rejects an invalid proof when log inclusion is required', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims(
      [
        {
          record_hash: hash,
          record,
          body,
          proof: {
            log_index: 0,
            checkpoint: 'not a checkpoint',
            inclusion_proof: [],
            leaf_hash: Buffer.alloc(32).toString('base64'),
          },
        },
      ],
      {
        trusted_creator_keys: [record.creator_key],
        require_body: true,
        require_body_commitment: true,
        require_log_inclusion: true,
        now_ms: NOW_MS,
        max_age_ms: 60_000,
      },
    )

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('proof_invalid')
    expect(result.rejected[0]?.proof?.inclusion_ok).toBe(false)
  })

  it('accepts a checkpoint the log signed, wherever its line sits among the others', async () => {
    const record = await buildClaimRecord(11, {})
    const hash = recordHash(record)
    const logSeed = new Uint8Array(32).fill(21)
    const logKey = await ed.getPublicKeyAsync(logSeed)
    const leaf = leafHash(
      serializeEntry({
        record_hash_hex: hash.slice('sha256:'.length),
        creator_key_b64url: record.creator_key,
        context_id: record.context_id,
        timestamp: record.timestamp,
        event_type: record.event_type,
      }),
    )
    const root = Buffer.from(leaf).toString('base64')
    const body = `log.example/v1\n1\n${root}\n`
    const signedBy = async (name: string, seed: Uint8Array) => {
      const key = checkpointKeyId(name, await ed.getPublicKeyAsync(seed))
      const signature = await ed.signAsync(new TextEncoder().encode(body), seed)
      return `\u2014 ${name} ${Buffer.concat([key, signature]).toString('base64')}\n`
    }
    const log = await signedBy('log.example/v1', logSeed)
    const other = await signedBy('other.example', new Uint8Array(32).fill(22))
    const witness = await createWitnessCosignature({
      checkpointBody: body,
      witnessName: 'witness.example',
      privateKey: new Uint8Array(32).fill(23),
    })
    const verify = (lines: string) =>
      verifyHandoffClaims(
        [
          {
            record_hash: hash,
            record,
            proof: {
              log_index: 0,
              checkpoint: `${body}\n${lines}`,
              inclusion_proof: [],
              leaf_hash: root,
            },
          },
        ],
        {
          trusted_creator_keys: [record.creator_key],
          require_log_inclusion: true,
          log_public_key: logKey,
        },
      )

    const filler = 'junk\n'
    for (const lines of [
      filler.repeat(99) + log,
      log,
      log + witness,
      witness + log,
      other + log,
      `junk\n${log}`,
    ]) {
      const result = await verify(lines)
      expect(result.accepted_record_hashes).toEqual([hash])
      expect(result.accepted[0]?.proof?.checkpoint_signature_ok).toBe(true)
    }
    // More lines than a verifier should spend signature checks on.
    const flood = `\u2014 log.example/v1 ${Buffer.alloc(68, 1).toString('base64')}\n`
    for (const lines of [
      flood.repeat(100) + log,
      '',
      witness,
      other + witness,
      log.replace(/ \S+\n$/, ' AAAA\n'),
    ]) {
      const result = await verify(lines)
      expect(result.accepted_record_hashes).toEqual([])
      expect(result.rejected[0]?.rejection_reasons).toContain('proof_invalid')
    }
  })

  it('rejects a missing record for a claimed hash', async () => {
    const hash = 'sha256:' + 'a'.repeat(64)

    const result = await verifyHandoffClaims([{ record_hash: hash }])

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('record_missing')
  })

  it('rejects a record that does not match the claimed hash', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildClaimRecord(11, body)

    const result = await verifyHandoffClaims(
      [{ record_hash: 'sha256:' + 'f'.repeat(64), record, body }],
      {
        trusted_creator_keys: [record.creator_key],
        require_body: true,
        require_body_commitment: true,
        now_ms: NOW_MS,
        max_age_ms: 60_000,
      },
    )

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('record_hash_mismatch')
  })

  it('rejects an uncommitted body when a body commitment is required', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildUncommittedClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('body_commitment_missing')
  })

  it('rejects malformed salted body evidence without throwing', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildMalformedSaltClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('body_hash_mismatch')
  })

  it('rejects future-dated records when a freshness bound is supplied', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildFutureClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('stale')
  })

  it('rejects records outside the allowed context set', async () => {
    const body = { summary: 'Agent A read the tenant logs', ticket: 'SUP-42' }
    const record = await buildClaimRecord(11, body)
    const hash = recordHash(record)

    const result = await verifyHandoffClaims([{ record_hash: hash, record, body }], {
      trusted_creator_keys: [record.creator_key],
      allowed_context_ids: ['3'.repeat(32)],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('wrong_context')
  })

  it('builds claim inputs from D062 mirror envelopes', async () => {
    const body = { summary: 'Agent A prepared a continuation packet', ticket: 'SUP-47' }
    const record = await buildClaimRecord(11, body)
    const hash = recordHash(record)

    const claims = handoffClaimsFromEvidencePacket({
      required_record_hashes: [hash],
      records: [
        {
          record,
          _local: {
            producer: 'atrib-emit',
            content: body,
          },
        },
      ],
    })

    const result = await verifyHandoffClaims(claims, {
      trusted_creator_keys: [record.creator_key],
      allowed_context_ids: [record.context_id],
      require_body: true,
      require_body_commitment: true,
      now_ms: NOW_MS,
      max_age_ms: 60_000,
    })

    expect(claims[0]?.record_hash).toBe(hash)
    expect(result.accepted_record_hashes).toEqual([hash])
    expect(result.rejected).toEqual([])
  })

  it('preserves missing required packet records as verifier rejections', async () => {
    const result = await verifyHandoffClaims(
      handoffClaimsFromEvidencePacket({
        required_record_hashes: ['sha256:' + 'b'.repeat(64)],
        records: [],
      }),
      {
        require_body: true,
        require_log_inclusion: true,
      },
    )

    expect(result.accepted_record_hashes).toEqual([])
    expect(result.rejected[0]?.rejection_reasons).toContain('record_missing')
  })
})
