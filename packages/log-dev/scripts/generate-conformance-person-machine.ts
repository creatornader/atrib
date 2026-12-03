/**
 * Generate the person-machine conformance corpus (spec §1.13, D193, D194).
 *
 * Run with:
 *   pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-person-machine.ts
 *
 * Output: spec/conformance/person-machine/cases/*.json + manifest.json
 *
 * Four case families:
 *
 *   A. Statements. Each statement is a JWS (RFC 7515) in the General JWS
 *      JSON Serialization over the JCS form of its claims, with Ed25519
 *      JWK keys (RFC 8037) and one signature entry per signer role, named
 *      by RFC 7638 thumbprint. The cases pin the payload, the statement
 *      hash over the payload bytes, and the standalone validity error
 *      codes (§1.13.1-§1.13.5).
 *   B. Person walk (§1.13.7): chain building from a trusted anchor,
 *      rotations retiring the old key, a thief's rival genesis, machine
 *      co-signatures, forks, the in-force rule, revocation rows, scope
 *      attenuation, and the error codes.
 *   C. §1.9.2 rule 4 revoker authorization, including the unresolved
 *      state of §1.9.3.
 *   D. Join code (§1.13.6): commitment, code, typed-code normalization.
 *
 * Expected walk outputs are written by hand from the spec text; only
 * byte-level values (payloads, hashes, the join code) are computed here,
 * with primitives independent of the reference implementation. All keys
 * derive from fixed seeds and every time is hardcoded, so regeneration is
 * byte-identical (Ed25519 signatures are deterministic).
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import * as ed from '@noble/ed25519'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import {
  base64urlDecode,
  base64urlEncode,
  canonicalRecord,
  genesisChainRoot,
  getPublicKey,
  signRecord,
  type AtribRecord,
} from '@atrib/mcp'

ed.hashes.sha512 = sha512
ed.hashes.sha512Async = (m) => Promise.resolve(sha512(m))

const HERE = dirname(fileURLToPath(import.meta.url))
const CORPUS_ROOT = resolve(HERE, '../../../spec/conformance/person-machine')
const CASES_DIR = join(CORPUS_ROOT, 'cases')
mkdirSync(CASES_DIR, { recursive: true })

const seed = (byte: number) => new Uint8Array(32).fill(byte)
const SEEDS = {
  person: seed(0x11),
  recovery: seed(0x12),
  machine: seed(0x13),
  run: seed(0x14),
  person2: seed(0x15),
  recovery2: seed(0x16),
  thief: seed(0x17),
  thiefRecovery: seed(0x18),
  stranger: seed(0x1a),
}

const DAY = 86_400_000
const REF = Date.UTC(2026, 0, 1, 0, 0, 0)
const RECORD_TIME = REF + 60_000
const TRUSTED_TIME = REF + 120_000
const TOOL_CALL_URI = 'https://atrib.dev/v1/types/tool_call'
const OBSERVATION_URI = 'https://atrib.dev/v1/types/observation'
const KEY_REVOCATION_URI = 'https://atrib.dev/v1/types/key_revocation'

const TYP: Record<string, string> = {
  'atrib/person-statement/v1': 'atrib-person-statement+json',
  'atrib/person-rotation/v1': 'atrib-person-rotation+json',
  'atrib/machine-statement/v1': 'atrib-machine-statement+json',
  'atrib/machine-revocation/v1': 'atrib-machine-revocation+json',
}

type Json = Record<string, unknown>

const encoder = new TextEncoder()
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
const sec = (ms: number) => ms / 1000

/** JCS via the shared @atrib/mcp canonicalization path (no second JCS implementation). */
function jcs(value: unknown): string {
  return new TextDecoder().decode(canonicalRecord(value as AtribRecord))
}

/** An Ed25519 JWK (RFC 8037) for a base64url public key. */
const jwk = (x: string): Json => ({ crv: 'Ed25519', kty: 'OKP', x })

