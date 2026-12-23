import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, chownSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ed from '@noble/ed25519'
import canonicalize from 'canonicalize'
import { base64urlEncode, canonicalSigningInput, type AtribRecord } from '@atrib/mcp'
import {
  MACHINE_STATEMENT_TYPE,
  ed25519Jwk,
  jwkThumbprint,
  signStatement,
  statementErrors,
  type MachineStatementClaims,
  type Statement,
} from '../src/person-machine.js'
import {
  delegationCertHash,
  delegationCertSigningInput,
  type DelegationCertificate,
} from '../src/delegation.js'
import {
  DEVICE_BINDING_TYP,
  DEVICE_BINDING_TYPE,
  checkDeviceBinding,
  type MachineDevice,
} from '../src/device-binding.js'
import {
  MachineSignerRefusal,
  createMachineSigner,
  machineSignerFromEnv,
  runContextId,
} from '../src/machine-signer.js'

const machineSeed = new Uint8Array(32).fill(0x41)
const personSeed = new Uint8Array(32).fill(0x42)
const otherSeed = new Uint8Array(32).fill(0x43)
const runSeed = new Uint8Array(32).fill(0x44)
const x = async (seed: Uint8Array) => base64urlEncode(await ed.getPublicKeyAsync(seed))
const NOW = Date.UTC(2026, 11, 12)
const NS = 'example-agent'
const SESSION = 'claude:5f0c7d2e-1111-4222-8333-944455556666'

let dir: string
let socketPath: string
let server: Server | undefined
let machineX: string
let personX: string
let runX: string
let requests: Array<Record<string, unknown>>

interface Holder {
  /** Rewrites the certificate the holder answers `run-key` with. */
  cert: (c: Omit<DelegationCertificate, 'signature'>) => Record<string, unknown>
  /** Seed that signs certificates. */
  certSeed: Uint8Array
  /** Rewrites the signature `sign-run` answers with. */
  signature: (sig: string) => string
  /** Rewrites the statement `cosign` answers with. */
  cosigned: (s: Statement) => unknown
  /** Rewrites the binding `bind-device` answers with. */
  bound: (b: Statement) => unknown
  publicKey: () => string
  refuse?: { error: string; retryable?: boolean }
}

let holder: Holder

function reply(socket: Socket, body: Record<string, unknown>): void {
  socket.end(`${JSON.stringify({ v: 1, ...body })}\n`)
}

async function handle(socket: Socket, req: Record<string, unknown>): Promise<void> {
  requests.push(req)
  if (holder.refuse) {
    reply(socket, { ok: false, ...holder.refuse })
    return
  }
  switch (req['op']) {
    case 'public-key':
      reply(socket, { ok: true, machine_key: holder.publicKey() })
      return
    case 'load-statement':
      reply(socket, { ok: true })
      return
    case 'run-key': {
      const context = createHash('sha256')
        .update(`${req['namespace'] as string}:${req['session_id'] as string}`)
        .digest('hex')
        .slice(0, 32)
      const unsigned = holder.cert({
        cert_type: 'atrib/delegation-cert/v1',
        context_id: context,
        not_after: NOW + 48 * 3600_000,
        not_before: NOW - 300_000,
        principal_key: machineX,
        run_pubkey: runX,
      })
      const sig = await ed.signAsync(
        delegationCertSigningInput(unsigned as unknown as DelegationCertificate),
        holder.certSeed,
      )
      reply(socket, { ok: true, certificate: { ...unsigned, signature: base64urlEncode(sig) } })
      return
    }
    case 'sign-run': {
      const record = req['record'] as AtribRecord
      const sig = await ed.signAsync(canonicalSigningInput(record), runSeed)
      reply(socket, { ok: true, signature: holder.signature(base64urlEncode(sig)) })
      return
    }
    case 'cosign': {
      const s = req['statement'] as Statement
      const mine = await signStatement(
        JSON.parse(Buffer.from(s.payload, 'base64url').toString('utf-8')) as MachineStatementClaims,
        [personSeed, machineSeed],
      )
      reply(socket, {
        ok: true,
        statement: holder.cosigned({
          payload: s.payload,
          signatures: [...s.signatures, mine.signatures[1]!],
        }),
      })
      return
    }
    case 'bind-device': {
      const binding = await bindingOf(req['device'] as MachineDevice)
      reply(socket, { ok: true, binding: holder.bound(binding) })
      return
    }
    default:
      reply(socket, { ok: false, error: 'unknown op', retryable: false })
  }
}

