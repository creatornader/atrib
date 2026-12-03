// SPDX-License-Identifier: Apache-2.0

/**
 * Interop between §1.13 statements (D194) and an independent JOSE
 * implementation, the `jose` library: every valid statement in the
 * person-machine corpus verifies under jose's General JWS JSON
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
  STATEMENT_TYP,
  ed25519Jwk,
  jwkThumbprint,
  signStatement,
  statementErrors,
  statementHash,
} from '../src/index.js'
import canonicalize from 'canonicalize'

const ROOT = join(__dirname, '../../../spec/conformance/person-machine')
const manifest = JSON.parse(readFileSync(join(ROOT, 'manifest.json'), 'utf8')) as {
  cases: Array<{ file: string }>
  keys: Record<string, string>
}
const statementCases = manifest.cases
  .map(
    (c) =>
      JSON.parse(readFileSync(join(ROOT, c.file), 'utf8')) as {
        name: string
        family: string
        input: { statement?: Record<string, unknown> }
        expected: { errors?: string[] }
      },
  )
  .filter((c) => c.family === 'statement' && c.expected.errors?.length === 0)

describe('§1.13 statements interoperate with the jose library', () => {
  it('has valid statement cases to check', () => {
    expect(statementCases.length).toBeGreaterThanOrEqual(2)
  })

  for (const c of statementCases) {
    it(`jose verifies every signature entry of ${c.name}`, async () => {
      const statement = c.input.statement!
      const signatures = statement['signatures'] as Array<{ protected: string }>
      const byKid = new Map(Object.values(manifest.keys).map((x) => [jwkThumbprint(x), x]))
      for (const entry of signatures) {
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
        const single = { payload: statement['payload'] as string, signatures: [entry] }
        const result = await generalVerify(single, key, { algorithms: ['Ed25519'] })
        expect(Buffer.from(result.payload).toString('base64url')).toBe(statement['payload'])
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
