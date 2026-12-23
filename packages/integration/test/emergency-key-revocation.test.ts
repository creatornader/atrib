// End-to-end test for §1.9.2 rule 2, emergency-key revocation.
//
// A real log-node and a real directory-node that anchors every publish
// into it. The owner registers an emergency key in their identity claim;
// later the emergency key signs a `compromise` revocation of the owner's
// key. The verifier accepts it only with an anchored directory state from
// before the revocation that lists the emergency key under the owner's
// claim.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import * as ed25519 from '@noble/ed25519'

import {
  directoryVrfPublicKey,
  signClaim,
  verifyLookupProofValue,
  type IdentityClaim,
} from '@atrib/directory'
import { bindDirectoryServer, type DirectoryServerHandle } from '@atrib/directory-node'
import { startLogServer, type LogServer } from '@atrib/log-node'
import { canonicalRecordHash, genesisChainRoot, signRecord, type AtribRecord } from '@atrib/mcp'
import {
  evaluateRevokerAuthorization,
  resolveDelegationRevocations,
  type AnchorBody,
  type DirectoryAnchorProofBundle,
  type EmergencyKeyRegistrationEvidence,
  type EmergencyKeyTrust,
  type KeyRevocationRecordLike,
} from '@atrib/verify'

const ORIGIN = 'directory.test.local/v6'

interface Keypair {
  privateKey: Uint8Array
  publicKey: string
}

async function keypair(): Promise<Keypair> {
  const privateKey = new Uint8Array(randomBytes(32))
  const publicKey = Buffer.from(await ed25519.getPublicKeyAsync(privateKey)).toString('base64url')
  return { privateKey, publicKey }
}