const b64 = (text: string) => Buffer.from(text, 'utf-8').toString('base64url')

/** A device binding by `seed`, with claims and header a test may change. */
async function bindingOf(
  device: MachineDevice,
  changes: {
    claims?: Record<string, unknown>
    header?: Record<string, unknown>
    seed?: Uint8Array
  } = {},
): Promise<Statement> {
  const seed = changes.seed ?? machineSeed
  const key = await x(seed)
  const payload = b64(
    canonicalize({
      binding_type: DEVICE_BINDING_TYPE,
      ...device,
      machine_key: ed25519Jwk(key),
      ...changes.claims,
    })!,
  )
  const header = b64(
    canonicalize({
      alg: 'Ed25519',
      kid: jwkThumbprint(key),
      typ: DEVICE_BINDING_TYP,
      ...changes.header,
    })!,
  )
  const sig = await ed.signAsync(new TextEncoder().encode(`${header}.${payload}`), seed)
  return { payload, signatures: [{ protected: header, signature: base64urlEncode(sig) }] }
}

async function startHolder(): Promise<void> {
  server = createServer((socket) => {
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('utf-8')
      const newline = text.indexOf('\n')
      if (newline === -1) return
      void handle(socket, JSON.parse(text.slice(0, newline)) as Record<string, unknown>)
    })
  })
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve))
}

function signer() {
  return createMachineSigner({ socketPath, machineKey: machineX, now: () => NOW })
}

async function machineStatementByPerson(machine = machineX): Promise<Statement> {
  const claims: MachineStatementClaims = {
    counter: 2,
    exp: Math.floor(NOW / 1000) + 90 * 86400,
    machine_key: ed25519Jwk(machine),
    machine_name: 'studio',
    person_key: ed25519Jwk(personX),
    statement_type: MACHINE_STATEMENT_TYPE,
  }
  return signStatement(claims, [personSeed])
}

function unsignedRecord(overrides: Record<string, unknown> = {}): AtribRecord {
  return {
    spec_version: 'atrib/1.0',
    creator_key: runX,
    chain_root: 'sha256:' + 'a'.repeat(64),
    event_type: 'https://atrib.dev/v1/types/observation',
    context_id: runContextId(NS, SESSION),
    timestamp: NOW,
    signature: '',
    ...overrides,
  } as AtribRecord
}

beforeEach(async () => {
  machineX = await x(machineSeed)
  personX = await x(personSeed)
  runX = await x(runSeed)
  dir = mkdtempSync(join(tmpdir(), 'atrib-machine-signer-'))
  chmodSync(dir, 0o700)
  socketPath = join(dir, 'machine.sock')
  requests = []
  holder = {
    cert: (c) => ({ ...c }),
    certSeed: machineSeed,
    signature: (s) => s,
    cosigned: (s) => s,
    bound: (b) => b,
    publicKey: () => machineX,
  }
  await startHolder()
})

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

async function someDevice(): Promise<MachineDevice> {
  return { box: await x(otherSeed), device: await x(runSeed), join: 'j-1', workspace: 'w-1' }
}

