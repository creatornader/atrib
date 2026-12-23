import { describe, it, expect } from 'vitest'
import * as ed from '@noble/ed25519'
import {
  getPublicKey,
  signRecord,
  signTransactionAttestation,
  signTransactionRecord,
  verifyRecord,
} from '../src/signing.js'
import { base64urlDecode, base64urlEncode } from '../src/base64url.js'
import { canonicalCrossAttestationInput } from '../src/canon.js'
import type { AtribRecord } from '../src/types.js'

async function makeSignedRecord(
  privateKey: Uint8Array,
  overrides?: Partial<AtribRecord>,
): Promise<AtribRecord> {
  const publicKey = await getPublicKey(privateKey)
  const record: AtribRecord = {
    spec_version: 'atrib/1.0',
    content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
    creator_key: base64urlEncode(publicKey),
    chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
    event_type: 'https://atrib.dev/v1/types/tool_call',
    context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
    timestamp: 1743850000000,
    signature: '',
    ...overrides,
  } as AtribRecord
  return signRecord(record, privateKey)
}

describe('signRecord / verifyRecord', () => {
  const privateKey = new Uint8Array(32).fill(1) // deterministic test key

  it('produces a valid signature that verifies', async () => {
    const signed = await makeSignedRecord(privateKey)
    expect(signed.signature).toBeTruthy()
    expect(signed.signature.length).toBe(86) // 64 bytes → 86 base64url chars
    const valid = await verifyRecord(signed)
    expect(valid).toBe(true)
  })

  it('rejects a record with tampered content_id', async () => {
    const signed = await makeSignedRecord(privateKey)
    const tampered = {
      ...signed,
      content_id: 'sha256:0000000000000000000000000000000000000000000000000000000000000000',
    } as AtribRecord
    const valid = await verifyRecord(tampered)
    expect(valid).toBe(false)
  })

  it('rejects a record with tampered timestamp', async () => {
    const signed = await makeSignedRecord(privateKey)
    const tampered = { ...signed, timestamp: 9999999999999 } as AtribRecord
    const valid = await verifyRecord(tampered)
    expect(valid).toBe(false)
  })

  it('rejects a record with wrong creator_key', async () => {
    const signed = await makeSignedRecord(privateKey)
    const otherKey = await getPublicKey(new Uint8Array(32).fill(2))
    const tampered = { ...signed, creator_key: base64urlEncode(otherKey) } as AtribRecord
    const valid = await verifyRecord(tampered)
    expect(valid).toBe(false)
  })

  it('rejects unknown spec_version', async () => {
    const signed = await makeSignedRecord(privateKey)
    const tampered = { ...signed, spec_version: 'atrib/2.0' } as unknown as AtribRecord
    // Re-sign with the wrong spec version. signature will be valid but step 5 rejects
    const resignedTampered = await signRecord(tampered, privateKey)
    const valid = await verifyRecord(resignedTampered)
    expect(valid).toBe(false)
  })

  it('rejects unknown event_type', async () => {
    const signed = await makeSignedRecord(privateKey)
    const tampered = { ...signed, event_type: 'unknown' } as unknown as AtribRecord
    const resignedTampered = await signRecord(tampered, privateKey)
    const valid = await verifyRecord(resignedTampered)
    expect(valid).toBe(false)
  })

  it('rejects timestamp more than 5 minutes in the future', async () => {
    const futureTimestamp = Date.now() + 6 * 60 * 1000
    const signed = await makeSignedRecord(privateKey, { timestamp: futureTimestamp })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(false)
  })

  it('accepts timestamp within 5-minute future window', async () => {
    const nearFuture = Date.now() + 4 * 60 * 1000
    const signed = await makeSignedRecord(privateKey, { timestamp: nearFuture })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(true)
  })

  it('rejects invalid context_id (too short)', async () => {
    const signed = await makeSignedRecord(privateKey, { context_id: 'abc123' })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(false)
  })

  it('rejects invalid context_id (uppercase)', async () => {
    const signed = await makeSignedRecord(privateKey, {
      context_id: '4BF92F3577B34DA6A3CE929D0E0E4736',
    })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(false)
  })

  it('handles records with session_token', async () => {
    const signed = await makeSignedRecord(privateKey, {
      session_token: 'dGVzdF9zZXNzaW9uX3Rva2Vu',
    } as Partial<AtribRecord>)
    expect(signed.signature.length).toBe(86)
    const valid = await verifyRecord(signed)
    expect(valid).toBe(true)
  })

  it('session_token presence changes signature', async () => {
    const without = await makeSignedRecord(privateKey)
    const withToken = await makeSignedRecord(privateKey, {
      session_token: 'dGVzdF9zZXNzaW9uX3Rva2Vu',
    } as Partial<AtribRecord>)
    expect(without.signature).not.toBe(withToken.signature)
  })

  it('transaction event_type is valid', async () => {
    const signed = await makeSignedRecord(privateKey, {
      event_type: 'https://atrib.dev/v1/types/transaction',
    })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(true)
  })

  it('signTransactionRecord adds a signer over cross-attestation bytes', async () => {
    const signed = await signTransactionRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
        creator_key: '',
        chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
        event_type: 'https://atrib.dev/v1/types/transaction',
        context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        timestamp: 1743850000000,
        signature: '',
        signers: [],
      } as AtribRecord,
      privateKey,
    )

    expect(signed.signature).toBe('')
    expect(signed.creator_key).toBe(base64urlEncode(await getPublicKey(privateKey)))
    expect(signed.signers).toHaveLength(1)
    expect(signed.signers![0]!.creator_key).toBe(signed.creator_key)
    const ok = await ed.verifyAsync(
      base64urlDecode(signed.signers![0]!.signature),
      canonicalCrossAttestationInput(signed),
      base64urlDecode(signed.signers![0]!.creator_key),
    )
    expect(ok).toBe(true)
    await expect(verifyRecord(signed)).resolves.toBe(true)
  })

  it('signTransactionAttestation creates a standalone counterparty signer', async () => {
    const counterpartyKey = new Uint8Array(32).fill(7)
    const agentSigned = await signTransactionRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
        creator_key: '',
        chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
        event_type: 'https://atrib.dev/v1/types/transaction',
        context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        timestamp: 1743850000000,
        signature: '',
        signers: [],
      } as AtribRecord,
      privateKey,
    )

    const counterparty = await signTransactionAttestation(agentSigned, counterpartyKey)
    const twoPartyRecord = {
      ...agentSigned,
      signers: [...agentSigned.signers!, counterparty],
    } as AtribRecord

    expect(counterparty.creator_key).toBe(base64urlEncode(await getPublicKey(counterpartyKey)))
    const ok = await ed.verifyAsync(
      base64urlDecode(counterparty.signature),
      canonicalCrossAttestationInput(twoPartyRecord),
      base64urlDecode(counterparty.creator_key),
    )
    expect(ok).toBe(true)
    await expect(verifyRecord(twoPartyRecord)).resolves.toBe(true)
  })

  it('rejects transaction attestations for non-transaction records', async () => {
    const observation = await makeSignedRecord(privateKey)
    await expect(signTransactionAttestation(observation, privateKey)).rejects.toThrow(
      'transaction attestation requires a transaction record',
    )
  })

  it('rejects a transaction signer when the creator signer is tampered', async () => {
    const signed = await signTransactionRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
        creator_key: '',
        chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
        event_type: 'https://atrib.dev/v1/types/transaction',
        context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        timestamp: 1743850000000,
        signature: '',
        signers: [],
      } as AtribRecord,
      privateKey,
    )
    const tampered = {
      ...signed,
      signers: [
        {
          ...signed.signers![0]!,
          signature: 'A' + signed.signers![0]!.signature.slice(1),
        },
      ],
    } as AtribRecord

    await expect(verifyRecord(tampered)).resolves.toBe(false)
  })

  it('accepts a good creator signer behind broken entries for the same key', async () => {
    const signed = await signTransactionRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
        creator_key: '',
        chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
        event_type: 'https://atrib.dev/v1/types/transaction',
        context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        timestamp: 1743850000000,
        signature: '',
        signers: [],
      } as AtribRecord,
      privateKey,
    )
    const good = signed.signers![0]!
    const signers = [
      null,
      { creator_key: good.creator_key },
      { ...good, signature: 'A' + good.signature.slice(1) },
      good,
    ]
    await expect(verifyRecord({ ...signed, signers } as AtribRecord)).resolves.toBe(true)
    // Bounded: a flood of broken entries is refused without checking them all.
    const flood = [...Array.from({ length: 8 }, () => signers[2]!), good]
    await expect(verifyRecord({ ...signed, signers: flood } as AtribRecord)).resolves.toBe(false)
  })

  it('rejects a transaction signer when no signer matches creator_key', async () => {
    const signed = await signTransactionRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: 'sha256:3f8a2b0000000000000000000000000000000000000000000000000000000000',
        creator_key: '',
        chain_root: 'sha256:7e1f4a0000000000000000000000000000000000000000000000000000000000',
        event_type: 'https://atrib.dev/v1/types/transaction',
        context_id: '4bf92f3577b34da6a3ce929d0e0e4736',
        timestamp: 1743850000000,
        signature: '',
        signers: [],
      } as AtribRecord,
      privateKey,
    )
    const otherKey = await getPublicKey(new Uint8Array(32).fill(2))
    const tampered = { ...signed, creator_key: base64urlEncode(otherKey) } as AtribRecord

    await expect(verifyRecord(tampered)).resolves.toBe(false)
  })

  it('accepts very old timestamps (no staleness check in v1)', async () => {
    // Year 2020 timestamp. spec only rejects future timestamps, not old ones
    const oldTimestamp = new Date('2020-01-01').getTime()
    const signed = await makeSignedRecord(privateKey, { timestamp: oldTimestamp })
    const valid = await verifyRecord(signed)
    expect(valid).toBe(true)
  })

  it('deterministic: same input produces same signature', async () => {
    const a = await makeSignedRecord(privateKey)
    const b = await makeSignedRecord(privateKey)
    expect(a.signature).toBe(b.signature)
  })
})
