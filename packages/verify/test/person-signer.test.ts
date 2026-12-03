import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server, type Socket } from 'node:net'
import { chmodSync, chownSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as ed from '@noble/ed25519'
import { base64urlDecode, base64urlEncode } from '@atrib/mcp'
import {
  APPROVAL_KEY_REVOCATION_TYPE,
  MACHINE_REVOCATION_TYPE,
  MACHINE_STATEMENT_TYPE,
  PERSON_FREEZE_TYPE,
  ed25519Jwk,
  joinCode,
  joinCommitment,
  normalizeJoinCode,
  signStatement,
  statementErrors,
  statementHash,
  type JoinRequest,
  type MachineRevocationClaims,
  type MachineStatementClaims,
  type Statement,
  type StatementClaims,
} from '../src/person-machine.js'
import {
  createPersonSigner,
  personSignerFromEnv,
  type PersonTakeAwayClaims,
} from '../src/person-signer.js'

const personSeed = new Uint8Array(32).fill(0x31)
const machineSeed = new Uint8Array(32).fill(0x32)
const otherSeed = new Uint8Array(32).fill(0x33)
const x = async (seed: Uint8Array) => base64urlEncode(await ed.getPublicKeyAsync(seed))

let dir: string
let socketPath: string
let server: Server | undefined
let personX: string
let machineX: string

interface Holder {
  /** What the person types at the holder for a code the joining machine shows. */
  typed: (code: string) => string
  /** Rewrites the machine statement claims the holder signs. */
  claims: (c: MachineStatementClaims) => StatementClaims
  /** Rewrites the statement the holder answers with. */
  answer: (s: Statement) => unknown
  seed: Uint8Array
  holderNonce: Uint8Array
  /** Never answers, as a holder waiting on a press that never comes. */
  silent?: boolean
  /** Answers with these raw bytes instead, or closes without answering for ''. */
  raw?: string
  /** Waits this long before handling a request. */
  delayMs?: number
}

let holder: Holder

function reply(socket: Socket, body: Record<string, unknown>): void {
  socket.end(`${JSON.stringify({ v: 1, ...body })}\n`)
}

/** A holder like the one §1.13.11 describes, with a person who types what `typed` returns. */
async function startHolder(): Promise<void> {
  let open: string | null = null
  server = createServer((socket) => {
    let text = ''
    socket.on('data', (chunk) => {
      text += chunk.toString('utf-8')
      const newline = text.indexOf('\n')
      if (newline === -1 || holder.silent) return
      if (holder.delayMs !== undefined) {
        const wait = holder.delayMs
        delete holder.delayMs
        setTimeout(() => socket.emit('data', Buffer.alloc(0)), wait)
        return
      }
      if (holder.raw !== undefined) {
        socket.end(holder.raw)
        return
      }
      const req = JSON.parse(text.slice(0, newline)) as Record<string, unknown>
      void handle(req, socket).catch((e: Error) => reply(socket, { ok: false, error: e.message }))
    })
  })
  const handle = async (req: Record<string, unknown>, socket: Socket): Promise<void> => {
    if (req['op'] === 'join-commit') {
      open = req['commitment'] as string
      reply(socket, { ok: true, holder_nonce: base64urlEncode(holder.holderNonce) })
      return
    }
    if (req['op'] === 'join-reveal') {
      const J = req['join_request'] as JoinRequest
      const nonce = base64urlDecode(req['machine_nonce'] as string)
      if (open === null || req['commitment'] !== open || joinCommitment(J, nonce) !== open) {
        reply(socket, { ok: false, error: 'commitment does not match' })
        return
      }
      open = null
      if (J.person_key.x !== personX) {
        reply(socket, { ok: false, error: 'another person key' })
        return
      }
      const code = joinCode(req['commitment'] as string, holder.holderNonce, J, nonce)
      if (normalizeJoinCode(holder.typed(code)) !== code) {
        reply(socket, { ok: false, error: 'code mismatch' })
        return
      }
      const claims: MachineStatementClaims = {
        counter: 1,
        exp: 1_900_000_000,
        machine_key: J.machine_key,
        machine_name: J.machine_name,
        person_key: J.person_key,
        statement_type: MACHINE_STATEMENT_TYPE,
      }
      const statement = await signStatement(holder.claims(claims), [holder.seed])
      reply(socket, { ok: true, statement: holder.answer(statement) })
      return
    }
    if (req['op'] === 'sign-statement') {
      const claims = JSON.parse(
        new TextDecoder().decode(base64urlDecode(req['payload'] as string)),
      ) as StatementClaims
      const statement = await signStatement(claims, [holder.seed])
      reply(socket, { ok: true, statement: holder.answer(statement) })
      return
    }
    reply(socket, { ok: false, error: 'unknown op' })
  }
  await new Promise<void>((resolve) => server!.listen(socketPath, resolve))
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'atrib-person-signer-'))
  socketPath = join(dir, 'person.sock')
  personX = await x(personSeed)
  machineX = await x(machineSeed)
  holder = {
    typed: (code) => code,
    claims: (c) => c,
    answer: (s) => s,
    seed: personSeed,
    holderNonce: new Uint8Array(32).fill(0x44),
  }
  await startHolder()
})

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
  server = undefined
  rmSync(dir, { recursive: true, force: true })
})