describe('checkDeviceBinding (§1.13.13, D198)', () => {
  it('refuses another shape, type, header or key', async () => {
    const device = await someDevice()
    const good = await bindingOf(device)
    const reason = async (binding: unknown) => checkDeviceBinding(binding, machineX)
    expect(typeof (await reason(good))).toBe('object')
    const cases: Array<[unknown, RegExp]> = [
      [null, /JWS object/],
      [await bindingOf({ ...device, device: base64urlEncode(new Uint8Array(32)) }), /Ed25519/],
      [{ ...good, assertions: [] }, /JWS object/],
      [{ ...good, signatures: [...good.signatures, ...good.signatures] }, /exactly one/],
      [
        { ...good, signatures: [{ ...good.signatures[0]!, header: {} }] },
        /malformed signature entry/,
      ],
      [
        await bindingOf(device, { header: { typ: 'atrib-machine-statement+json' } }),
        /not by the machine key/,
      ],
      [await bindingOf(device, { header: { alg: 'EdDSA' } }), /not by the machine key/],
      [await bindingOf(device, { claims: { note: 'x' } }), /not exactly/],
      [await bindingOf(device, { claims: { binding_type: 'other' } }), /binding_type/],
      [
        await bindingOf(device, { claims: { machine_key: ed25519Jwk(personX) } }),
        /another machine key/,
      ],
      [
        await bindingOf(device, { claims: { machine_key: { ...ed25519Jwk(machineX), d: 'x' } } }),
        /another machine key/,
      ],
      [await bindingOf(device, { claims: { device: machineX } }), /is the machine key/],
      [{ ...good, payload: `${good.payload}=` }, /canonical base64url/],
      [{ ...good, payload: b64('{"b":1, "a":2}') }, /JCS form/],
      [{ ...good, payload: b64('nope') }, /not JSON/],
      [{ ...good, signatures: [{ ...good.signatures[0]!, signature: 'AAAA' }] }, /not 64 bytes/],
    ]
    for (const [binding, why] of cases) expect(await reason(binding)).toMatch(why)
    expect(await checkDeviceBinding(good, 'nope')).toMatch(/machine key/)
  })
})

describe('runContextId (§1.13.12)', () => {
  it('is the first 32 hex digits of SHA-256(namespace:session_id)', () => {
    const expected = createHash('sha256').update(`${NS}:${SESSION}`).digest('hex').slice(0, 32)
    expect(runContextId(NS, SESSION)).toBe(expected)
  })

  it('refuses a namespace or session id outside the pattern', () => {
    expect(() => runContextId('Work Log', SESSION)).toThrow(/namespace/)
    expect(() => runContextId(NS, '')).toThrow(/session id/)
    expect(() => runContextId(NS, 'a b')).toThrow(/session id/)
  })
})

