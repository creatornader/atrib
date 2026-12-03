// SPDX-License-Identifier: Apache-2.0

/**
 * Interop between §1.13 statements (D194) and an independent JOSE
 * implementation, the `jose` library: every statement in the person-machine
 * corpus that statementErrors accepts, in any family (statement, walk and
 * rule 4 inputs), verifies under jose's General JWS JSON
 * Serialization verifier with each signer's Ed25519 JWK, and a statement
 * jose signs with RFC 9864 `Ed25519` passes statementErrors.
 */

import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { GeneralSign, generalVerify, importJWK } from 'jose'
import { base64urlEncode, getPublicKey } from '@atrib/mcp'
import {
  MACHINE_STATEMENT_TYPE,
  PERSON_ROTATION_TYPE,
  PERSON_STATEMENT_TYPE,
  STATEMENT_TYP,
  ed25519Jwk,
  jwkThumbprint,
  signStatement,
  statementErrors,
  statementHash,
} from '../src/index.js'
import canonicalize from 'canonicalize'
import * as ed from '@noble/ed25519'

const ROOT = join(__dirname, '../../../spec/conformance/person-machine')
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
  cases: Array<{ file: string }>
  keys: Record<string, string>
}
type Statement = { payload: string; signatures: Array<{ protected: string }> }

/** Every object in a case's input that has the shape of a JWS statement. */
function collect(value: unknown, out: Statement[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collect(item, out)
  } else if (typeof value === 'object' && value !== null) {
    const o = value as Record<string, unknown>
    if (typeof o['payload'] === 'string' && Array.isArray(o['signatures'])) {
      out.push(o as unknown as Statement)
    }
    for (const item of Object.values(o)) collect(item, out)
  }
}

const seen = new Map<string, { name: string; statement: Statement }>()
for (const c of manifest.cases) {
  const body = JSON.parse(readFileSync(join(ROOT, c.file), 'utf8')) as {
    name: string
    input: unknown
  }
  const found: Statement[] = []
  collect(body.input, found)
  for (const statement of found) {
    const id = JSON.stringify(statement)
    if (!seen.has(id)) seen.set(id, { name: body.name, statement })
  }
}
const validStatements: Array<{ name: string; statement: Statement }> = []
for (const entry of seen.values()) {
  if ((await statementErrors(entry.statement)).length === 0) validStatements.push(entry)
}

describe('§1.13 statements interoperate with the jose library', () => {
  it('has valid statements of every type to check', async () => {
    const types = new Set(
      validStatements.map(
        ({ statement }) =>
          (
            JSON.parse(Buffer.from(statement.payload, 'base64url').toString('utf8')) as {
              statement_type: string
            }
          ).statement_type,
      ),
    )
    expect([...types].sort()).toEqual(Object.keys(STATEMENT_TYP).sort())
  })

  for (const [i, { name, statement }] of validStatements.entries()) {
    it(`jose verifies every signature entry of statement ${i} (first in ${name})`, async () => {
      const signatures = statement.signatures as Array<{ protected: string; signature: string }>
      const claims = JSON.parse(Buffer.from(statement.payload, 'base64url').toString('utf8')) as {
        prev?: string
        statement_type: string
      }
      // The second entry of a later person statement or a rotation is by
      // the recovery key in force, which only the walk knows; a corpus copy
      // may break it on purpose. There, jose must agree with a direct
      // Ed25519 check rather than accept.
      const walkChecked =
        claims.statement_type === PERSON_ROTATION_TYPE ||
        (claims.statement_type === PERSON_STATEMENT_TYPE && claims.prev !== undefined)
      const byKid = new Map(Object.values(manifest.keys).map((x) => [jwkThumbprint(x), x]))
      for (const [index, entry] of signatures.entries()) {
        const header = JSON.parse(Buffer.from(entry.protected, 'base64url').toString('utf8')) as {
          alg: string
          kid: string
        }
        expect(header.alg).toBe('Ed25519')
        const x = byKid.get(header.kid)
        expect(x, `kid ${header.kid} names a corpus key`).toBeDefined()
        const key = await importJWK({ ...ed25519Jwk(x!) }, 'Ed25519')
        // generalVerify accepts when any entry verifies under the key, so
        // check each entry alone.
        const single = { payload: statement.payload, signatures: [entry] }
        if (walkChecked && index === 1) {
          const direct = await ed.verifyAsync(
            Buffer.from(entry.signature, 'base64url'),
            new TextEncoder().encode(`${entry.protected}.${statement.payload}`),
            Buffer.from(x!, 'base64url'),
          )
          const viaJose = await generalVerify(single, key, { algorithms: ['Ed25519'] }).then(
            () => true,
            () => false,
          )
          expect(viaJose).toBe(direct)
          continue
        }
        const result = await generalVerify(single, key, { algorithms: ['Ed25519'] })
        expect(Buffer.from(result.payload).toString('base64url')).toBe(statement.payload)
      }
    })
  }

  it('jose verifies a statement signStatement made', async () => {
    const seeds = [new Uint8Array(32).fill(0x43), new Uint8Array(32).fill(0x44)]
    const [person, machine] = await Promise.all(
      seeds.map(async (s) => base64urlEncode(await getPublicKey(s))),
    )
    const statement = await signStatement(
      {
        counter: 1,
        exp: 1_800_000_000,
        machine_key: ed25519Jwk(machine!),
        machine_name: 'laptop',
        person_key: ed25519Jwk(person!),
        statement_type: MACHINE_STATEMENT_TYPE,
      },
      seeds,
    )
    expect(await statementErrors(statement)).toEqual([])
    for (const [i, x] of [person!, machine!].entries()) {
      const key = await importJWK({ ...ed25519Jwk(x) }, 'Ed25519')
      const single = { payload: statement.payload, signatures: [statement.signatures[i]!] }
      await expect(generalVerify(single, key, { algorithms: ['Ed25519'] })).resolves.toBeDefined()
    }
  })

  it('accepts a machine statement jose signed', async () => {
    const seeds = [new Uint8Array(32).fill(0x41), new Uint8Array(32).fill(0x42)]
    const [person, machine] = await Promise.all(
      seeds.map(async (s) => base64urlEncode(await getPublicKey(s))),
    )
    const claims = {
      counter: 1,
      exp: 1_800_000_000,
      machine_key: ed25519Jwk(machine!),
      machine_name: 'laptop',
      person_key: ed25519Jwk(person!),
      statement_type: MACHINE_STATEMENT_TYPE,
    }
    const payload = new TextEncoder().encode(canonicalize(claims)!)
    const signer = new GeneralSign(payload)
    for (const [i, x] of [person!, machine!].entries()) {
      const key = await importJWK({ ...ed25519Jwk(x), d: base64urlEncode(seeds[i]!) }, 'Ed25519')
      signer.addSignature(key).setProtectedHeader({
        alg: 'Ed25519',
        kid: jwkThumbprint(x),
        typ: STATEMENT_TYP[MACHINE_STATEMENT_TYPE]!,
      })
    }
    const statement = await signer.sign()
    expect(await statementErrors(statement)).toEqual([])
    expect(statementHash(statement)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })
})