const joinRequest = (): JoinRequest => ({
  machine_key: ed25519Jwk(machineX),
  machine_name: 'studio',
  person_key: ed25519Jwk(personX),
})

/** The joining machine's side and the relay, end to end. */
async function join_(request = joinRequest()) {
  const signer = createPersonSigner({ socketPath, personKey: personX })
  const machineNonce = new Uint8Array(32).fill(0x55)
  const commitment = joinCommitment(request, machineNonce)
  const holderNonce = await signer.joinCommit(commitment)
  return signer.joinReveal(commitment, request, machineNonce).then((statement) => ({
    statement,
    holderNonce,
  }))
}

describe('person signer join', () => {
  it('relays a join and returns a machine statement the machine completes', async () => {
    const { statement, holderNonce } = await join_()
    expect(holderNonce).toEqual(holder.holderNonce)
    expect(statement.signatures).toHaveLength(1)
    const own = await signStatement(
      JSON.parse(new TextDecoder().decode(base64urlDecode(statement.payload))) as StatementClaims,
      [machineSeed],
    )
    const complete = {
      payload: statement.payload,
      signatures: [...statement.signatures, own.signatures[0]!],
    }
    expect(await statementErrors(complete)).toEqual([])
  })

  it('surfaces the holder refusing a wrong code', async () => {
    holder.typed = () => 'AAAA-AAAA'
    await expect(join_()).rejects.toThrow(/refused: code mismatch/)
  })

  it('rejects a statement signed by another key than the pinned person key', async () => {
    holder.seed = otherSeed
    await expect(join_()).rejects.toThrow(/protected header is not/)
  })

  it('rejects a statement for another person key', async () => {
    const other = await x(otherSeed)
    holder.seed = otherSeed
    holder.claims = (c) => ({ ...c, person_key: ed25519Jwk(other) })
    await expect(join_()).rejects.toThrow(/another person key/)
  })

  it('rejects a statement for another machine name or key', async () => {
    holder.claims = (c) => ({ ...c, machine_name: 'laptop' })
    await expect(join_()).rejects.toThrow(/does not match the join/)
    const otherKey = ed25519Jwk(await x(otherSeed))
    holder.claims = (c) => ({ ...c, machine_key: otherKey })
    await expect(join_()).rejects.toThrow(/does not match the join/)
  })

  it('rejects a statement wider than the request', async () => {
    const request = { ...joinRequest(), exp: 1_800_000_000 }
    await expect(join_(request)).rejects.toThrow(/does not match the join/)
  })

  it('rejects a statement of another type', async () => {
    holder.claims = (c) => ({
      counter: 1,
      machine_key: c.machine_key,
      machine_statement_hash: `sha256:${'0'.repeat(64)}`,
      person_key: c.person_key,
      revocation_reason: 'retirement',
      statement_type: MACHINE_REVOCATION_TYPE,
    })
    await expect(join_()).rejects.toThrow(/not of type/)
  })

  it('rejects a broken signature, an extra entry or an extra member', async () => {
    holder.answer = (s) => ({
      ...s,
      signatures: [{ ...s.signatures[0]!, signature: base64urlEncode(new Uint8Array(64)) }],
    })
    await expect(join_()).rejects.toThrow(/does not verify/)
    holder.answer = (s) => ({ ...s, signatures: [s.signatures[0]!, s.signatures[0]!] })
    await expect(join_()).rejects.toThrow(/exactly one signature entry/)
    holder.answer = (s) => ({ ...s, header: {} })
    await expect(join_()).rejects.toThrow(/members other than/)
  })

  it('rejects a payload that is not JCS and an entry with a third member', async () => {
    holder.answer = (s) => {
      const claims = JSON.parse(new TextDecoder().decode(base64urlDecode(s.payload))) as Record<
        string,
        unknown
      >
      const reordered = JSON.stringify(Object.fromEntries(Object.entries(claims).reverse()))
      return { ...s, payload: base64urlEncode(new TextEncoder().encode(reordered)) }
    }
    await expect(join_()).rejects.toThrow(/not JCS/)
    holder.answer = (s) => ({ ...s, signatures: [{ ...s.signatures[0]!, header: {} }] })
    await expect(join_()).rejects.toThrow(/members other than protected and signature/)
  })

  it('rejects machine claims that are not well formed', async () => {
    holder.claims = (c) => ({ ...c, machine_key: { ...c.machine_key, d: 'AAAA' } as never })
    await expect(join_()).rejects.toThrow(/malformed machine statement/)
    holder.claims = (c) => {
      const { exp: _, ...rest } = c
      return rest as never
    }
    await expect(join_()).rejects.toThrow(/malformed machine statement/)
    const malformed: Array<(c: MachineStatementClaims) => StatementClaims> = [
      (c) => ({ ...c, counter: 1.5 }),
      (c) => ({ ...c, person_key: { ...c.person_key, use: 'sig' } as never }),
      (c) => ({ ...c, extra: 1 }) as never,
      (c) => ({ ...c, nbf: -1 }),
      (c) => ({ ...c, nbf: c.exp }),
      (c) => ({ ...c, nbf: null }) as never,
      (c) => ({ ...c, machine_name: 'Studio' }),
      (c) => ({ ...c, machine_key: c.person_key }),
    ]
    for (const rewrite of malformed) {
      holder.claims = rewrite
      await expect(join_()).rejects.toThrow(/malformed machine statement/)
    }
  })

  it('refuses a reveal that does not match the commitment before asking', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const request = joinRequest()
    const commitment = joinCommitment(request, new Uint8Array(32).fill(1))
    await expect(
      signer.joinReveal(commitment, request, new Uint8Array(32).fill(2)),
    ).rejects.toThrow(/does not match the join commitment/)
  })

  it('refuses a join request for another person key before asking', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const request = { ...joinRequest(), person_key: ed25519Jwk(await x(otherSeed)) }
    await expect(
      signer.joinReveal(`sha256:${'1'.repeat(64)}`, request, new Uint8Array(32)),
    ).rejects.toThrow(/another person key/)
  })

  it('rejects a holder nonce that is not 32 bytes and a malformed commitment', async () => {
    holder.holderNonce = new Uint8Array(16)
    const signer = createPersonSigner({ socketPath, personKey: personX })
    await expect(signer.joinCommit(`sha256:${'2'.repeat(64)}`)).rejects.toThrow(/not 32 bytes/)
    await expect(signer.joinCommit('sha256:XYZ')).rejects.toThrow(/64 lowercase hex/)
  })
})