describe('createMachineSigner (D197)', () => {
  it('accepts the pinned key from public-key and refuses another', async () => {
    await expect(signer().publicKey()).resolves.toBe(machineX)
    holder.publicKey = () => personX
    await expect(signer().publicKey()).rejects.toThrow(/another key than the pinned/)
  })

  it('returns a run-key certificate for the run’s context, by the pinned key', async () => {
    const cert = await signer().runKey(NS, SESSION)
    expect(cert.context_id).toBe(runContextId(NS, SESSION))
    expect(cert.principal_key).toBe(machineX)
    expect(cert.run_pubkey).toBe(runX)
    expect(requests[0]).toEqual({ v: 1, op: 'run-key', namespace: NS, session_id: SESSION })
  })

  it('refuses a certificate for another context, by another key, record-shaped or ended', async () => {
    holder.cert = (c) => ({ ...c, context_id: 'f'.repeat(32) })
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/another context/)

    holder.cert = (c) => ({ ...c, principal_key: personX })
    holder.certSeed = personSeed
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/another key than the pinned/)

    holder.cert = (c) => ({ ...c, timestamp: NOW })
    holder.certSeed = machineSeed
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/cert_fields_invalid/)

    holder.cert = (c) => ({ ...c, not_after: NOW - 1 })
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/window has ended/)

    holder.cert = (c) => ({ ...c, scope: { expires_at: NOW - 1 } })
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/window has ended/)

    holder.cert = (c) => ({ ...c, not_before: NOW + 3600_000 })
    await expect(signer().runKey(NS, SESSION)).rejects.toThrow(/not begun/)
  })

  it('signs a run record and checks the signature under the run key', async () => {
    const s = signer()
    await s.runKey(NS, SESSION)
    const signed = await s.signRun(NS, SESSION, unsignedRecord())
    expect(
      await ed.verifyAsync(
        Buffer.from(signed.signature as string, 'base64url'),
        canonicalSigningInput(signed),
        await ed.getPublicKeyAsync(runSeed),
      ),
    ).toBe(true)
    expect((requests[1]!['record'] as AtribRecord).signature).toBe('')
  })

  it('signs annotations and revisions, whose reference members are record members', async () => {
    const s = signer()
    await s.runKey(NS, SESSION)
    const target = `sha256:${'c'.repeat(64)}`
    for (const extra of [
      { event_type: 'https://atrib.dev/v1/types/annotation', annotates: target },
      { event_type: 'https://atrib.dev/v1/types/revision', revises: target },
    ]) {
      const signed = await s.signRun(NS, SESSION, unsignedRecord(extra))
      expect(signed.signature).not.toBe('')
    }
  })

  it('refuses certificate members, transactions and another context before asking', async () => {
    const s = signer()
    await expect(
      s.signRun(NS, SESSION, unsignedRecord({ principal_key: machineX, run_pubkey: runX })),
    ).rejects.toThrow(/principal_key is not one/)
    await expect(
      s.signRun(
        NS,
        SESSION,
        unsignedRecord({ event_type: 'https://atrib.dev/v1/types/transaction' }),
      ),
    ).rejects.toThrow(/transaction/)
    await expect(
      s.signRun(NS, SESSION, unsignedRecord({ context_id: 'b'.repeat(32) })),
    ).rejects.toThrow(/context/)
    for (const event_type of ['key_revocation', 'https://atrib.dev/v1/types/key_revocation']) {
      await expect(s.signRun(NS, SESSION, unsignedRecord({ event_type }))).rejects.toThrow(
        /key_revocation/,
      )
    }
    await expect(
      s.signRun(NS, SESSION, unsignedRecord({ timestamp: NOW - 10 * 60_000 })),
    ).rejects.toThrow(/five minutes/)
    expect(requests).toHaveLength(0)
  })

  it('asks for the run’s certificate first when it holds none, and checks the key against it', async () => {
    const signed = await signer().signRun(NS, SESSION, unsignedRecord())
    expect(signed.signature).not.toBe('')
    expect(requests.map((r) => r['op'])).toEqual(['run-key', 'sign-run'])

    requests = []
    await expect(
      signer().signRun(NS, SESSION, unsignedRecord({ creator_key: await x(otherSeed) })),
    ).rejects.toThrow(/not the run key/)
    expect(requests.map((r) => r['op'])).toEqual(['run-key'])
  })

  it('asks again inside the holder’s ten-minute live margin', async () => {
    let clock = NOW
    const s = createMachineSigner({ socketPath, machineKey: machineX, now: () => clock })
    await s.runKey(NS, SESSION)
    clock = NOW + 48 * 3600_000 - 5 * 60_000
    holder.cert = (c) => ({ ...c, not_after: clock + 48 * 3600_000 })
    await s.signRun(NS, SESSION, unsignedRecord({ timestamp: clock }))
    expect(requests.map((r) => r['op'])).toEqual(['run-key', 'run-key', 'sign-run'])
  })

  it('refuses a record timed outside the certificate window, or not a finite number', async () => {
    holder.cert = (c) => ({ ...c, not_before: NOW + 60_000 })
    const s = signer()
    await expect(s.signRun(NS, SESSION, unsignedRecord())).rejects.toThrow(/certificate’s window/)
    await expect(
      signer().signRun(NS, SESSION, unsignedRecord({ timestamp: Number.NaN })),
    ).rejects.toThrow(/five minutes/)
  })

  it('asks again once the cached certificate has ended', async () => {
    let clock = NOW
    const s = createMachineSigner({ socketPath, machineKey: machineX, now: () => clock })
    holder.cert = (c) => ({ ...c, not_after: NOW + 60_000 })
    await s.runKey(NS, SESSION)
    clock = NOW + 120_000
    holder.cert = (c) => ({ ...c, not_after: NOW + 48 * 3600_000 })
    await s.signRun(NS, SESSION, unsignedRecord({ timestamp: clock }))
    expect(requests.map((r) => r['op'])).toEqual(['run-key', 'run-key', 'sign-run'])
  })

  it('refuses a genesis delegation_cert_hash that is not the run certificate’s', async () => {
    const s = signer()
    const cert = await s.runKey(NS, SESSION)
    const genesisRoot =
      'sha256:' + createHash('sha256').update(runContextId(NS, SESSION)).digest('hex')
    await expect(
      s.signRun(
        NS,
        SESSION,
        unsignedRecord({
          chain_root: genesisRoot,
          delegation_cert_hash: 'sha256:' + '0'.repeat(64),
        }),
      ),
    ).rejects.toThrow(/not the run certificate/)
    await expect(
      s.signRun(NS, SESSION, unsignedRecord({ delegation_cert_hash: delegationCertHash(cert) })),
    ).rejects.toThrow(/only a genesis record/)
    const signed = await s.signRun(
      NS,
      SESSION,
      unsignedRecord({ chain_root: genesisRoot, delegation_cert_hash: delegationCertHash(cert) }),
    )
    expect(signed.signature).not.toBe('')
  })

  it('refuses a record by a key other than the certified run key', async () => {
    const s = signer()
    await s.runKey(NS, SESSION)
    await expect(
      s.signRun(NS, SESSION, unsignedRecord({ creator_key: await x(otherSeed) })),
    ).rejects.toThrow(/not the run key/)
  })

  it('refuses a signature that does not verify', async () => {
    holder.signature = () => base64urlEncode(new Uint8Array(64).fill(7))
    await expect(signer().signRun(NS, SESSION, unsignedRecord())).rejects.toThrow(/does not verify/)
  })

  it('co-signs a machine statement and returns it valid', async () => {
    const statement = await machineStatementByPerson()
    const both = await signer().cosign(statement)
    expect(both.signatures).toHaveLength(2)
    expect(await statementErrors(both)).toEqual([])
  })

  it('refuses to co-sign for another machine key, or an answer over other claims', async () => {
    await expect(
      signer().cosign(await machineStatementByPerson(await x(otherSeed))),
    ).rejects.toThrow(/another machine key/)
    holder.cosigned = (s) => ({ ...s, payload: s.payload + 'A' })
    await expect(signer().cosign(await machineStatementByPerson())).rejects.toThrow(/other claims/)
  })

  it('refuses a co-signed answer that changed the person’s entry or added another key’s', async () => {
    holder.cosigned = (s) => ({
      payload: s.payload,
      signatures: [
        { ...s.signatures[0]!, signature: s.signatures[1]!.signature },
        s.signatures[1]!,
      ],
    })
    await expect(signer().cosign(await machineStatementByPerson())).rejects.toThrow(
      /changed an entry/,
    )
    const statement = await machineStatementByPerson()
    const claims = JSON.parse(
      Buffer.from(statement.payload, 'base64url').toString('utf-8'),
    ) as MachineStatementClaims
    const byOther = await signStatement(claims, [personSeed, otherSeed])
    holder.cosigned = (s) => ({
      payload: s.payload,
      signatures: [s.signatures[0]!, byOther.signatures[1]!],
    })
    await expect(signer().cosign(statement)).rejects.toThrow(/not the pinned machine key/)
  })

  it('loads a valid statement for the pinned key and refuses one for another', async () => {
    const both = await signer().cosign(await machineStatementByPerson())
    await signer().loadStatement(both, [])
    expect(requests.at(-1)!['op']).toBe('load-statement')
    expect(requests.at(-1)).not.toHaveProperty('revocations')
    await expect(
      signer().loadStatement(await machineStatementByPerson(await x(otherSeed)), []),
    ).rejects.toThrow(/another machine key/)
  })

  it('returns the binding of the device it asked for, by the pinned key', async () => {
    const device = await someDevice()
    const extra = { ...device, seed: 'never sent' }
    const binding = await signer().bindDevice(extra)
    expect(requests).toEqual([{ v: 1, op: 'bind-device', device }])
    expect(await checkDeviceBinding(binding, machineX)).toEqual({
      ...device,
      binding_type: DEVICE_BINDING_TYPE,
      machine_key: ed25519Jwk(machineX),
    })
    // Not a statement: §1.13.1 rejects it, so no person walk ever reads it.
    expect(await statementErrors(binding)).not.toEqual([])
  })

  it('refuses a binding of another device, by another key, or one that does not verify', async () => {
    const device = await someDevice()
    const other = await bindingOf({ ...device, workspace: 'another' })
    for (const change of [
      { box: await x(personSeed) },
      { device: await x(personSeed) },
      { join: 'j-2' },
      { workspace: 'another' },
    ]) {
      const swapped = await bindingOf({ ...device, ...change })
      holder.bound = () => swapped
      await expect(signer().bindDevice(device)).rejects.toThrow(/of another device/)
    }
    const byOther = await bindingOf(device, { seed: otherSeed })
    holder.bound = () => byOther
    await expect(signer().bindDevice(device)).rejects.toThrow(/not by the machine key/)
    holder.bound = (b) => ({ ...b, payload: other.payload })
    await expect(signer().bindDevice(device)).rejects.toThrow(/does not verify/)
    holder.bound = () => undefined
    await expect(signer().bindDevice(device)).rejects.toThrow(/not a JWS object/)
  })

  it('refuses a device that can’t be bound before asking', async () => {
    const device = await someDevice()
    for (const change of [
      { box: 'short' },
      { device: `${device.device}=` },
      { device: machineX },
      { workspace: '' },
      { workspace: 'a b' },
      { join: 'x'.repeat(257) },
    ]) {
      await expect(signer().bindDevice({ ...device, ...change })).rejects.toThrow(/not valid/)
    }
    expect(requests).toHaveLength(0)
    await expect(signer().bindDevice({ ...device, join: '' })).resolves.toBeDefined()
  })

  it('surfaces whether a refusal is retryable', async () => {
    holder.refuse = { error: 'not_ready', retryable: true }
    const error = await signer()
      .publicKey()
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(MachineSignerRefusal)
    expect((error as MachineSignerRefusal).retryable).toBe(true)
    holder.refuse = { error: 'scope' }
    const final = await signer()
      .publicKey()
      .catch((e: unknown) => e)
    expect((final as MachineSignerRefusal).retryable).toBe(false)
  })

  it('refuses a socket that is a symbolic link', async () => {
    const link = join(dir, 'link.sock')
    symlinkSync(socketPath, link)
    const s = createMachineSigner({ socketPath: link, machineKey: machineX })
    await expect(s.publicKey()).rejects.toThrow(/symbolic link/)
  })

  it.runIf(process.getuid?.() === 0)(
    'refuses a socket another account owns unless it is the named holder uid',
    async () => {
      chownSync(socketPath, 4242, 4242)
      await expect(signer().publicKey()).rejects.toThrow(/belongs to another account/)
      const named = createMachineSigner({ socketPath, machineKey: machineX, holderUid: 4242 })
      await expect(named.publicKey()).resolves.toBe(machineX)
    },
  )

  it('refuses a socket in a directory a group or other users can write', async () => {
    chmodSync(dir, 0o770)
    await expect(signer().publicKey()).rejects.toThrow(/writable by group or others/)
  })
})