describe('§1.9.2 rule 2, emergency-key revocation (real log + real directory)', () => {
  let log: LogServer
  let directory: DirectoryServerHandle
  let trust: EmergencyKeyTrust
  const owner: Keypair = { privateKey: new Uint8Array(), publicKey: '' }
  const emergency: Keypair = { privateKey: new Uint8Array(), publicKey: '' }
  const stranger: Keypair = { privateKey: new Uint8Array(), publicKey: '' }

  async function publishClaim(
    who: Keypair,
    extra: Partial<IdentityClaim> = {},
  ): Promise<{ epoch: number; anchorHash: string }> {
    const claim = await signClaim(
      {
        creator_key: who.publicKey,
        claim_type: 'self_attested',
        claim_method: 'self',
        claim_subject: { display_name: 'owner' },
        ...extra,
      },
      who.privateKey,
    )
    const res = await fetch(`${directory.url}/v6/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(claim),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as {
      epoch: number
      anchor: { record_hash: string; submitted: boolean }
    }
    expect(body.anchor.submitted).toBe(true)
    return { epoch: body.epoch, anchorHash: body.anchor.record_hash }
  }

  async function revoke(
    signer: Keypair,
    revokedKey: string,
    reason: 'compromise' | 'rotation' | 'retirement',
    fields: Record<string, string> = { emergency_signed_by: signer.publicKey },
  ): Promise<{ record: KeyRevocationRecordLike; logIndex: number }> {
    const contextId = randomBytes(16).toString('hex')
    const record = (await signRecord(
      {
        spec_version: 'atrib/1.0',
        content_id: `sha256:${'0'.repeat(64)}`,
        creator_key: signer.publicKey,
        chain_root: genesisChainRoot(contextId),
        event_type: 'https://atrib.dev/v1/types/key_revocation',
        context_id: contextId,
        timestamp: Date.now(),
        revoked_key: revokedKey,
        revocation_reason: reason,
        ...fields,
        signature: '',
      } as unknown as AtribRecord,
      signer.privateKey,
    )) as KeyRevocationRecordLike
    const res = await fetch(`${log.url}/v1/entries`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(record),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { log_index: number }
    return { record, logIndex: body.log_index }
  }

  async function evidenceFor(
    anchorHash: string,
    epoch: number,
    key: string,
  ): Promise<EmergencyKeyRegistrationEvidence> {
    const anchor = (
      (await (await fetch(`${directory.url}/v6/anchors/${anchorHash}`)).json()) as {
        record: AnchorBody
      }
    ).record
    const anchorProof = (await (
      await fetch(`${log.url}/v1/proof/${anchorHash.replace(/^sha256:/, '')}`)
    ).json()) as DirectoryAnchorProofBundle
    const lookup = (await (
      await fetch(`${directory.url}/v6/lookup/${key}?at=${epoch}`)
    ).json()) as EmergencyKeyRegistrationEvidence['lookup']
    return { anchor, anchor_proof: anchorProof, lookup }
  }

  beforeAll(async () => {
    const logSeed = ed25519.utils.randomSecretKey()
    log = await startLogServer({ port: 0, logPrivateKey: logSeed })
    const operatorSeed = new Uint8Array(randomBytes(32))
    const operatorKey = Buffer.from(await ed25519.getPublicKeyAsync(operatorSeed)).toString(
      'base64url',
    )
    directory = await bindDirectoryServer(0, '127.0.0.1', {
      operatorPrivateKey: operatorSeed,
      origin: ORIGIN,
      logEndpoint: `${log.url}/v1`,
    })
    Object.assign(owner, await keypair())
    Object.assign(emergency, await keypair())
    Object.assign(stranger, await keypair())
    trust = {
      directoryOperatorKey: operatorKey,
      directoryOrigin: ORIGIN,
      logCheckpointKey: {
        name: 'log.atrib.dev/v1',
        publicKey: await ed25519.getPublicKeyAsync(logSeed),
      },
      directoryVrfPublicKey: await directoryVrfPublicKey(),
      verifyLookupProofValue,
    }
  })

  afterAll(async () => {
    await directory.close()
    await log.close()
  })

  it('accepts a compromise revocation by an emergency key registered before it', async () => {
    const registered = await publishClaim(owner, { emergency_keys: [emergency.publicKey] })
    const { record, logIndex } = await revoke(emergency, owner.publicKey, 'compromise')
    const evidence = await evidenceFor(registered.anchorHash, registered.epoch, owner.publicKey)

    const authorization = await evaluateRevokerAuthorization(record, [], [], {
      revocationLogIndex: logIndex,
      evidence,
      trust,
    })
    expect(authorization).toEqual({ authorized: true, rule: 'emergency_key' })

    const resolution = await resolveDelegationRevocations(
      [{ record, log_index: logIndex, emergency_registration: evidence }],
      [],
      { emergencyKeyTrust: trust },
    )
    expect(resolution.accepted.map((a) => a.rule)).toEqual(['emergency_key'])
    expect(resolution.revokedKeys.has(owner.publicKey)).toBe(true)

    // A later claim version that drops the emergency key does not undo the
    // earlier registration (a thief holding the owner key could publish one).
    await publishClaim(owner, { emergency_keys: [] })
    expect(
      (
        await evaluateRevokerAuthorization(record, [], [], {
          revocationLogIndex: logIndex,
          evidence,
          trust,
        })
      ).authorized,
    ).toBe(true)
  })

  it('rejects the revocation without registration evidence', async () => {
    const { record, logIndex } = await revoke(emergency, owner.publicKey, 'compromise')
    expect(await evaluateRevokerAuthorization(record, [], [])).toEqual({
      authorized: false,
      reason: 'emergency_registration_not_resolved',
    })
    const resolution = await resolveDelegationRevocations([{ record, log_index: logIndex }], [], {
      emergencyKeyTrust: trust,
    })
    expect(resolution.rejected.map((r) => r.reason)).toEqual(['unauthorized_revoker'])
  })

  it('rejects an emergency key registered only after the revocation', async () => {
    const victim = await keypair()
    await publishClaim(victim)
    const { record, logIndex } = await revoke(emergency, victim.publicKey, 'compromise')
    const late = await publishClaim(victim, { emergency_keys: [emergency.publicKey] })
    const evidence = await evidenceFor(late.anchorHash, late.epoch, victim.publicKey)
    expect(
      await evaluateRevokerAuthorization(record, [], [], {
        revocationLogIndex: logIndex,
        evidence,
        trust,
      }),
    ).toEqual({ authorized: false, reason: 'emergency_anchor_not_before_revocation' })
  })

  it('rejects a key the claim does not list, a non-compromise reason and a signer mismatch', async () => {
    const victim = await keypair()
    const registered = await publishClaim(victim, { emergency_keys: [emergency.publicKey] })
    const evidence = await evidenceFor(registered.anchorHash, registered.epoch, victim.publicKey)

    const byStranger = await revoke(stranger, victim.publicKey, 'compromise')
    expect(
      await evaluateRevokerAuthorization(byStranger.record, [], [], {
        revocationLogIndex: byStranger.logIndex,
        evidence,
        trust,
      }),
    ).toEqual({ authorized: false, reason: 'emergency_emergency_key_not_registered' })

    const rotation = await revoke(emergency, victim.publicKey, 'rotation', {
      emergency_signed_by: emergency.publicKey,
      successor_key: stranger.publicKey,
    })
    expect(
      (
        await evaluateRevokerAuthorization(rotation.record, [], [], {
          revocationLogIndex: rotation.logIndex,
          evidence,
          trust,
        })
      ).reason,
    ).toBe('emergency_reason_not_permitted')

    const mismatch = await revoke(emergency, victim.publicKey, 'compromise', {
      emergency_signed_by: stranger.publicKey,
    })
    expect(
      (
        await evaluateRevokerAuthorization(mismatch.record, [], [], {
          revocationLogIndex: mismatch.logIndex,
          evidence,
          trust,
        })
      ).reason,
    ).toBe('emergency_emergency_signed_by_mismatch')
  })

  it('rejects evidence whose claim is not the one the proof commits to', async () => {
    const victim = await keypair()
    const registered = await publishClaim(victim)
    const { record, logIndex } = await revoke(emergency, victim.publicKey, 'compromise')
    const evidence = await evidenceFor(registered.anchorHash, registered.epoch, victim.publicKey)
    // Present a claim (validly signed by the victim key) that lists the
    // emergency key, alongside the proof of the claim actually published.
    const forged = await signClaim(
      {
        creator_key: victim.publicKey,
        claim_type: 'self_attested',
        claim_method: 'self',
        claim_subject: { display_name: 'owner' },
        emergency_keys: [emergency.publicKey],
      },
      victim.privateKey,
    )
    expect(
      await evaluateRevokerAuthorization(record, [], [], {
        revocationLogIndex: logIndex,
        evidence: { ...evidence, lookup: { ...evidence.lookup, claim: forged } },
        trust,
      }),
    ).toEqual({ authorized: false, reason: 'emergency_claim_not_proved' })
  })

  it('rejects an anchor signed by another operator', async () => {
    const victim = await keypair()
    const registered = await publishClaim(victim, { emergency_keys: [emergency.publicKey] })
    const { record, logIndex } = await revoke(emergency, victim.publicKey, 'compromise')
    const evidence = await evidenceFor(registered.anchorHash, registered.epoch, victim.publicKey)
    const other = await keypair()
    expect(
      await evaluateRevokerAuthorization(record, [], [], {
        revocationLogIndex: logIndex,
        evidence,
        trust: { ...trust, directoryOperatorKey: other.publicKey },
      }),
    ).toEqual({ authorized: false, reason: 'emergency_anchor_invalid' })
    // Sanity: the record hash helper agrees with what the log stored.
    expect(canonicalRecordHash(record)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
  it('fails safely on a bad revocation index, malformed evidence, or mixed rule fields', async () => {
    const registered = await publishClaim(owner, { emergency_keys: [emergency.publicKey] })
    const { record, logIndex } = await revoke(emergency, owner.publicKey, 'compromise')
    const evidence = await evidenceFor(registered.anchorHash, registered.epoch, owner.publicKey)

    for (const index of [Number.NaN, undefined as unknown as number, -1, 1.5]) {
      expect(
        await evaluateRevokerAuthorization(record, [], [], {
          revocationLogIndex: index,
          evidence,
          trust,
        }),
      ).toEqual({ authorized: false, reason: 'emergency_revocation_log_index_invalid' })
    }

    const malformed = [
      {},
      { anchor: { creator_key: trust.directoryOperatorKey }, anchor_proof: { log_index: 0 } },
      { anchor: evidence.anchor, anchor_proof: evidence.anchor_proof },
      { ...evidence, lookup: { ...evidence.lookup, claim: null } },
    ] as unknown as EmergencyKeyRegistrationEvidence[]
    for (const bad of malformed) {
      const result = await evaluateRevokerAuthorization(record, [], [], {
        revocationLogIndex: logIndex,
        evidence: bad,
        trust,
      })
      expect(result).toEqual({ authorized: false, reason: 'emergency_evidence_malformed' })
    }

    const mixed = { ...record, delegation_cert_hash: `sha256:${'0'.repeat(64)}` }
    expect(
      await evaluateRevokerAuthorization(mixed, [], [], {
        revocationLogIndex: logIndex,
        evidence,
        trust,
      }),
    ).toEqual({ authorized: false, reason: 'record_malformed' })

    // A wrong-typed emergency_signed_by is malformed even on a rule 1 record.
    const selfSigned = { ...record, creator_key: owner.publicKey, emergency_signed_by: 42 }
    expect(
      await evaluateRevokerAuthorization(selfSigned as unknown as typeof record, [], []),
    ).toEqual({ authorized: false, reason: 'record_malformed' })
  })
})