describe('person signer revocations', () => {
  const revocation = async (): Promise<MachineRevocationClaims> => {
    const { statement } = await join_()
    return {
      counter: 2,
      machine_key: ed25519Jwk(machineX),
      machine_statement_hash: statementHash(statement),
      person_key: ed25519Jwk(personX),
      revocation_reason: 'compromise',
      statement_type: MACHINE_REVOCATION_TYPE,
    }
  }

  it('signs a machine revocation the person key signs alone', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const statement = await signer.signStatement(await revocation())
    expect(await statementErrors(statement)).toEqual([])
  })

  it('rejects an answer over other claims', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const claims = await revocation()
    const other = await signStatement({ ...claims, counter: 3 }, [personSeed])
    holder.answer = () => other
    await expect(signer.signStatement(claims)).rejects.toThrow(/over other claims/)
  })

  it('names the counter a holder requires when it refuses one', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const claims = await revocation()
    holder.raw = `${JSON.stringify({ v: 1, ok: false, error: 'counter', counter: 3 })}\n`
    await expect(signer.signStatement(claims)).rejects.toThrow(/refused: counter \(counter 3\)/)
  })

  it('rejects an answer by another key', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const claims = await revocation()
    holder.seed = otherSeed
    await expect(signer.signStatement(claims)).rejects.toThrow(/protected header is not/)
  })

  it('refuses other statement types and revocations with signer_key', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const freeze = {
      counter: 1,
      person_key: ed25519Jwk(personX),
      statement_type: PERSON_FREEZE_TYPE,
    } as unknown as PersonTakeAwayClaims
    await expect(signer.signStatement(freeze)).rejects.toThrow(/signs only machine revocations/)
    const withSigner = {
      ...(await revocation()),
      signer_key: { crv: 'P-256', kty: 'EC', x: 'a', y: 'b' },
      signer_statement_hash: `sha256:${'3'.repeat(64)}`,
    } as PersonTakeAwayClaims
    await expect(signer.signStatement(withSigner)).rejects.toThrow(/signed by its approval key/)
    const otherPerson = { ...(await revocation()), person_key: ed25519Jwk(await x(otherSeed)) }
    await expect(signer.signStatement(otherPerson)).rejects.toThrow(/another person key/)
  })

  it('signs an approval-key revocation', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({
      format: 'jwk',
    })
    const claims = {
      approval_key: { crv: 'P-256', kty: 'EC', x: jwk.x, y: jwk.y },
      approval_key_statement_hash: `sha256:${'4'.repeat(64)}`,
      counter: 1,
      person_key: ed25519Jwk(personX),
      revocation_reason: 'retirement',
      statement_type: APPROVAL_KEY_REVOCATION_TYPE,
    } as PersonTakeAwayClaims
    const statement = await signer.signStatement(claims)
    expect(await statementErrors(statement)).toEqual([])
  })

  it('refuses a signed answer that is not valid on its own', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const claims = {
      approval_key: { crv: 'P-256', kty: 'EC', x: 'a', y: 'b' },
      approval_key_statement_hash: `sha256:${'4'.repeat(64)}`,
      counter: 1,
      person_key: ed25519Jwk(personX),
      revocation_reason: 'retirement',
      statement_type: APPROVAL_KEY_REVOCATION_TYPE,
    } as PersonTakeAwayClaims
    // The approval key is not a point on the curve, so the statement is
    // malformed and the client refuses the answer after the holder signs.
    await expect(signer.signStatement(claims)).rejects.toThrow(/invalid statement/)
  })
})