describe('machineSignerFromEnv', () => {
  it('returns null without a socket and refuses a socket without a pinned key', () => {
    expect(machineSignerFromEnv({})).toBeNull()
    expect(() => machineSignerFromEnv({ ATRIB_MACHINE_SIGNER_SOCK: '/tmp/x.sock' })).toThrow(
      /pinned machine key/,
    )
  })

  it('reads the key, the holder uid and the timeout', () => {
    const s = machineSignerFromEnv({
      ATRIB_MACHINE_SIGNER_SOCK: socketPath,
      ATRIB_MACHINE_SIGNER_PUBKEY: machineX,
      ATRIB_MACHINE_SIGNER_UID: '499',
      ATRIB_MACHINE_SIGNER_TIMEOUT_MS: '2000',
    })
    expect(s?.machineKey).toBe(machineX)
    expect(() =>
      machineSignerFromEnv({
        ATRIB_MACHINE_SIGNER_SOCK: socketPath,
        ATRIB_MACHINE_SIGNER_PUBKEY: machineX,
        ATRIB_MACHINE_SIGNER_UID: '-1',
      }),
    ).toThrow(/non-negative/)
    for (const uid of [' ', '1e3', '0x10']) {
      expect(() =>
        machineSignerFromEnv({
          ATRIB_MACHINE_SIGNER_SOCK: socketPath,
          ATRIB_MACHINE_SIGNER_PUBKEY: machineX,
          ATRIB_MACHINE_SIGNER_UID: uid,
        }),
      ).toThrow(/non-negative/)
    }
  })
})
