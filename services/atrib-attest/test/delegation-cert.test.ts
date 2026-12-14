// SPDX-License-Identifier: Apache-2.0

/**
 * emitInProcess with a §1.11 delegation certificate: a host that signs with
 * a run key its principal certified passes the certificate, the context
 * genesis carries `delegation_cert_hash` (§1.11.3 role 1), later records
 * carry nothing new, and every mirror line keeps the certificate in
 * `_local.delegation_cert`. A certificate that does not cover the key is
 * skipped and the record is still signed (§1.11.10).
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as ed from '@noble/ed25519'
import {
  base64urlEncode,
  delegationCertHash,
  genesisChainRoot,
  issueDelegationCertificate,
  verifyRecord,
  type AtribRecord,
  type DelegationCertificate,
} from '@atrib/mcp'
import { attestInProcess, emitInProcess } from '../src/index.js'

const OBSERVATION = 'https://atrib.dev/v1/types/observation'

function seed(fill: number): Uint8Array {
  return new Uint8Array(32).fill(fill)
}

async function certFor(
  runSeed: Uint8Array,
  principalSeed: Uint8Array,
): Promise<DelegationCertificate> {
  return issueDelegationCertificate(principalSeed, {
    run_pubkey: base64urlEncode(await ed.getPublicKeyAsync(runSeed)),
    not_after: Date.now() + 48 * 3600_000,
    scope: { event_types: [OBSERVATION] },
  })
}

interface MirrorLine {
  record: AtribRecord & { delegation_cert_hash?: string }
  _local?: { delegation_cert?: DelegationCertificate; producer?: string }
}

async function mirrorLines(path: string): Promise<MirrorLine[]> {
  const text = await readFile(path, 'utf-8')
  return text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as MirrorLine)
}

describe('emitInProcess with a delegation certificate', () => {
  let dir: string
  let mirrorPath: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'atrib-attest-delegation-'))
    mirrorPath = join(dir, 'records.jsonl')
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  it('stamps the genesis, leaves later records alone, and keeps the certificate in the sidecar', async () => {
    const runSeed = seed(7)
    const cert = await certFor(runSeed, seed(9))
    const contextId = 'a'.repeat(32)
    const warn = vi.spyOn(console, 'warn')

    const first = await emitInProcess(
      { event_type: OBSERVATION, context_id: contextId, content: { n: 1 } },
      {
        key: { privateKey: runSeed, source: 'env' },
        submit: false,
        mirrorPath,
        delegationCert: cert,
      },
    )
    const second = await emitInProcess(
      { event_type: OBSERVATION, context_id: contextId, content: { n: 2 } },
      {
        key: { privateKey: runSeed, source: 'env' },
        submit: false,
        mirrorPath,
        delegationCert: cert,
      },
    )
    expect(first.signed && second.signed).toBe(true)

    const [genesis, next] = await mirrorLines(mirrorPath)
    expect(genesis!.record.chain_root).toBe(genesisChainRoot(contextId))
    expect(genesis!.record.delegation_cert_hash).toBe(delegationCertHash(cert))
    expect(await verifyRecord(genesis!.record)).toBe(true)

    expect(next!.record.chain_root).not.toBe(genesisChainRoot(contextId))
    expect(next!.record).not.toHaveProperty('delegation_cert_hash')
    expect(await verifyRecord(next!.record)).toBe(true)

    expect(genesis!._local?.delegation_cert).toEqual(cert)
    expect(next!._local?.delegation_cert).toEqual(cert)
    // A later record is not a genesis, so it is not offered for stamping and logs nothing.
    expect(warn).not.toHaveBeenCalled()
  })

  it('signs without the field when the certificate covers another key', async () => {
    const cert = await certFor(seed(3), seed(9))
    const out = await emitInProcess(
      { event_type: OBSERVATION, context_id: 'b'.repeat(32), content: { n: 1 } },
      {
        key: { privateKey: seed(7), source: 'env' },
        submit: false,
        mirrorPath,
        delegationCert: cert,
      },
    )
    expect(out.signed).toBe(true)
    if (out.signed) expect(out.warnings.join('\n')).toContain('does not cover the signing key')
    const [line] = await mirrorLines(mirrorPath)
    expect(line!.record).not.toHaveProperty('delegation_cert_hash')
    expect(line!._local).not.toHaveProperty('delegation_cert')
    expect(await verifyRecord(line!.record)).toBe(true)
  })

  it('stamps an explicit genesis chain_root, as the work log passes it, through attestInProcess', async () => {
    const runSeed = seed(7)
    const contextId = 'd'.repeat(32)
    const cert = await issueDelegationCertificate(seed(9), {
      run_pubkey: base64urlEncode(await ed.getPublicKeyAsync(runSeed)),
      not_after: Date.now() + 3600_000,
      context_id: contextId,
      scope: { event_types: [OBSERVATION] },
    })
    const out = await attestInProcess(
      { context_id: contextId, chain_root: genesisChainRoot(contextId), content: { n: 1 } },
      {
        key: { privateKey: runSeed, source: 'env' },
        submit: false,
        mirrorPath,
        delegationCert: cert,
      },
    )
    expect(out.signed).toBe(true)
    if (out.signed) expect(out.warnings).toEqual([])
    const [line] = await mirrorLines(mirrorPath)
    expect(line!.record.delegation_cert_hash).toBe(delegationCertHash(cert))
  })

  it('drops a certificate that fails a producer check, says so in the output, and signs without it', async () => {
    const runSeed = seed(7)
    const runKey = base64urlEncode(await ed.getPublicKeyAsync(runSeed))
    const good = await certFor(runSeed, seed(9))
    const cases: Array<[string, unknown, string]> = [
      [
        'a bad principal signature',
        { ...good, signature: base64urlEncode(new Uint8Array(64).fill(1)) },
        'principal_signature_invalid',
      ],
      [
        'expired',
        await issueDelegationCertificate(seed(9), {
          run_pubkey: runKey,
          not_after: Date.now() - 1,
        }),
        'outside its window',
      ],
      [
        'not yet valid',
        await issueDelegationCertificate(seed(9), {
          run_pubkey: runKey,
          not_after: Date.now() + 3600_000,
          not_before: Date.now() + 600_000,
        }),
        'outside its window',
      ],
      [
        'past its scope expiry',
        await issueDelegationCertificate(seed(9), {
          run_pubkey: runKey,
          not_after: Date.now() + 3600_000,
          scope: { expires_at: Date.now() - 1 },
        }),
        'outside its window',
      ],
      [
        'bound to another context',
        await issueDelegationCertificate(seed(9), {
          run_pubkey: runKey,
          not_after: Date.now() + 3600_000,
          context_id: 'f'.repeat(32),
        }),
        'bound to another context',
      ],
      [
        'scoped to other event types',
        await issueDelegationCertificate(seed(9), {
          run_pubkey: runKey,
          not_after: Date.now() + 3600_000,
          scope: { event_types: ['https://atrib.dev/v1/types/annotation'] },
        }),
        'leaves out this event type',
      ],
      ['not a certificate', null, 'not an object'],
      [
        'signed without not_after',
        await (async () => {
          const { signature: _s, not_after: _n, ...rest } = good
          const { delegationCertSigningInput } = await import('@atrib/mcp')
          const unsigned = { ...rest } as unknown as Parameters<
            typeof delegationCertSigningInput
          >[0]
          const sig = await ed.signAsync(delegationCertSigningInput(unsigned), seed(9))
          return { ...rest, signature: base64urlEncode(sig) }
        })(),
        // §1.11.2 (D197): a certificate without every required member fails the shape check first.
        'cert_fields_invalid',
      ],
      [
        'signed with a not_after that is not a number',
        await (async () => {
          const { signature: _s, ...rest } = good
          const odd = { ...rest, not_after: 'soon' }
          const { delegationCertSigningInput } = await import('@atrib/mcp')
          const sig = await ed.signAsync(
            delegationCertSigningInput(
              odd as unknown as Parameters<typeof delegationCertSigningInput>[0],
            ),
            seed(9),
          )
          return { ...odd, signature: base64urlEncode(sig) }
        })(),
        'malformed window or scope',
      ],
    ]
    for (const [i, [, cert, why]] of cases.entries()) {
      const contextId = i.toString(16).padStart(32, '0')
      const out = await emitInProcess(
        { event_type: OBSERVATION, context_id: contextId, content: { i } },
        {
          key: { privateKey: runSeed, source: 'env' },
          submit: false,
          mirrorPath,
          delegationCert: cert as DelegationCertificate,
        },
      )
      expect(out.signed).toBe(true)
      if (out.signed) expect(out.warnings.join('\n')).toContain(why)
    }
    for (const line of await mirrorLines(mirrorPath)) {
      expect(line.record).not.toHaveProperty('delegation_cert_hash')
      expect(line._local).not.toHaveProperty('delegation_cert')
      expect(await verifyRecord(line.record)).toBe(true)
    }
  })

  it('changes nothing without a certificate', async () => {
    await emitInProcess(
      { event_type: OBSERVATION, context_id: 'c'.repeat(32), content: { n: 1 } },
      { key: { privateKey: seed(7), source: 'env' }, submit: false, mirrorPath },
    )
    const [line] = await mirrorLines(mirrorPath)
    expect(line!.record).not.toHaveProperty('delegation_cert_hash')
    expect(line!._local).not.toHaveProperty('delegation_cert')
  })
})