describe('person signer configuration', () => {
  it('returns null without a socket and throws without a pinned key', () => {
    expect(personSignerFromEnv({})).toBeNull()
    expect(() => personSignerFromEnv({ ATRIB_PERSON_SIGNER_SOCK: socketPath })).toThrow(
      /ATRIB_PERSON_SIGNER_PUBKEY/,
    )
    const signer = personSignerFromEnv({
      ATRIB_PERSON_SIGNER_SOCK: socketPath,
      ATRIB_PERSON_SIGNER_PUBKEY: personX,
    })
    expect(signer?.personKey).toBe(personX)
  })

  it('refuses a key that is not 32 canonical bytes', () => {
    expect(() => createPersonSigner({ socketPath, personKey: 'abc' })).toThrow(/32 bytes/)
  })

  it('refuses a socket in a directory group or others can write', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    chmodSync(dir, 0o777)
    await expect(signer.joinCommit(`sha256:${'5'.repeat(64)}`)).rejects.toThrow(/group or others/)
    chmodSync(dir, 0o770)
    await expect(signer.joinCommit(`sha256:${'5'.repeat(64)}`)).rejects.toThrow(/group or others/)
  })

  it('refuses a symbolic link to the socket and a missing socket', async () => {
    const link = join(dir, 'link.sock')
    symlinkSync(socketPath, link)
    const viaLink = createPersonSigner({ socketPath: link, personKey: personX })
    await expect(viaLink.joinCommit(`sha256:${'5'.repeat(64)}`)).rejects.toThrow(/symbolic link/)
    const missing = createPersonSigner({ socketPath: join(dir, 'none.sock'), personKey: personX })
    await expect(missing.joinCommit(`sha256:${'5'.repeat(64)}`)).rejects.toThrow(
      /^atrib: person signer socket: /,
    )
  })

  it('clamps a timeout above what setTimeout can hold', async () => {
    holder.delayMs = 30
    const signer = createPersonSigner({ socketPath, personKey: personX, timeoutMs: 2 ** 31 })
    await expect(signer.joinCommit(`sha256:${'8'.repeat(64)}`)).resolves.toHaveLength(32)
    expect(() => createPersonSigner({ socketPath, personKey: personX, timeoutMs: 0 })).toThrow(
      /positive number/,
    )
  })

  it.runIf(process.getuid?.() === 0)(
    'refuses a socket or directory another account owns',
    async () => {
      const signer = createPersonSigner({ socketPath, personKey: personX })
      chownSync(socketPath, 65534, 65534)
      await expect(signer.joinCommit(`sha256:${'9'.repeat(64)}`)).rejects.toThrow(
        /socket belongs to another account/,
      )
      chownSync(socketPath, 0, 0)
      chownSync(dir, 65534, 65534)
      await expect(signer.joinCommit(`sha256:${'9'.repeat(64)}`)).rejects.toThrow(
        /directory belongs to another account/,
      )
      chownSync(dir, 0, 0)
    },
  )

  it('refuses a timeout setting that is not a positive number', () => {
    expect(() =>
      personSignerFromEnv({
        ATRIB_PERSON_SIGNER_SOCK: socketPath,
        ATRIB_PERSON_SIGNER_PUBKEY: personX,
        ATRIB_PERSON_SIGNER_TIMEOUT_MS: 'soon',
      }),
    ).toThrow(/positive number/)
  })

  it('rejects a response that is not v1, too large, or missing', async () => {
    const signer = createPersonSigner({ socketPath, personKey: personX })
    const commit = () => signer.joinCommit(`sha256:${'7'.repeat(64)}`)
    holder.raw = `${JSON.stringify({ v: 2, ok: true, holder_nonce: base64urlEncode(new Uint8Array(32)) })}\n`
    await expect(commit()).rejects.toThrow(/not a v1 object/)
    holder.raw = `{"v":1,"ok":true,"pad":"${'a'.repeat(70 * 1024)}"}\n`
    await expect(commit()).rejects.toThrow(/too large/)
    holder.raw = ''
    await expect(commit()).rejects.toThrow(/without answering/)
  })

  it('times out when the holder does not answer', async () => {
    holder.silent = true
    const signer = createPersonSigner({ socketPath, personKey: personX, timeoutMs: 50 })
    await expect(signer.joinCommit(`sha256:${'6'.repeat(64)}`)).rejects.toThrow(/timed out/)
  })
})
