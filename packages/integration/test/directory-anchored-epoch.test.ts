// End-to-end test for §6.3 steps 6 and 7 at an anchored epoch.
//
// A real log-node and a real directory-node that anchors every publish
// into it. resolveIdentity discovers the anchor that was current at the
// record's timestamp, asks the directory for the key at that anchor's
// epoch, and checks the proof against the anchored root: membership with
// the claim bound to the proved value, and absence with its own proof.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomBytes } from 'node:crypto'
import * as ed25519 from '@noble/ed25519'

import {
  directoryVrfPublicKey,
  signClaim,
  verifyAbsenceProof,
  verifyLookupProofValue,
} from '@atrib/directory'
import { bindDirectoryServer, type DirectoryServerHandle } from '@atrib/directory-node'
import { startLogServer, type LogServer } from '@atrib/log-node'
import { resolveIdentity, type AnchorBody, type ResolveIdentityOptions } from '@atrib/verify'

async function keypair(): Promise<{ privateKey: Uint8Array; publicKey: string }> {
  const privateKey = new Uint8Array(randomBytes(32))
  const publicKey = Buffer.from(await ed25519.getPublicKeyAsync(privateKey)).toString('base64url')
  return { privateKey, publicKey }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe('§6.3 steps 6 and 7 at an anchored epoch (real log + real directory)', () => {
  let log: LogServer
  let directory: DirectoryServerHandle
  let operatorKey: string
  let between: number
  const alice = { privateKey: new Uint8Array(), publicKey: '' }
  const bob = { privateKey: new Uint8Array(), publicKey: '' }

  async function publish(who: typeof alice, name: string): Promise<void> {
    const claim = await signClaim(
      {
        creator_key: who.publicKey,
        claim_type: 'self_attested',
        claim_method: 'self',
        claim_subject: { display_name: name },
      },
      who.privateKey,
    )
    const res = await fetch(`${directory.url}/v6/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(claim),
    })
    expect(res.status).toBe(200)
    const body = (await res.json()) as { anchor: { submitted: boolean } }
    expect(body.anchor.submitted).toBe(true)
  }

  function options(overrides: Partial<ResolveIdentityOptions> = {}): ResolveIdentityOptions {
    return {
      directoryEndpoint: `${directory.url}/v6`,
      logEndpoint: `${log.url}/v1`,
      directoryOperatorKey: operatorKey,
      fetchAnchorBody: async (recordHash) => {
        const res = await fetch(`${directory.url}/v6/anchors/${recordHash}`)
        if (!res.ok) return null
        return ((await res.json()) as { record: AnchorBody }).record
      },
      verifyLookupProofValue,
      verifyAbsenceProof,
      ...overrides,
    }
  }

  beforeAll(async () => {
    log = await startLogServer({ port: 0, logPrivateKey: ed25519.utils.randomSecretKey() })
    const operatorSeed = new Uint8Array(randomBytes(32))
    operatorKey = Buffer.from(await ed25519.getPublicKeyAsync(operatorSeed)).toString('base64url')
    directory = await bindDirectoryServer(0, '127.0.0.1', {
      operatorPrivateKey: operatorSeed,
      origin: 'directory.test.local/v6',
      logEndpoint: `${log.url}/v1`,
    })
    Object.assign(alice, await keypair())
    Object.assign(bob, await keypair())

    await publish(alice, 'alice v1') // epoch 1
    await sleep(10)
    between = Date.now()
    await sleep(10)
    await publish(bob, 'bob v1') // epoch 2
    await publish(alice, 'alice v2') // epoch 3
  })

  afterAll(async () => {
    await directory.close()
    await log.close()
  })

  it('resolves the claim that was current at the anchored epoch', async () => {
    const vrf = await directoryVrfPublicKey()
    const result = await resolveIdentity(
      alice.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf }),
    )
    expect(result.anchor?.checkpoint_version).toBe(1)
    expect(result.directory_checkpoint_signature_valid).toBe(true)
    expect(result.identity_resolution_method).toBe('directory_lookup')
    expect(result.identity_resolved?.claim_subject.display_name).toBe('alice v1')
    expect(result.lookup_proof_valid).toBe(true)
    expect(result.warnings.some((w) => w.startsWith('step-7'))).toBe(false)

    const latest = await resolveIdentity(alice.publicKey, options({ directoryVrfPublicKey: vrf }))
    expect(latest.anchor?.checkpoint_version).toBe(3)
    expect(latest.identity_resolved?.claim_subject.display_name).toBe('alice v2')
    expect(latest.lookup_proof_valid).toBe(true)
  })

  it('proves a key absent at an epoch before it was registered', async () => {
    const vrf = await directoryVrfPublicKey()
    const before = await resolveIdentity(
      bob.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf }),
    )
    expect(before.anchor?.checkpoint_version).toBe(1)
    expect(before.identity_resolved).toBeNull()
    expect(before.identity_resolution_method).toBe('no_claim_registered')
    expect(before.lookup_proof_valid).toBe(true)

    const after = await resolveIdentity(bob.publicKey, options({ directoryVrfPublicKey: vrf }))
    expect(after.identity_resolution_method).toBe('directory_lookup')
    expect(after.identity_resolved?.claim_subject.display_name).toBe('bob v1')
  })

  it('rejects a directory that serves another claim with a valid proof', async () => {
    const vrf = await directoryVrfPublicKey()
    // Serve alice's later claim alongside the epoch-1 proof.
    const latestClaim = (
      (await (await fetch(`${directory.url}/v6/lookup/${alice.publicKey}`)).json()) as {
        claim: unknown
      }
    ).claim
    const swapping: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      const res = await fetch(input, init)
      if (!url.includes('/lookup/')) return res
      const body = (await res.json()) as Record<string, unknown>
      return new Response(JSON.stringify({ ...body, claim: latestClaim }), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      })
    }
    const result = await resolveIdentity(
      alice.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf, fetchImpl: swapping }),
    )
    expect(result.identity_resolution_method).toBe('rejected')
    expect(result.lookup_proof_valid).toBe(false)
    expect(result.warnings.some((w) => w.startsWith('step-7-claim-not-proved'))).toBe(true)
  })

  it('rejects an absence answer for a key that was registered at the anchored epoch', async () => {
    const vrf = await directoryVrfPublicKey()
    // Answer "not found" for alice with bob's epoch-1 absence proof.
    const bobAbsence = (await (
      await fetch(`${directory.url}/v6/lookup/${bob.publicKey}?at=1`)
    ).json()) as Record<string, unknown>
    const lying: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes(`/lookup/${alice.publicKey}`)) {
        return new Response(JSON.stringify({ ...bobAbsence, label: alice.publicKey }), {
          status: 404,
          headers: { 'content-type': 'application/json' },
        })
      }
      return fetch(input, init)
    }
    const result = await resolveIdentity(
      alice.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf, fetchImpl: lying }),
    )
    expect(result.identity_resolution_method).toBe('rejected')
    expect(result.lookup_proof_valid).toBe(false)
    expect(result.warnings.some((w) => w.startsWith('step-7-absence-proof-invalid'))).toBe(true)
  })

  it('rejects a "not found" with the absence proof left out or garbled', async () => {
    const vrf = await directoryVrfPublicKey()
    for (const absence_proof of [null, 'not-a-proof']) {
      const hiding: typeof fetch = async (input, init) => {
        const url = typeof input === 'string' ? input : input.toString()
        if (url.includes(`/lookup/${alice.publicKey}`)) {
          return new Response(
            JSON.stringify({ found: false, label: alice.publicKey, absence_proof, epoch: 1 }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          )
        }
        return fetch(input, init)
      }
      const result = await resolveIdentity(
        alice.publicKey,
        options({ recordTimestamp: between, directoryVrfPublicKey: vrf, fetchImpl: hiding }),
      )
      expect(result.identity_resolution_method, String(absence_proof)).toBe('rejected')
    }
  })
  it('waits once on a busy directory, and skips step 7 for a malformed pinned VRF key', async () => {
    const vrf = await directoryVrfPublicKey()
    let busy = 1
    const busyOnce: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes(`/lookup/${alice.publicKey}`) && busy-- > 0) {
        return new Response('{}', { status: 503, headers: { 'retry-after': '0' } })
      }
      return fetch(input, init)
    }
    const waited = await resolveIdentity(
      alice.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf, fetchImpl: busyOnce }),
    )
    expect(waited.identity_resolution_method).toBe('directory_lookup')
    expect(waited.lookup_proof_valid).toBe(true)

    const badKey = await resolveIdentity(
      alice.publicKey,
      options({ recordTimestamp: between, directoryVrfPublicKey: vrf.slice(0, 31) }),
    )
    expect(badKey.identity_resolution_method).toBe('directory_lookup')
    expect(badKey.lookup_proof_valid).toBe(null)
    expect(badKey.warnings.some((w) => w.startsWith('step-7-vrf-key-invalid'))).toBe(true)
  })
})