/** RFC 7638 thumbprint: required members in lexicographic order, no whitespace. */
const thumb = (x: string): string =>
  base64urlEncode(sha256(encoder.encode(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`)))

/** One signer of a statement: its seed, and overrides for adversarial cases. */
interface Signer {
  seed: Uint8Array
  kid?: string
  header?: Json
  /** Exact protected-header text, for headers that are not JCS. */
  rawHeader?: string
}

/**
 * A statement as a General JWS JSON Serialization object. `payload` is
 * the base64url of the JCS claims unless `rawPayload` gives other bytes.
 */
async function jws(
  claims: Json,
  signers: Array<Uint8Array | Signer>,
  opts: { typ?: string; rawPayload?: string } = {},
): Promise<Json> {
  const type = claims['statement_type'] as string
  const typ = opts.typ ?? (Object.hasOwn(TYP, type) ? TYP[type]! : 'atrib-unknown-statement+json')
  const payload = base64urlEncode(encoder.encode(opts.rawPayload ?? jcs(claims)))
  const signatures: Json[] = []
  for (const s of signers) {
    const signer: Signer = s instanceof Uint8Array ? { seed: s } : s
    const x = base64urlEncode(await getPublicKey(signer.seed))
    const header = signer.header ?? { alg: 'Ed25519', kid: signer.kid ?? thumb(x), typ }
    const prot = base64urlEncode(encoder.encode(signer.rawHeader ?? jcs(header)))
    const signature = base64urlEncode(
      await ed.signAsync(encoder.encode(`${prot}.${payload}`), signer.seed),
    )
    signatures.push({ protected: prot, signature })
  }
  return { payload, signatures }
}

/** Decoded claims of a statement built here. */
function claimsOf(statement: Json): Json {
  return JSON.parse(
    new TextDecoder().decode(base64urlDecode(statement['payload'] as string)),
  ) as Json
}

/** Statement hash: "sha256:" + hex(SHA-256(payload bytes)). */
function hashOf(statement: Json): string {
  return 'sha256:' + hex(sha256(base64urlDecode(statement['payload'] as string)))
}

function writeCase(name: string, body: Json): void {
  writeFileSync(join(CASES_DIR, `${name}.json`), JSON.stringify({ name, ...body }, null, 2) + '\n')
}

async function main(): Promise<void> {
  const key = async (s: Uint8Array) => base64urlEncode(await getPublicKey(s))
  const K = {
    person: await key(SEEDS.person),
    recovery: await key(SEEDS.recovery),
    machine: await key(SEEDS.machine),
    run: await key(SEEDS.run),
    person2: await key(SEEDS.person2),
    recovery2: await key(SEEDS.recovery2),
    thief: await key(SEEDS.thief),
    thiefRecovery: await key(SEEDS.thiefRecovery),
    stranger: await key(SEEDS.stranger),
  }

  // ── Statement builders ─────────────────────────────────────────────
  // Signer roles come in a fixed order per type (§1.13.1).
  async function genesis(
    personSeed: Uint8Array,
    personKey: string,
    recSeed: Uint8Array,
    recKey: string,
    extra: Json = {},
  ): Promise<Json> {
    const claims: Json = {
      counter: 0,
      person_key: jwk(personKey),
      recovery_key: jwk(recKey),
      statement_type: 'atrib/person-statement/v1',
      ...extra,
    }
    return jws(claims, [personSeed, recSeed])
  }

  async function personLink(
    prev: Json,
    counter: number,
    personSeed: Uint8Array,
    personKey: string,
    newRecKey: string,
    prevRecSeed: Uint8Array,
  ): Promise<Json> {
    const claims: Json = {
      counter,
      person_key: jwk(personKey),
      prev: hashOf(prev),
      recovery_key: jwk(newRecKey),
      statement_type: 'atrib/person-statement/v1',
    }
    return jws(claims, [personSeed, prevRecSeed])
  }

  async function rotation(
    prev: Json,
    counter: number,
    oldSeed: Uint8Array,
    oldKey: string,
    recSeed: Uint8Array,
    successorSeed: Uint8Array,
    successorKey: string,
    successorRecSeed: Uint8Array,
    successorRecKey: string,
  ): Promise<Json> {
    const claims: Json = {
      counter,
      person_key: jwk(oldKey),
      prev: hashOf(prev),
      statement_type: 'atrib/person-rotation/v1',
      successor_key: jwk(successorKey),
      successor_recovery_key: jwk(successorRecKey),
    }
    return jws(claims, [oldSeed, recSeed, successorSeed, successorRecSeed])
  }

  function machineClaims(
    counter: number,
    personKey: string,
    opts: {
      name?: string
      notBefore?: number
      notAfter?: number
      scope?: Json
      machineKey?: string
    } = {},
  ): Json {
    return {
      counter,
      exp: sec(opts.notAfter ?? REF + 90 * DAY),
      machine_key: jwk(opts.machineKey ?? K.machine),
      machine_name: opts.name ?? 'studio',
      nbf: sec(opts.notBefore ?? REF),
      person_key: jwk(personKey),
      statement_type: 'atrib/machine-statement/v1',
      ...(opts.scope ? { scope: opts.scope } : {}),
    }
  }

  async function machineStatement(
    counter: number,
    personSeed: Uint8Array,
    personKey: string,
    opts: {
      name?: string
      notBefore?: number
      notAfter?: number
      scope?: Json
      machineSeed?: Uint8Array
      machineKey?: string
    } = {},
  ): Promise<Json> {
    return jws(machineClaims(counter, personKey, opts), [
      personSeed,
      opts.machineSeed ?? SEEDS.machine,
    ])
  }

  async function offLogRevocation(
    target: Json,
    counter: number,
    personSeed: Uint8Array,
    reason = 'retirement',
  ): Promise<Json> {
    const t = claimsOf(target)
    const claims: Json = {
      counter,
      machine_key: t['machine_key'],
      machine_statement_hash: hashOf(target),
      person_key: t['person_key'],
      revocation_reason: reason,
      statement_type: 'atrib/machine-revocation/v1',
    }
    return jws(claims, [personSeed])
  }

  async function certificate(
    principalSeed: Uint8Array,
    principalKey: string,
    runKey: string,
    scope?: Json,
  ): Promise<Json> {
    const cert: Json = {
      cert_type: 'atrib/delegation-cert/v1',
      not_after: REF + 3_600_000,
      not_before: REF,
      principal_key: principalKey,
      run_pubkey: runKey,
      ...(scope ? { scope } : {}),
    }
    const unsigned = jcs(cert)
    cert['signature'] = base64urlEncode(await ed.signAsync(encoder.encode(unsigned), principalSeed))
    return cert
  }

  async function record(
    s: Uint8Array,
    creatorKey: string,
    ctx: string,
    eventType = TOOL_CALL_URI,
  ): Promise<AtribRecord> {
    const unsigned: AtribRecord = {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'c1'.repeat(32),
      creator_key: creatorKey,
      chain_root: genesisChainRoot(ctx),
      event_type: eventType,
      context_id: ctx,
      timestamp: RECORD_TIME,
      ...(eventType === TOOL_CALL_URI ? { tool_name: 'search' } : {}),
      signature: '',
    } as AtribRecord
    return signRecord(unsigned, s)
  }

  const cases: string[] = []
  const add = (name: string, body: Json) => {
    writeCase(name, body)
    cases.push(name)
  }

  // ══ Family A: statements ═══════════════════════════════════════════
  const G = await genesis(SEEDS.person, K.person, SEEDS.recovery, K.recovery)
  const SCOPE = { event_types: [TOOL_CALL_URI, OBSERVATION_URI] }
  const MC = machineClaims(3, K.person, { scope: SCOPE })
  const M = await jws(MC, [SEEDS.person, SEEDS.machine])

  const statementCase = (name: string, description: string, statement: Json, errors: string[]) => {
    let payload: string | null = null
    let hash: string | null = null
    try {
      const bytes = base64urlDecode(statement['payload'] as string)
      if (base64urlEncode(bytes) === statement['payload']) {
        payload = new TextDecoder().decode(bytes)
        hash = 'sha256:' + hex(sha256(bytes))
      }
    } catch {
      // no canonical payload: no hash
    }
    add(name, {
      spec_section: '1.13.1',
      family: 'statement',
      description,
      input: { statement },
      expected: { payload_utf8: payload, statement_hash: hash, errors },
    })
  }

  statementCase(
    'statement-genesis',
    'A genesis person statement: counter 0, no prev, signed by the person key and then by the recovery key it names. The payload is the JCS form of the claims, with each key an Ed25519 JWK.',
    G,
    [],
  )
  statementCase(
    'statement-machine',
    'A machine statement with a scope, signed by the person key and co-signed by the machine key over the same payload. nbf and exp are NumericDate seconds.',
    M,
    [],
  )
  statementCase(
    'statement-machine-signature-wrong-key',
    'A machine statement whose second entry names the machine key but is signed by another key: no proof the machine holds machine_key, so it is invalid.',
    await jws(MC, [SEEDS.person, { seed: SEEDS.stranger, kid: thumb(K.machine) }]),
    ['machine_signature_invalid'],
  )
  statementCase(
    'statement-machine-kid-wrong',
    'A machine statement whose second entry is signed by another key and names that key: its kid is not the machine key thumbprint, so the machine entry is invalid.',
    await jws(MC, [SEEDS.person, SEEDS.stranger]),
    ['machine_signature_invalid'],
  )
  statementCase(
    'statement-unknown-field',
    'A claim the type does not define makes the statement invalid, even when both signatures cover it.',
    await jws(
      {
        counter: 1,
        exp: sec(REF + DAY),
        machine_key: jwk(K.machine),
        machine_name: 'studio',
        nickname: 'x',
        person_key: jwk(K.person),
        statement_type: 'atrib/machine-statement/v1',
      },
      [SEEDS.person, SEEDS.machine],
    ),
    ['unknown_field'],
  )
  statementCase(
    'statement-genesis-counter-nonzero',
    'A genesis (no prev) MUST have counter 0.',
    await genesis(SEEDS.person, K.person, SEEDS.recovery, K.recovery, { counter: 2 }),
    ['counter_invalid'],
  )
  statementCase(
    'statement-machine-name-invalid',
    'machine_name must match ^[a-z0-9][a-z0-9-]{0,31}$; uppercase fails.',
    await machineStatement(1, SEEDS.person, K.person, { name: 'Studio' }),
    ['machine_name_invalid'],
  )
  statementCase(
    'statement-window-invalid',
    'nbf >= exp makes a machine statement invalid.',
    await machineStatement(1, SEEDS.person, K.person, {
      notBefore: REF + DAY,
      notAfter: REF + DAY,
    }),
    ['window_invalid'],
  )
  statementCase(
    'statement-type-unknown',
    'An unknown statement_type is rejected after the envelope and headers parse and before any claim check.',
    await jws(
      { counter: 0, person_key: jwk(K.person), statement_type: 'atrib/person-statement/v9' },
      [SEEDS.person],
    ),
    ['statement_type_unknown'],
  )
  statementCase(
    'statement-rotation-self',
    'A rotation whose successor_key equals person_key fails the pairwise-distinct rule.',
    await rotation(
      G,
      1,
      SEEDS.person,
      K.person,
      SEEDS.recovery,
      SEEDS.person,
      K.person,
      SEEDS.recovery2,
      K.recovery2,
    ),
    ['self_statement'],
  )
  statementCase(
    'statement-malformed-key',
    'A machine_key that is not an Ed25519 JWK is malformed; signatures are not checked.',
    await jws({ ...MC, machine_key: 'not-a-key' }, [SEEDS.person, SEEDS.machine]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-malformed-only-code',
    'A malformed statement reports statement_malformed and no other code, even when its counter type and name would also fail, since its signatures cannot be checked.',
    await jws({ ...MC, counter: '3', machine_name: 'BAD', machine_key: 'not-a-key' }, [
      SEEDS.person,
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-type-prototype-name',
    'A statement_type that is an Object.prototype property name is an unknown type like any other; it must not reach a lookup that finds an inherited value.',
    await jws({ counter: 0, person_key: jwk(K.person), statement_type: 'constructor' }, [
      SEEDS.person,
    ]),
    ['statement_type_unknown'],
  )
  {
    // The last of 43 base64url characters carries 2 unused low bits; setting
    // one gives a second string for the same 32 bytes.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const last = alphabet.indexOf(K.machine[42]!)
    const alias = K.machine.slice(0, 42) + alphabet[last | 1]!
    statementCase(
      'statement-key-noncanonical',
      'A machine_key JWK whose x is in a non-canonical base64url form (a nonzero unused trailing bit) decodes to the same 32 bytes but is malformed, so that each key has one string.',
      await jws({ ...MC, machine_key: jwk(alias) }, [SEEDS.person, SEEDS.machine]),
      ['statement_malformed'],
    )
  }
  statementCase(
    'statement-counter-wrong-type',
    'A counter that is present but a string is counter_invalid, not statement_malformed.',
    await genesis(SEEDS.person, K.person, SEEDS.recovery, K.recovery, { counter: '0' }),
    ['counter_invalid'],
  )
  // JOSE envelope and header rules.
  statementCase(
    'statement-jwk-private-member',
    'A key JWK that carries any member besides crv, kty and x is malformed. Here the machine_key JWK carries d, the private key.',
    await jws({ ...MC, machine_key: { ...jwk(K.machine), d: base64urlEncode(SEEDS.machine) } }, [
      SEEDS.person,
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-envelope-extra-member',
    'A statement object with a member besides payload and signatures (here a flattened-serialization header) is malformed.',
    { ...M, header: { kid: thumb(K.person) } },
    ['statement_malformed'],
  )
  statementCase(
    'statement-entry-unprotected-header',
    'A signature entry with an unprotected header member is malformed: every header parameter must be signed.',
    {
      payload: M['payload'],
      signatures: (M['signatures'] as Json[]).map((s, i) =>
        i === 0 ? { ...s, header: { kid: thumb(K.person) } } : s,
      ),
    },
    ['statement_malformed'],
  )
  statementCase(
    'statement-alg-eddsa',
    'alg MUST be the RFC 9864 identifier Ed25519; the polymorphic EdDSA is malformed.',
    await jws(MC, [
      {
        seed: SEEDS.person,
        header: { alg: 'EdDSA', kid: thumb(K.person), typ: 'atrib-machine-statement+json' },
      },
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-header-not-jcs',
    'A protected header whose members are in another order than JCS gives is malformed: the header must be the JCS form of alg, kid and typ.',
    await jws(MC, [
      {
        seed: SEEDS.person,
        rawHeader: `{"typ":"atrib-machine-statement+json","kid":"${thumb(K.person)}","alg":"Ed25519"}`,
      },
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-header-duplicate-member',
    'A protected header naming alg twice is malformed, whichever value a JSON parser keeps: it is not the JCS form of its members.',
    await jws(MC, [
      {
        seed: SEEDS.person,
        rawHeader: `{"alg":"EdDSA","alg":"Ed25519","kid":"${thumb(K.person)}","typ":"atrib-machine-statement+json"}`,
      },
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-header-extra-parameter',
    'A protected header with a parameter besides alg, kid and typ (here jku) is malformed.',
    await jws(MC, [
      {
        seed: SEEDS.person,
        header: {
          alg: 'Ed25519',
          jku: 'https://example.test/keys',
          kid: thumb(K.person),
          typ: 'atrib-machine-statement+json',
        },
      },
      SEEDS.machine,
    ]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-typ-mismatch',
    'Every protected header must carry the typ of the payload statement_type; a person-statement typ on a machine statement is malformed.',
    await jws(MC, [SEEDS.person, SEEDS.machine], { typ: 'atrib-person-statement+json' }),
    ['statement_malformed'],
  )
  statementCase(
    'statement-payload-not-jcs',
    'Payload bytes that are valid JSON but not the JCS form of the claims they decode to are malformed, so that one set of claims has one payload and one hash.',
    await jws(MC, [SEEDS.person, SEEDS.machine], { rawPayload: JSON.stringify(MC, null, 1) }),
    ['statement_malformed'],
  )
  statementCase(
    'statement-signature-count',
    'A machine statement with one signature entry instead of its two roles (person key, machine key) is malformed.',
    await jws(MC, [SEEDS.person]),
    ['statement_malformed'],
  )
  statementCase(
    'statement-hash-ignores-signatures',
    'The statement hash covers the payload bytes only. This copy of the scoped machine statement has an invalid machine entry; it has the same hash as statement-machine and is invalid on its own.',
    await jws(MC, [SEEDS.person, { seed: SEEDS.stranger, kid: thumb(K.machine) }]),
    ['machine_signature_invalid'],
  )

  // ══ Family B: person walk ══════════════════════════════════════════
  const ctx = 'd1'.repeat(16)
  const cert = await certificate(SEEDS.machine, K.machine, K.run, { event_types: [TOOL_CALL_URI] })
  const runRecord = await record(SEEDS.run, K.run, ctx)
  const machineRecord = await record(SEEDS.machine, K.machine, 'd2'.repeat(16))

  const happy = (
    statement: Json,
    chain: { anchor: Json; head: Json; recovery: string },
    overrides: Json = {},
  ): Json => ({
    machine_key: K.machine,
    machine_name: claimsOf(statement)['machine_name'],
    machine_statement_hash: hashOf(statement),
    in_window: true,
    time_basis: 'trusted_verifier_time',
    time_trusted: true,
    scope_attenuation_ok: null,
    machine_revoked: false,
    revocation_ordered: null,
    revocation_reason: null,
    person_key: (claimsOf(statement)['person_key'] as Json)['x'],
    person_anchor: hashOf(chain.anchor),
    person_anchored: true,
    person_head_hash: hashOf(chain.head),
    recovery_key: chain.recovery,
    person_rotated: false,
    successor_key: null,
    person_ambiguous: false,
    errors: [],
    ...overrides,
  })
  const empty = (overrides: Json = {}): Json => ({
    machine_key: K.machine,
    machine_name: null,
    machine_statement_hash: null,
    in_window: null,
    time_basis: null,
    time_trusted: null,
    scope_attenuation_ok: null,
    machine_revoked: false,
    revocation_ordered: null,
    revocation_reason: null,
    person_key: null,
    person_anchor: null,
    person_anchored: false,
    person_head_hash: null,
    recovery_key: null,
    person_rotated: false,
    successor_key: null,
    person_ambiguous: false,
    errors: [],
    ...overrides,
  })
  const walkCase = (name: string, description: string, input: Json, person: Json | null) =>
    add(name, {
      spec_section: '1.13.7',
      family: 'walk',
      description,
      input: {
        genesis_record: null,
        certificates: [],
        anchors: null,
        revocations: [],
        record_log_index: null,
        trusted_time_ms: TRUSTED_TIME,
        ...input,
      },
      expected: { person },
    })
  const chainG = { anchor: G, head: G, recovery: K.recovery }

  walkCase(
    'walk-valid-depth1',
    'Record signed by a run key the machine key certified. The walk resolves P to the machine key, reports the anchored machine statement, in window at trusted time, and the certificate scope is within the machine statement scope.',
    { record: runRecord, certificates: [cert], statements: [G, M], anchors: [hashOf(G)] },
    happy(M, chainG, { scope_attenuation_ok: true }),
  )
  walkCase(
    'walk-valid-depth0',
    'Record signed directly by the machine key: P is creator_key and attenuation is null at depth 0.',
    { record: machineRecord, statements: [G, M], anchors: [hashOf(G)] },
    happy(M, chainG),
  )
  {
    const broad = await certificate(SEEDS.machine, K.machine, K.run, {
      event_types: [TOOL_CALL_URI, KEY_REVOCATION_URI],
    })
    walkCase(
      'walk-scope-not-within',
      'The certificate scope lists an event type the machine statement scope does not: scope_attenuation_ok is false. A signal, not invalidation.',
      { record: runRecord, certificates: [broad], statements: [G, M], anchors: [hashOf(G)] },
      happy(M, chainG, { scope_attenuation_ok: false }),
    )
  }
  walkCase(
    'walk-unanchored',
    'No anchors supplied: the only genesis in S starts the chain, but person_anchored is false.',
    { record: machineRecord, statements: [G, M] },
    happy(M, chainG, { person_anchored: false }),
  )
  walkCase(
    'walk-no-statement',
    'Nothing in S names the machine key: the person block is null.',
    { record: machineRecord, statements: [G] },
    null,
  )

  // Thief with a copy of the person key makes a rival genesis and rotates.
  const thiefGenesis = await genesis(SEEDS.person, K.person, SEEDS.thiefRecovery, K.thiefRecovery)
  const thiefRotation = await rotation(
    thiefGenesis,
    1,
    SEEDS.person,
    K.person,
    SEEDS.thiefRecovery,
    SEEDS.thief,
    K.thief,
    SEEDS.thiefRecovery,
    K.thiefRecovery,
  )
  walkCase(
    'walk-thief-genesis-anchored',
    'A thief holding only the person key signs a rival genesis with their own recovery key and rotates to their own key. With the real anchor pinned, the rival chain never starts and the walk resolves normally.',
    {
      record: machineRecord,
      statements: [G, M, thiefGenesis, thiefRotation],
      anchors: [hashOf(G)],
    },
    happy(M, chainG),
  )
  walkCase(
    'walk-thief-genesis-unanchored',
    'The same statements with no anchors: the person key is in two chains, so the walk is ambiguous and resolves to neither.',
    { record: machineRecord, statements: [G, M, thiefGenesis, thiefRotation] },
    empty({
      person_ambiguous: true,
      candidates: [
        { machine_statement_hash: hashOf(M), person_key: K.person, person_anchor: null },
      ],
    }),
  )

  // Rotation G -> R1 (person -> person2).
  const R1 = await rotation(
    G,
    5,
    SEEDS.person,
    K.person,
    SEEDS.recovery,
    SEEDS.person2,
    K.person2,
    SEEDS.recovery2,
    K.recovery2,
  )
  const M2 = await machineStatement(1, SEEDS.person2, K.person2)
  const chainR1 = { anchor: G, head: R1, recovery: K.recovery2 }
  walkCase(
    'walk-rotation-resigned',
    "After a rotation the successor re-signs the machine at counter 1. The old key's statement at counter 3 is retired by key, whatever its counter, so the successor's statement is reported.",
    { record: machineRecord, statements: [G, R1, M, M2], anchors: [hashOf(G)] },
    happy(M2, chainR1),
  )
  walkCase(
    'walk-rotation-not-resigned',
    'After a rotation with no re-signed statement, the old statement is reported with person_rotated true and the successor key.',
    { record: machineRecord, statements: [G, R1, M], anchors: [hashOf(G)] },
    happy(M, chainR1, { person_rotated: true, successor_key: K.person2 }),
  )
  {
    const thiefMachine = await machineStatement(99, SEEDS.person, K.person, { name: 'thief-box' })
    walkCase(
      'walk-rotation-high-counter-thief',
      "A thief with the retired key signs a statement at counter 99 for the same machine. Retiring by key means it cannot outrank the successor's counter 1.",
      { record: machineRecord, statements: [G, R1, M2, thiefMachine], anchors: [hashOf(G)] },
      happy(M2, chainR1),
    )
  }
  {
    const badLink = await personLink(
      G,
      1,
      SEEDS.person,
      K.person,
      K.thiefRecovery,
      SEEDS.thiefRecovery,
    )
    walkCase(
      'walk-recovery-replace-refused',
      'A person statement replacing the recovery key, co-signed by the new key instead of the recovery key in force, is not a next link. The head stays at the genesis.',
      { record: machineRecord, statements: [G, M, badLink], anchors: [hashOf(G)] },
      happy(M, chainG, { errors: ['recovery_signature_invalid'] }),
    )
  }
  {
    const back = await rotation(
      R1,
      6,
      SEEDS.person2,
      K.person2,
      SEEDS.recovery2,
      SEEDS.person,
      K.person,
      SEEDS.recovery2,
      K.recovery2,
    )
    walkCase(
      'walk-chain-key-reused',
      'A rotation back to the retired key would make that key current again, so it is not a next link.',
      { record: machineRecord, statements: [G, R1, M2, back], anchors: [hashOf(G)] },
      happy(M2, chainR1, { errors: ['chain_key_reused'] }),
    )
  }
  {
    const r1 = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
    const r2 = await personLink(G, 2, SEEDS.person, K.person, K.thiefRecovery, SEEDS.recovery)
    walkCase(
      'walk-chain-forked',
      'Two valid links on the same prev fork the chain for good; a statement by a key of a forked chain is ambiguous.',
      { record: machineRecord, statements: [G, M, r1, r2], anchors: [hashOf(G)] },
      empty({
        person_ambiguous: true,
        candidates: [
          { machine_statement_hash: hashOf(M), person_key: K.person, person_anchor: hashOf(G) },
        ],
        errors: ['chain_forked'],
      }),
    )
  }
  {
    const fa = await machineStatement(4, SEEDS.person, K.person, { name: 'studio' })
    const fb = await machineStatement(4, SEEDS.person, K.person, { name: 'laptop' })
    walkCase(
      'walk-machine-fork',
      'Two different machine statements at the chosen counter are a fork: ambiguous, both listed.',
      { record: machineRecord, statements: [G, fa, fb], anchors: [hashOf(G)] },
      empty({
        person_ambiguous: true,
        candidates: [
          { machine_statement_hash: hashOf(fa), person_key: K.person, person_anchor: hashOf(G) },
          { machine_statement_hash: hashOf(fb), person_key: K.person, person_anchor: hashOf(G) },
        ].sort((a, b) => (a.machine_statement_hash < b.machine_statement_hash ? -1 : 1)),
        errors: ['machine_statement_fork'],
      }),
    )
  }
  {
    const strangerFor = await machineStatement(7, SEEDS.stranger, K.stranger, { name: 'claimed' })
    walkCase(
      'walk-unchained-ignored-when-anchored',
      "A process holding the machine key co-signs a statement for a stranger's person key. With anchors pinned, that unchained group takes no part.",
      { record: machineRecord, statements: [G, M, strangerFor], anchors: [hashOf(G)] },
      happy(M, chainG),
    )
    walkCase(
      'walk-unchained-ambiguous-when-unanchored',
      'The same statements without anchors: two groups chose a statement, so the walk is ambiguous.',
      { record: machineRecord, statements: [G, M, strangerFor] },
      empty({
        person_ambiguous: true,
        candidates: [
          { machine_statement_hash: hashOf(M), person_key: K.person, person_anchor: hashOf(G) },
          {
            machine_statement_hash: hashOf(strangerFor),
            person_key: K.stranger,
            person_anchor: null,
          },
        ].sort((a, b) => (a.machine_statement_hash < b.machine_statement_hash ? -1 : 1)),
      }),
    )
  }
  walkCase(
    'walk-anchor-not-resolved',
    'Anchors are supplied but the genesis is not in S: the statement is unchained and ignored, and anchor_not_resolved fires.',
    { record: machineRecord, statements: [M], anchors: [hashOf(G)] },
    empty({ errors: ['anchor_not_resolved'] }),
  )

  // In-force rule.
  {
    const long = await machineStatement(3, SEEDS.person, K.person, {
      name: 'studio',
      notBefore: REF,
      notAfter: REF + 120 * DAY,
    })
    const short = await machineStatement(4, SEEDS.person, K.person, {
      name: 'studio',
      notBefore: REF,
      notAfter: REF + 30 * DAY,
    })
    const t = REF + 60 * DAY
    walkCase(
      'walk-in-force-shortening',
      "Counter 4 shortens the window to 30 days. At trusted time day 60, counter 3's window holds t but counter 4 has begun, so counter 3 is not in force; nothing is, so the highest counter is reported and in_window is false.",
      {
        record: machineRecord,
        statements: [G, long, short],
        anchors: [hashOf(G)],
        trusted_time_ms: t,
      },
      happy(short, chainG, { in_window: false }),
    )
    const renewal = await machineStatement(5, SEEDS.person, K.person, {
      name: 'studio',
      notBefore: REF + 100 * DAY,
      notAfter: REF + 190 * DAY,
    })
    walkCase(
      'walk-in-force-renewal',
      'A renewal at counter 5 starts on day 100. At trusted time day 10, counter 4 is in force (counter 5 has not begun), so counter 4 is reported.',
      {
        record: machineRecord,
        statements: [G, long, short, renewal],
        anchors: [hashOf(G)],
        trusted_time_ms: REF + 10 * DAY,
      },
      happy(short, chainG),
    )
    walkCase(
      'walk-untrusted-time-highest-counter',
      'With no trusted time, the walk picks the highest counter so the record timestamp cannot steer the choice; in_window is evaluated at the record timestamp and labeled untrusted.',
      {
        record: machineRecord,
        statements: [G, long, short, renewal],
        anchors: [hashOf(G)],
        trusted_time_ms: null,
      },
      happy(renewal, chainG, {
        in_window: false,
        time_basis: 'record_timestamp_claim',
        time_trusted: false,
      }),
    )
  }

  // Revocation rows.
  {
    const rev = await offLogRevocation(M, 4, SEEDS.person)
    walkCase(
      'walk-revoked-offlog',
      'An off-log revocation covering the reported statement: revoked now, with no order against the record.',
      { record: machineRecord, statements: [G, M, rev], anchors: [hashOf(G)] },
      happy(M, chainG, {
        machine_revoked: true,
        revocation_ordered: false,
        revocation_reason: 'retirement',
      }),
    )
    const stale = await offLogRevocation(M, 2, SEEDS.person)
    walkCase(
      'walk-offlog-revocation-invalid',
      'An off-log revocation whose counter is not above the statement it names is invalid and reported as revocation_invalid.',
      { record: machineRecord, statements: [G, M, stale], anchors: [hashOf(G)] },
      happy(M, chainG, { errors: ['revocation_invalid'] }),
    )
  }
  const logRev = (index: number, status: string, reason = 'compromise') => ({
    log_index: index,
    revoked_key: K.machine,
    revocation_reason: reason,
    status,
  })
  walkCase(
    'walk-revoked-log-before',
    'An accepted log revocation at an index before the record: revoked and ordered.',
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(10, 'accepted')],
      record_log_index: 20,
    },
    happy(M, chainG, {
      machine_revoked: true,
      revocation_ordered: true,
      revocation_reason: 'compromise',
    }),
  )
  walkCase(
    'walk-revoked-log-after',
    'An accepted log revocation only after the record: not revoked for this record, and ordered.',
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(30, 'accepted')],
      record_log_index: 20,
    },
    happy(M, chainG, { machine_revoked: false, revocation_ordered: true }),
  )
  walkCase(
    'walk-revoked-log-unordered',
    "An accepted log revocation with the record's log index not supplied: revoked, not ordered.",
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(30, 'accepted')],
    },
    happy(M, chainG, {
      machine_revoked: true,
      revocation_ordered: false,
      revocation_reason: 'compromise',
    }),
  )
  walkCase(
    'walk-revocation-unresolved',
    'An unresolved rule 4 revocation before the record and no accepted one: machine_revoked is null, revocation_ordered false.',
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(10, 'unresolved')],
      record_log_index: 20,
    },
    happy(M, chainG, { machine_revoked: null, revocation_ordered: false }),
  )

  // Review additions: duplicates, junk, link errors, contested, rotation
  // ambiguity, row order, time basis, delegation ambiguity, scope, retired
  // revocations, and error scope.
  const copy = (st: Json): Json => JSON.parse(JSON.stringify(st)) as Json
  walkCase(
    'walk-duplicate-statements',
    'Every statement appears twice, as when two sources are merged. Two objects with the same statement hash are one statement: no second chain, no fork.',
    {
      record: machineRecord,
      statements: [G, R1, M2, copy(G), copy(R1), copy(M2)],
      anchors: [hashOf(G)],
    },
    happy(M2, chainR1),
  )
  walkCase(
    'walk-junk-prototype-type',
    'An object naming the machine key with statement_type "constructor" is an unknown type. It is reported and takes no part; the walk does not fail.',
    {
      record: machineRecord,
      statements: [
        G,
        M,
        await jws({ machine_key: jwk(K.machine), statement_type: 'constructor' }, [SEEDS.person]),
      ],
      anchors: [hashOf(G)],
    },
    happy(M, chainG, { errors: ['statement_type_unknown'] }),
  )
  {
    const bad = await personLink(G, 0, SEEDS.person, K.person, K.recovery2, SEEDS.thiefRecovery)
    walkCase(
      'walk-invalid-copy-does-not-hide',
      'Two objects carry the scoped machine statement payload: the first has an invalid machine entry, the second is valid. They are one statement because they share a hash, and it is valid because one copy is, so the walk reports it with no error.',
      {
        record: machineRecord,
        statements: [
          G,
          await jws(MC, [SEEDS.person, { seed: SEEDS.stranger, kid: thumb(K.machine) }]),
          M,
        ],
        anchors: [hashOf(G)],
      },
      happy(M, chainG),
    )
    walkCase(
      'walk-link-multiple-errors',
      'A link on the genesis whose counter is not greater than its prev and whose second entry is not by the recovery key in force reports both codes.',
      { record: machineRecord, statements: [G, M, bad], anchors: [hashOf(G)] },
      happy(M, chainG, { errors: ['counter_invalid', 'recovery_signature_invalid'] }),
    )
  }
  {
    // A copy of a statement whose recovery entry (role 1) is replaced by
    // its person entry: anyone can make it, it is valid on its own, and it
    // shares the statement's hash. The walk checks role 1 against every
    // valid copy, so listing it first does not hide the real one.
    const brokenRecovery = (statement: Json): Json => {
      const signatures = statement['signatures'] as Json[]
      return {
        payload: statement['payload'],
        signatures: signatures.map((entry, i) =>
          i === 1 ? { ...entry, signature: signatures[0]!['signature'] } : entry,
        ),
      }
    }
    const thiefMachine = await machineStatement(99, SEEDS.person, K.person, { name: 'thief-box' })
    walkCase(
      'walk-rotation-broken-copy-does-not-hide',
      "A copy of the rotation whose recovery entry is the old person key's signature comes before the real rotation. Both copies are valid on their own and share a hash. The real copy's recovery entry is by the recovery key in force, so the rotation is a next link and the successor's statement is reported.",
      {
        record: machineRecord,
        statements: [G, brokenRecovery(R1), R1, M, M2],
        anchors: [hashOf(G)],
      },
      happy(M2, chainR1),
    )
    walkCase(
      'walk-rotation-broken-copy-thief',
      "The high-counter thief case with a broken copy of the rotation listed first. The rotation still links, so the thief's counter-99 statement under the retired key cannot be reported.",
      {
        record: machineRecord,
        statements: [G, brokenRecovery(R1), R1, M2, thiefMachine],
        anchors: [hashOf(G)],
      },
      happy(M2, chainR1),
    )
    const link = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
    walkCase(
      'walk-person-link-broken-copy-does-not-hide',
      'A copy of a later person statement with a broken recovery entry comes before the real one. The real copy links, so the head is the later statement and its recovery key is in force.',
      {
        record: machineRecord,
        statements: [G, brokenRecovery(link), link, M],
        anchors: [hashOf(G)],
      },
      happy(M, { anchor: G, head: link, recovery: K.recovery2 }),
    )
    walkCase(
      'walk-jwk-extra-member-names-nothing',
      'The only object with the machine key as machine_key carries it as a JWK with a private d member. That is not a key of §1.13.1 form, so it names nothing and the person block is null.',
      {
        record: machineRecord,
        statements: [
          G,
          await jws({ ...claimsOf(M), machine_key: { ...jwk(K.machine), d: 'AAAA' } }, [
            SEEDS.person,
            SEEDS.machine,
          ]),
        ],
      },
      null,
    )
    walkCase(
      'walk-bare-key-not-statement',
      'An object whose machine_key claim is the machine key as a bare string, not a JWK, does not name the machine key: the person block is null.',
      {
        record: machineRecord,
        statements: [
          G,
          await jws({ ...claimsOf(M), machine_key: K.machine }, [SEEDS.person, SEEDS.machine]),
        ],
      },
      null,
    )
  }
  {
    const ending = await machineStatement(4, SEEDS.person, K.person, {
      name: 'studio',
      notBefore: REF,
      notAfter: TRUSTED_TIME,
    })
    walkCase(
      'walk-window-ends-at-exp',
      'Trusted time equals exp × 1000. exp is exclusive, as in RFC 7519, so the statement is not in window.',
      { record: machineRecord, statements: [G, ending], anchors: [hashOf(G)] },
      happy(ending, chainG, { in_window: false }),
    )
    walkCase(
      'walk-all-copies-invalid',
      'Two copies of the machine statement, one with a broken machine entry and one with a broken person entry, and no valid copy. The statement is not valid and reports the codes of both copies, whatever their order.',
      {
        record: machineRecord,
        statements: [
          G,
          await jws(MC, [SEEDS.person, { seed: SEEDS.stranger, kid: thumb(K.machine) }]),
          await jws(MC, [{ seed: SEEDS.stranger, kid: thumb(K.person) }, SEEDS.machine]),
        ],
        anchors: [hashOf(G)],
      },
      empty({ errors: ['machine_signature_invalid', 'signature_invalid'] }),
    )
  }
  {
    const wrongKey = await personLink(G, 1, SEEDS.person2, K.person2, K.recovery2, SEEDS.recovery)
    walkCase(
      'walk-chain-link-invalid',
      "A link on the genesis signed by a key that is not the chain's current key, with a correct recovery co-signature and counter, is not a next link for a reason no other code names.",
      { record: machineRecord, statements: [G, M, wrongKey], anchors: [hashOf(G)] },
      happy(M, chainG, { errors: ['chain_link_invalid'] }),
    )
  }
  walkCase(
    'walk-contested-anchored',
    "Both the real genesis and a thief's rival genesis for the same person key are pinned. The person key is in two chains, so its machine statement is contested and the walk is ambiguous.",
    {
      record: machineRecord,
      statements: [G, M, thiefGenesis],
      anchors: [hashOf(G), hashOf(thiefGenesis)],
    },
    empty({
      person_ambiguous: true,
      candidates: [
        { machine_statement_hash: hashOf(M), person_key: K.person, person_anchor: null },
      ],
    }),
  )
  {
    const strangerGenesis = await genesis(
      SEEDS.stranger,
      K.stranger,
      SEEDS.thiefRecovery,
      K.thiefRecovery,
    )
    const strangerRotation = await rotation(
      strangerGenesis,
      1,
      SEEDS.stranger,
      K.stranger,
      SEEDS.thiefRecovery,
      SEEDS.thief,
      K.thief,
      SEEDS.thiefRecovery,
      K.thiefRecovery,
    )
    const strangerMachine = await machineStatement(2, SEEDS.stranger, K.stranger, {
      name: 'other',
    })
    walkCase(
      'walk-rotated-multigroup-ambiguous',
      "Two chains, each rotated, each holding only a superseded statement for the machine. Neither group chose a statement and both have a superseded one, so the walk is ambiguous and lists each group's pick.",
      {
        record: machineRecord,
        statements: [G, R1, M, strangerGenesis, strangerRotation, strangerMachine],
      },
      empty({
        person_ambiguous: true,
        candidates: [
          { machine_statement_hash: hashOf(M), person_key: K.person, person_anchor: hashOf(G) },
          {
            machine_statement_hash: hashOf(strangerMachine),
            person_key: K.stranger,
            person_anchor: hashOf(strangerGenesis),
          },
        ].sort((a, b) => (a.machine_statement_hash < b.machine_statement_hash ? -1 : 1)),
      }),
    )
    const f1 = await personLink(
      strangerGenesis,
      1,
      SEEDS.stranger,
      K.stranger,
      K.recovery2,
      SEEDS.thiefRecovery,
    )
    const f2 = await personLink(
      strangerGenesis,
      2,
      SEEDS.stranger,
      K.stranger,
      K.recovery,
      SEEDS.thiefRecovery,
    )
    walkCase(
      'walk-unrelated-fork-out-of-scope',
      "Without anchors, another person's chain in S is forked. No object naming the machine uses that chain's keys, so its chain_forked is not this machine's error.",
      { record: machineRecord, statements: [G, M, strangerGenesis, f1, f2] },
      happy(M, chainG, { person_anchored: false }),
    )
  }
  {
    const rev = await offLogRevocation(M, 4, SEEDS.person)
    walkCase(
      'walk-offlog-beats-log-after',
      'An off-log revocation and an accepted log revocation only after the record: the off-log row comes first, so the machine is revoked, unordered, with the off-log reason.',
      {
        record: machineRecord,
        statements: [G, M, rev],
        anchors: [hashOf(G)],
        revocations: [logRev(30, 'accepted')],
        record_log_index: 20,
      },
      happy(M, chainG, {
        machine_revoked: true,
        revocation_ordered: false,
        revocation_reason: 'retirement',
      }),
    )
    walkCase(
      'walk-offlog-revocation-retired-key',
      'After a rotation with no re-signed statement, an off-log revocation the retired key signed is retired with it and takes no part.',
      { record: machineRecord, statements: [G, R1, M, rev], anchors: [hashOf(G)] },
      happy(M, chainR1, { person_rotated: true, successor_key: K.person2 }),
    )
  }
  walkCase(
    'walk-record-index-invalid',
    'A record log index that is not a non-negative safe integer counts as not supplied, so an accepted revocation is revoked and unordered rather than read as after the record.',
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(10, 'accepted')],
      record_log_index: -1,
    },
    happy(M, chainG, {
      machine_revoked: true,
      revocation_ordered: false,
      revocation_reason: 'compromise',
    }),
  )
  walkCase(
    'walk-revocation-unresolved-no-index',
    "An unresolved rule 4 revocation with the record's log index not supplied: machine_revoked is null.",
    {
      record: machineRecord,
      statements: [G, M],
      anchors: [hashOf(G)],
      revocations: [logRev(10, 'unresolved')],
    },
    happy(M, chainG, { machine_revoked: null, revocation_ordered: false }),
  )
  walkCase(
    'walk-invalid-trusted-time',
    'A trusted time that is not a valid time is ignored: t is the record timestamp, labeled invalid_trusted_time and untrusted.',
    { record: machineRecord, statements: [G, M], anchors: [hashOf(G)], trusted_time_ms: -5 },
    happy(M, chainG, { time_basis: 'invalid_trusted_time', time_trusted: false }),
  )
  {
    const rival = await certificate(SEEDS.stranger, K.stranger, K.run)
    walkCase(
      'walk-delegation-ambiguous',
      'Two valid certificates from different principals cover the run key: the delegation walk is ambiguous, so the person block is null.',
      { record: runRecord, certificates: [cert, rival], statements: [G, M], anchors: [hashOf(G)] },
      null,
    )
    const unscoped = await certificate(SEEDS.machine, K.machine, K.run)
    walkCase(
      'walk-scope-certificate-unscoped',
      'The machine statement has a scope and the certificate has none, so the certificate is not within it.',
      { record: runRecord, certificates: [unscoped], statements: [G, M], anchors: [hashOf(G)] },
      happy(M, chainG, { scope_attenuation_ok: false }),
    )
  }

  // ══ Family C: rule 4 revoker authorization ═════════════════════════
  async function revocationRecord(
    creatorSeed: Uint8Array,
    creatorKey: string,
    extra: Json,
  ): Promise<AtribRecord> {
    const unsigned = {
      spec_version: 'atrib/1.0',
      content_id: 'sha256:' + 'c2'.repeat(32),
      creator_key: creatorKey,
      chain_root: genesisChainRoot('e1'.repeat(16)),
      event_type: KEY_REVOCATION_URI,
      context_id: 'e1'.repeat(16),
      timestamp: RECORD_TIME,
      revoked_key: K.machine,
      revocation_reason: 'retirement',
      signature: '',
      ...extra,
    } as unknown as AtribRecord
    return signRecord(unsigned, creatorSeed)
  }
  const revokerCase = (name: string, description: string, input: Json, expected: Json) =>
    add(name, { spec_section: '1.9.2', family: 'revoker', description, input, expected })

  revokerCase(
    'rule4-authorized',
    'A key_revocation signed by the person key with machine_statement_hash naming a valid statement that covers revoked_key: authorized under rule 4.',
    {
      revocation_record: await revocationRecord(SEEDS.person, K.person, {
        machine_statement_hash: hashOf(M),
      }),
      statements: [M],
    },
    { authorized: true, rule: 'person_via_machine_statement' },
  )
  revokerCase(
    'rule4-stranger-unresolvable',
    'A stranger names a statement no one holds and has no statement for the machine: rejected, not unresolved.',
    {
      revocation_record: await revocationRecord(SEEDS.stranger, K.stranger, {
        machine_statement_hash: 'sha256:' + 'ab'.repeat(32),
      }),
      statements: [M],
    },
    { authorized: false, reason: 'machine_statement_not_resolved' },
  )
  revokerCase(
    'rule4-unresolved-with-standing',
    'The person names a statement the verifier does not hold, but the verifier holds another valid statement from the person for the machine: unresolved per §1.9.3.',
    {
      revocation_record: await revocationRecord(SEEDS.person, K.person, {
        machine_statement_hash: 'sha256:' + 'ab'.repeat(32),
      }),
      statements: [M],
    },
    { authorized: false, reason: 'machine_statement_not_resolved', unresolved: true },
  )
  revokerCase(
    'rule4-rotation-reason-refused',
    'Rule 4 is limited to retirement and compromise.',
    {
      revocation_record: await revocationRecord(SEEDS.person, K.person, {
        machine_statement_hash: hashOf(M),
        revocation_reason: 'rotation',
        successor_key: K.stranger,
      }),
      statements: [M],
    },
    { authorized: false, reason: 'reason_not_permitted' },
  )
  revokerCase(
    'rule4-both-fields-malformed',
    'A record carrying both delegation_cert_hash and machine_statement_hash is malformed.',
    {
      revocation_record: await revocationRecord(SEEDS.person, K.person, {
        machine_statement_hash: hashOf(M),
        delegation_cert_hash: 'sha256:' + 'cd'.repeat(32),
      }),
      statements: [M],
    },
    { authorized: false, reason: 'record_malformed' },
  )
  revokerCase(
    'rule4-both-fields-nonstring-malformed',
    'Presence decides, not type: a record with a string delegation_cert_hash and a numeric machine_statement_hash carries both and is malformed, so it cannot fall through to rule 3.',
    {
      revocation_record: await revocationRecord(SEEDS.person, K.person, {
        machine_statement_hash: 123,
        delegation_cert_hash: 'sha256:' + 'cd'.repeat(32),
      }),
      statements: [M],
    },
    { authorized: false, reason: 'record_malformed' },
  )
  revokerCase(
    'rule4-wrong-person',
    'A statement by another person key does not let this signer revoke.',
    {
      revocation_record: await revocationRecord(SEEDS.stranger, K.stranger, {
        machine_statement_hash: hashOf(M),
      }),
      statements: [M],
    },
    { authorized: false, reason: 'signer_is_not_machine_statement_person' },
  )

  // ══ Family D: join code ════════════════════════════════════════════
  {
    const request = {
      machine_key: jwk(K.machine),
      machine_name: 'studio',
      person_key: jwk(K.person),
    }
    const machineNonce = new Uint8Array(32).fill(0x21)
    const holderNonce = new Uint8Array(32).fill(0x22)
    const commitment =
      'sha256:' +
      hex(
        sha256(
          encoder.encode(
            jcs({
              join_request: request,
              machine_nonce: base64urlEncode(machineNonce),
              v: 'atrib/join-commit/v1',
            }),
          ),
        ),
      )
    const digest = sha256(
      encoder.encode(
        jcs({
          commitment,
          holder_nonce: base64urlEncode(holderNonce),
          join_request: request,
          machine_nonce: base64urlEncode(machineNonce),
          v: 'atrib/join-code/v1',
        }),
      ),
    )
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    const bits = Array.from(digest.slice(0, 5))
      .map((b) => b.toString(2).padStart(8, '0'))
      .join('')
    let code = ''
    for (let i = 0; i < 40; i += 5) code += alphabet[parseInt(bits.slice(i, i + 5), 2)]
    const typed = code.toLowerCase().replace(/1/g, 'l').replace(/0/g, 'o')
    const typedWithSeparator = typed.slice(0, 4) + '-' + typed.slice(4)
    add('join-code', {
      spec_section: '1.13.6',
      family: 'join',
      description:
        'Commitment and code for a fixed request and nonces. The code is the first 40 bits of the digest, most significant bit first, in the Crockford alphabet. The typed form uses lowercase, l for 1, o for 0 and a hyphen, and normalizes back to the code.',
      input: {
        join_request: request,
        machine_nonce_hex: hex(machineNonce),
        holder_nonce_hex: hex(holderNonce),
        typed_code: typedWithSeparator,
      },
      expected: { commitment, code, normalized_typed_code: code },
    })
  }

  const manifest = {
    spec_section: '1.13',
    spec_title: 'Person and machine statements',
    decision_link: 'D193, D194',
    generated_at: REF,
    generator: 'packages/log-dev/scripts/generate-conformance-person-machine.ts',
    cases: cases.map((name) => ({ file: `cases/${name}.json`, name })),
    keys: {
      person: K.person,
      recovery: K.recovery,
      machine: K.machine,
      run: K.run,
      person2: K.person2,
      recovery2: K.recovery2,
      thief: K.thief,
      thief_recovery: K.thiefRecovery,
      stranger: K.stranger,
    },
    note: 'Four families: statement payload, hash and validity, with each statement a General JWS JSON Serialization object (family "statement"); the §1.13.7 person walk (family "walk"); §1.9.2 rule 4 revoker authorization (family "revoker"); the §1.13.6 join code (family "join"). Walk inputs map to evaluatePerson(record, genesis_record, certificates, statements, { anchors, revocations, recordLogIndex, trustedTimeMs }); a null anchors, record_log_index or trusted_time_ms means the input is absent.',
  }
  writeFileSync(join(CORPUS_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  process.stdout.write(`generated ${cases.length} cases at ${CORPUS_ROOT}\n`)
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
  process.exit(1)
})
