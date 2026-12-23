/**
 * Generate the person-machine conformance corpus (spec §1.13, D193, D194,
 * D195).
 *
 * Run with:
 *   pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-person-machine.ts
 *
 * Output: spec/conformance/person-machine/cases/*.json + manifest.json
 *
 * Six case families:
 *
 *   A. Statements. Each statement is a JWS (RFC 7515) in the General JWS
 *      JSON Serialization over the JCS form of its claims, with Ed25519
 *      JWK keys (RFC 8037) and one signature entry per signer role, named
 *      by RFC 7638 thumbprint. The cases pin the payload, the statement
 *      hash over the payload bytes, and the standalone validity error
 *      codes (§1.13.1-§1.13.5, §1.13.8, §1.13.9), including P-256
 *      approval keys with ES256 entries and WebAuthn assertions.
 *   B. Person walk (§1.13.7): chain building from a trusted anchor,
 *      rotations retiring the old key, a thief's rival genesis, machine
 *      co-signatures, forks, the in-force rule, revocation rows, scope
 *      attenuation, and the error codes.
 *   C. §1.9.2 rule 4 revoker authorization, including the unresolved
 *      state of §1.9.3.
 *   D. Join code (§1.13.6): commitment, code, typed-code normalization.
 *   E. Approval walk (§1.13.10): certified approval keys, the current
 *      recovery key, one-way revocations, signer authorization, freeze and
 *      unfreeze, and contested chains.
 *   F. Device bindings (§1.13.13): the bytes of a valid one, and copies
 *      that differ in one rule each.
 *
 * Expected walk outputs are written by hand from the spec text; only
 * byte-level values (payloads, hashes, the join code) are computed here,
 * with primitives independent of the reference implementation. All keys
 * derive from fixed seeds and every time is hardcoded, so regeneration is
 * byte-identical (Ed25519 signatures are deterministic, and P-256
 * signatures use RFC 6979 deterministic nonces).
 */

import { writeFileSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import * as ed from '@noble/ed25519'
import { sha256, sha512 } from '@noble/hashes/sha2.js'
import { p256 } from '@noble/curves/nist'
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

/** P-256 approval keys: private scalars (each less than the curve order). */
const P256 = {
  enclave: seed(0x21),
  passkey: seed(0x22),
  thief: seed(0x23),
  laptop: seed(0x24),
}
const RP_ID = 'approve.example'
const ORIGIN = 'https://approve.example'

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
  'atrib/approval-key-statement/v1': 'atrib-approval-key-statement+json',
  'atrib/approval-key-revocation/v1': 'atrib-approval-key-revocation+json',
  'atrib/person-freeze/v1': 'atrib-person-freeze+json',
  'atrib/person-unfreeze/v1': 'atrib-person-unfreeze+json',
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

/** A P-256 approval key signing an ES256 entry: its private scalar, and overrides. */
interface P256Signer {
  p256: Uint8Array
  kid?: string
  header?: Json
  /** Replace S with n - S, the high-S twin of the same signature. */
  highS?: boolean
}

/** The high-S twin of a P-256 signature: (R, n - S), which verifies just the same. */
function highS(sig: InstanceType<typeof p256.Signature>): InstanceType<typeof p256.Signature> {
  return new p256.Signature(sig.r, p256.CURVE.n - sig.s)
}

/** A P-256 public key as a JWK, from its private scalar. */
function p256Jwk(priv: Uint8Array): Json {
  const pub = p256.getPublicKey(priv, false) // 0x04 || x || y
  return {
    crv: 'P-256',
    kty: 'EC',
    x: base64urlEncode(pub.subarray(1, 33)),
    y: base64urlEncode(pub.subarray(33, 65)),
  }
}

/** RFC 7638 thumbprint of a P-256 JWK. */
const p256Thumb = (key: Json): string =>
  base64urlEncode(
    sha256(encoder.encode(`{"crv":"P-256","kty":"EC","x":"${key['x']}","y":"${key['y']}"}`)),
  )

/** ECDSA P-256 over SHA-256(message), RFC 6979 nonce, as 64-byte R || S. */
const es256 = (message: Uint8Array, priv: Uint8Array, high = false): Uint8Array => {
  const sig = p256.sign(sha256(message), priv)
  return (high ? highS(sig) : sig).toCompactRawBytes()
}

/** A WebAuthn assertion by a passkey, with overrides for adversarial cases. */
interface AssertionSpec {
  priv: Uint8Array
  rpId: string
  origin: string
  /** authenticatorData flags; default UP | UV (0x05). */
  flags?: number
  type?: string
  /** Challenge override; default the tagged statement challenge (challengeFor). */
  challenge?: string
  crossOrigin?: boolean
  topOrigin?: string
  kid?: string
  /** Rewrites the DER signature, for encoding cases. */
  der?: (der: Uint8Array) => Uint8Array
  /** Exact client data JSON text, for encoding cases; challenge and the rest are ignored. */
  rawClientData?: (challenge: string) => string
  /** Appends '=' padding to authenticator_data, for encoding cases. */
  padAuthenticatorData?: boolean
  /** Sign with the high-S twin of the signature. */
  highS?: boolean
  extra?: Json
}

/** The §1.13.1 challenge: b64u(SHA-256(UTF-8(tag) || 0x00 || payload bytes)). */
function challengeFor(payload: string): string {
  const tag = encoder.encode('atrib-statement-assertion/v1')
  const bytes = base64urlDecode(payload)
  const input = new Uint8Array(tag.length + 1 + bytes.length)
  input.set(tag)
  input.set(bytes, tag.length + 1)
  return base64urlEncode(sha256(input))
}

function assertion(payload: string, spec: AssertionSpec): Json {
  const authData = new Uint8Array(37)
  authData.set(sha256(encoder.encode(spec.rpId)))
  authData[32] = spec.flags ?? 0x05
  const client: Json = {
    type: spec.type ?? 'webauthn.get',
    challenge: spec.challenge ?? challengeFor(payload),
    origin: spec.origin,
    crossOrigin: spec.crossOrigin ?? false,
    ...(spec.topOrigin !== undefined ? { topOrigin: spec.topOrigin } : {}),
  }
  const clientData = encoder.encode(
    spec.rawClientData ? spec.rawClientData(client['challenge'] as string) : JSON.stringify(client),
  )
  const signed = new Uint8Array(authData.length + 32)
  signed.set(authData)
  signed.set(sha256(clientData), authData.length)
  const sig = p256.sign(sha256(signed), spec.priv)
  let der = (spec.highS === true ? highS(sig) : sig).toDERRawBytes()
  if (spec.der) der = spec.der(der)
  return {
    authenticator_data: base64urlEncode(authData) + (spec.padAuthenticatorData ? '=' : ''),
    client_data_json: base64urlEncode(clientData),
    kid: spec.kid ?? p256Thumb(p256Jwk(spec.priv)),
    signature: base64urlEncode(der),
    ...(spec.extra ?? {}),
  }
}

/**
 * A statement as a General JWS JSON Serialization object. `payload` is
 * the base64url of the JCS claims unless `rawPayload` gives other bytes.
 */
async function jws(
  claims: Json,
  signers: Array<Uint8Array | Signer | P256Signer>,
  opts: { typ?: string; rawPayload?: string; assertions?: AssertionSpec[] } = {},
): Promise<Json> {
  const type = claims['statement_type'] as string
  const typ = opts.typ ?? (Object.hasOwn(TYP, type) ? TYP[type]! : 'atrib-unknown-statement+json')
  const payload = base64urlEncode(encoder.encode(opts.rawPayload ?? jcs(claims)))
  const signatures: Json[] = []
  for (const s of signers) {
    if (!(s instanceof Uint8Array) && 'p256' in s) {
      const header = s.header ?? { alg: 'ES256', kid: s.kid ?? p256Thumb(p256Jwk(s.p256)), typ }
      const prot = base64urlEncode(encoder.encode(jcs(header)))
      const signature = base64urlEncode(
        es256(encoder.encode(`${prot}.${payload}`), s.p256, s.highS === true),
      )
      signatures.push({ protected: prot, signature })
      continue
    }
    const signer: Signer = s instanceof Uint8Array ? { seed: s } : s
    const x = base64urlEncode(await getPublicKey(signer.seed))
    const header = signer.header ?? { alg: 'Ed25519', kid: signer.kid ?? thumb(x), typ }
    const prot = base64urlEncode(encoder.encode(signer.rawHeader ?? jcs(header)))
    const signature = base64urlEncode(
      await ed.signAsync(encoder.encode(`${prot}.${payload}`), signer.seed),
    )
    signatures.push({ protected: prot, signature })
  }
  if (opts.assertions !== undefined) {
    return { assertions: opts.assertions.map((a) => assertion(payload, a)), payload, signatures }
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

  const statementCase = (
    name: string,
    description: string,
    statement: Json,
    errors: string[],
    section = '1.13.1',
  ) => {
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
      spec_section: section,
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

  // ── Approval keys, revocation, freeze and unfreeze (§1.13.8-§1.13.9) ──
  const J = {
    enclave: p256Jwk(P256.enclave),
    passkey: p256Jwk(P256.passkey),
    thief: p256Jwk(P256.thief),
    laptop: p256Jwk(P256.laptop),
  }
  const enclaveClaims = (counter: number, extra: Json = {}): Json => ({
    approval_key: J.enclave,
    approval_kind: 'secure-enclave',
    approval_name: 'mac',
    counter,
    person_key: jwk(K.person),
    statement_type: 'atrib/approval-key-statement/v1',
    ...extra,
  })
  const passkeyClaims = (counter: number, extra: Json = {}): Json => ({
    approval_key: J.passkey,
    approval_kind: 'passkey',
    approval_name: 'phone',
    counter,
    may_approve: ['answer', 'verdict'],
    origins: [ORIGIN],
    person_key: jwk(K.person),
    rp_id: RP_ID,
    statement_type: 'atrib/approval-key-statement/v1',
    ...extra,
  })
  const passkeyAssertion = (extra: Partial<AssertionSpec> = {}): AssertionSpec => ({
    priv: P256.passkey,
    rpId: RP_ID,
    origin: ORIGIN,
    ...extra,
  })
  /** Claims with `recovery_key` set to the co-signing seed's key, unless they name one. */
  const withRecovery = async (claims: Json, recSeed: Uint8Array): Promise<Json> =>
    claims['recovery_key'] !== undefined
      ? claims
      : { ...claims, recovery_key: jwk(await key(recSeed)) }
  /** An approval-key statement by a secure-enclave key: person, recovery, ES256. */
  const enclaveStatement = (
    claims: Json,
    recSeed: Uint8Array = SEEDS.recovery,
    personSeed: Uint8Array = SEEDS.person,
    approval: P256Signer = { p256: P256.enclave },
  ) => withRecovery(claims, recSeed).then((c) => jws(c, [personSeed, recSeed, approval]))
  /** An approval-key statement by a passkey: person, recovery, then an assertion. */
  const passkeyStatement = (
    claims: Json,
    spec: AssertionSpec = passkeyAssertion(),
    recSeed: Uint8Array = SEEDS.recovery,
    personSeed: Uint8Array = SEEDS.person,
  ) =>
    withRecovery(claims, recSeed).then((c) => jws(c, [personSeed, recSeed], { assertions: [spec] }))

  const AE = await enclaveStatement(enclaveClaims(1))
  const AP = await passkeyStatement(passkeyClaims(2))
  statementCase(
    'statement-approval-key-enclave',
    'An approval-key statement for a Secure Enclave key: entries by the person key, a recovery key, and the approval key as an ES256 entry (64-byte R || S, RFC 7518 §3.4). Standalone validity checks the first and third entries; the approval walk checks the recovery entry.',
    AE,
    [],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-passkey',
    'An approval-key statement for a passkey: two JWS entries and one WebAuthn assertion whose challenge is the tagged statement challenge, for the rp_id and an origin the statement lists, with UP and UV set.',
    AP,
    [],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-es256-wrong-key',
    'The ES256 entry names the approval key but is signed by another P-256 key: the device did not prove it holds approval_key.',
    await enclaveStatement(enclaveClaims(1), SEEDS.recovery, SEEDS.person, {
      p256: P256.thief,
      kid: p256Thumb(J.enclave),
    }),
    ['approval_signature_invalid'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-alg-mismatch',
    'An approval key entry whose protected header says alg Ed25519 is malformed: an approval key signs ES256.',
    await enclaveStatement(enclaveClaims(1), SEEDS.recovery, SEEDS.person, {
      p256: P256.enclave,
      header: {
        alg: 'Ed25519',
        kid: p256Thumb(J.enclave),
        typ: 'atrib-approval-key-statement+json',
      },
    }),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-not-on-curve',
    'An approval_key whose x and y name no point on P-256 is malformed.',
    await enclaveStatement(enclaveClaims(1, { approval_key: { ...J.enclave, y: J.passkey['y'] } })),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-private-member',
    'An approval_key JWK with a private d member is malformed.',
    await enclaveStatement(
      enclaveClaims(1, {
        approval_key: { ...J.enclave, d: base64urlEncode(P256.enclave) },
      }),
    ),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-enclave-with-rp-id',
    'rp_id and origins are for a passkey only; a secure-enclave statement carrying them is malformed.',
    await enclaveStatement(enclaveClaims(1, { origins: [ORIGIN], rp_id: RP_ID })),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-passkey-no-origins',
    'A passkey statement without origins is malformed.',
    await passkeyStatement(passkeyClaims(2, { origins: undefined })),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-origin-path',
    'An origin is an https scheme, host and optional port: one with a path is malformed.',
    await passkeyStatement(
      passkeyClaims(2, { origins: [`${ORIGIN}/approve`] }),
      passkeyAssertion({ origin: `${ORIGIN}/approve` }),
    ),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-may-approve-duplicate',
    'may_approve lists distinct non-empty strings; a duplicate is malformed.',
    await passkeyStatement(passkeyClaims(2, { may_approve: ['verdict', 'verdict'] })),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-name-invalid',
    'An approval_name follows the machine_name rule.',
    await enclaveStatement(enclaveClaims(1, { approval_name: 'My Mac' })),
    ['machine_name_invalid'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-passkey-as-jws',
    'A passkey signs an assertion, not a JWS entry: a passkey statement whose third role is an ES256 entry has entries that do not fit its roles, so it is malformed.',
    await jws(passkeyClaims(2), [SEEDS.person, SEEDS.recovery, { p256: P256.passkey }]),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-assertion-wrong-rp',
    'The assertion was made for another relying party: its authenticator data starts with the hash of a different RP ID.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ rpId: 'evil.example' })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-origin-not-listed',
    'The client data origin is not one of the statement origins.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ origin: 'https://evil.example' })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-no-user-verification',
    'The authenticator data flags have user presence but not user verification (0x01 without 0x04).',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ flags: 0x01 })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-wrong-challenge',
    'The assertion signs the challenge of another statement, so it is not bound to this payload.',
    await passkeyStatement(
      passkeyClaims(2),
      passkeyAssertion({ challenge: base64urlEncode(sha256(encoder.encode('other'))) }),
    ),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-create-type',
    'Client data of type webauthn.create is a registration, not an assertion.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ type: 'webauthn.create' })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-cross-origin',
    'An assertion made in a cross-origin frame (crossOrigin true) does not count.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ crossOrigin: true })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-top-origin',
    'Client data with a topOrigin member was made in a frame and does not count.',
    await passkeyStatement(
      passkeyClaims(2),
      passkeyAssertion({ topOrigin: 'https://evil.example' }),
    ),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-der-not-minimal',
    'The assertion signature is DER with an extra leading zero in R: not a strict DER ECDSA signature.',
    await passkeyStatement(
      passkeyClaims(2),
      passkeyAssertion({
        der: (der) => {
          const rLen = der[3]!
          const r = der.subarray(4, 4 + rLen)
          const rest = der.subarray(4 + rLen)
          const out = new Uint8Array(der.length + 1)
          out.set([0x30, der[1]! + 1, 0x02, rLen + 1, 0x00])
          out.set(r, 5)
          out.set(rest, 5 + rLen)
          return out
        },
      }),
    ),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-approval-key-es256-high-s',
    'The ES256 entry carries the high-S twin (R, n - S) of a valid signature. RFC 7518 does not require a low S, so the entry is by the approval key.',
    await enclaveStatement(enclaveClaims(1), SEEDS.recovery, SEEDS.person, {
      p256: P256.enclave,
      highS: true,
    }),
    [],
    '1.13.8',
  )
  statementCase(
    'statement-assertion-high-s',
    'The assertion signature is the high-S twin of a valid one. WebAuthn does not require a low S, so the assertion is by the passkey.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ highS: true })),
    [],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-name-not-string',
    'An optional claim of the wrong type is malformed: approval_name is a number.',
    await enclaveStatement(enclaveClaims(1, { approval_name: 5 })),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-assertion-extra-member',
    'An assertion entry with a member besides authenticator_data, client_data_json, kid and signature is malformed.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ extra: { user_handle: 'x' } })),
    ['statement_malformed'],
    '1.13.1',
  )
  statementCase(
    'statement-payload-bom',
    'Payload bytes that start with a UTF-8 byte order mark are not the JCS form of the claims, so the statement is malformed: one set of claims has one payload and one hash.',
    await jws(MC, [SEEDS.person, SEEDS.machine], { rawPayload: '\uFEFF' + jcs(MC) }),
    ['statement_malformed'],
  )
  statementCase(
    'statement-type-unknown-mixed-typ',
    'An undefined statement_type reports statement_type_unknown alone, even when its entries carry different typ values, since the typ rules exist only for a defined type.',
    await jws({ counter: 1, statement_type: 'atrib/unknown-statement/v1' }, [
      SEEDS.person,
      {
        seed: SEEDS.machine,
        header: { alg: 'Ed25519', kid: thumb(K.machine), typ: 'atrib-other+json' },
      },
    ]),
    ['statement_type_unknown'],
  )
  statementCase(
    'statement-malformed-with-unknown-field',
    'A statement with the wrong entry count and a claim its type does not define reports statement_malformed with unknown_field.',
    await jws({ ...MC, nickname: 'x' }, [SEEDS.person]),
    ['statement_malformed', 'unknown_field'],
  )
  statementCase(
    'statement-approval-key-origin-default-port',
    'An origin never carries the default port 443, which browsers leave out; one that does is malformed.',
    await passkeyStatement(
      passkeyClaims(2, { origins: [`${ORIGIN}:443`] }),
      passkeyAssertion({ origin: `${ORIGIN}:443` }),
    ),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-origin-trailing-slash',
    'An origin has no path, not even a trailing slash.',
    await passkeyStatement(
      passkeyClaims(2, { origins: [`${ORIGIN}/`] }),
      passkeyAssertion({ origin: `${ORIGIN}/` }),
    ),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-approval-key-rp-id-ip',
    'An rp_id is a host name whose last label is not all digits, so an IPv4 address is malformed.',
    await passkeyStatement(
      passkeyClaims(2, { origins: ['https://192.0.2.1'], rp_id: '192.0.2.1' }),
      passkeyAssertion({ rpId: '192.0.2.1', origin: 'https://192.0.2.1' }),
    ),
    ['statement_malformed'],
    '1.13.8',
  )
  statementCase(
    'statement-assertion-duplicate-member',
    'Client data JSON that names a member twice (here challenge, the second one valid) is not by the approval key.',
    await passkeyStatement(
      passkeyClaims(2),
      passkeyAssertion({
        rawClientData: (challenge) =>
          `{"type":"webauthn.get","challenge":"AAAA","challenge":"${challenge}","origin":"${ORIGIN}","crossOrigin":false}`,
      }),
    ),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertion-padded',
    'Assertion fields are canonical base64url like every other value; a padded authenticator_data is not by the approval key.',
    await passkeyStatement(passkeyClaims(2), passkeyAssertion({ padAuthenticatorData: true })),
    ['approval_signature_invalid'],
    '1.13.1',
  )
  statementCase(
    'statement-assertions-empty',
    'An assertions member, when present, is a non-empty array.',
    { ...AE, assertions: [] },
    ['statement_malformed'],
    '1.13.1',
  )

  const freezeClaims = (counter: number, extra: Json = {}): Json => ({
    counter,
    person_key: jwk(K.person),
    statement_type: 'atrib/person-freeze/v1',
    ...extra,
  })
  statementCase(
    'statement-freeze-person',
    'A freeze signed by the person key.',
    await jws(freezeClaims(5), [SEEDS.person]),
    [],
    '1.13.9',
  )
  statementCase(
    'statement-freeze-enclave',
    'A freeze signed by a Secure Enclave approval key through signer_key, as one ES256 entry.',
    await jws(freezeClaims(5, { signer_key: J.enclave, signer_statement_hash: hashOf(AE) }), [
      { p256: P256.enclave },
    ]),
    [],
    '1.13.9',
  )
  statementCase(
    'statement-freeze-passkey',
    "A freeze signed by a passkey through signer_key: signatures is empty and the one role is an assertion. Standalone validity cannot know the relying party, so it checks the rest of the assertion; the approval walk checks rp_id and origin against the signer key's statement.",
    await jws(freezeClaims(5, { signer_key: J.passkey, signer_statement_hash: hashOf(AP) }), [], {
      assertions: [passkeyAssertion({ rpId: 'other.example', origin: 'https://other.example' })],
    }),
    [],
    '1.13.9',
  )
  statementCase(
    'statement-freeze-signer-wrong-key',
    'A freeze whose signer_key entry is signed by another P-256 key.',
    await jws(freezeClaims(5, { signer_key: J.enclave, signer_statement_hash: hashOf(AE) }), [
      { p256: P256.thief, kid: p256Thumb(J.enclave) },
    ]),
    ['signature_invalid'],
    '1.13.9',
  )
  statementCase(
    'statement-freeze-signer-ed25519-entry',
    'With signer_key present the one entry must be by that P-256 key; an Ed25519 entry by the person key is malformed (alg mismatch).',
    await jws(freezeClaims(5, { signer_key: J.enclave, signer_statement_hash: hashOf(AE) }), [
      SEEDS.person,
    ]),
    ['statement_malformed'],
    '1.13.9',
  )
  statementCase(
    'statement-unfreeze',
    'An unfreeze signed by the person key and the recovery key it names; the walk checks that this is the current recovery key.',
    await jws(
      {
        counter: 6,
        freeze_hash: 'sha256:' + 'f0'.repeat(32),
        person_key: jwk(K.person),
        recovery_key: jwk(K.recovery),
        statement_type: 'atrib/person-unfreeze/v1',
      },
      [SEEDS.person, SEEDS.recovery],
    ),
    [],
    '1.13.9',
  )
  statementCase(
    'statement-unfreeze-recovery-entry-wrong-key',
    'An unfreeze whose second entry is by a key other than the recovery_key it names (recovery_signature_invalid).',
    await jws(
      {
        counter: 6,
        freeze_hash: 'sha256:' + 'f0'.repeat(32),
        person_key: jwk(K.person),
        recovery_key: jwk(K.recovery),
        statement_type: 'atrib/person-unfreeze/v1',
      },
      [SEEDS.person, SEEDS.recovery2],
    ),
    ['recovery_signature_invalid'],
    '1.13.9',
  )
  statementCase(
    'statement-approval-key-recovery-entry-wrong-key',
    'An approval-key statement whose second entry is by a key other than the recovery_key it names (recovery_signature_invalid). The claim binds the co-signer, so a copy re-signed by another recovery key is not a valid copy.',
    await enclaveStatement(enclaveClaims(1, { recovery_key: jwk(K.recovery) }), SEEDS.recovery2),
    ['recovery_signature_invalid'],
    '1.13.8',
  )
  statementCase(
    'statement-freeze-signer-without-hash',
    'A freeze with signer_key but no signer_statement_hash is malformed: each comes only with the other.',
    await jws(freezeClaims(5, { signer_key: J.enclave }), [{ p256: P256.enclave }]),
    ['statement_malformed'],
    '1.13.9',
  )
  statementCase(
    'statement-approval-key-revocation-by-passkey',
    'An approval-key revocation of the enclave key, signed by the passkey through signer_key.',
    await jws(
      {
        approval_key: J.enclave,
        approval_key_statement_hash: hashOf(AE),
        counter: 3,
        person_key: jwk(K.person),
        revocation_reason: 'compromise',
        signer_key: J.passkey,
        signer_statement_hash: hashOf(AP),
        statement_type: 'atrib/approval-key-revocation/v1',
      },
      [],
      { assertions: [passkeyAssertion()] },
    ),
    [],
    '1.13.9',
  )
  statementCase(
    'statement-machine-revocation-by-enclave',
    'An off-log machine revocation signed by an approval key through signer_key, as one ES256 entry.',
    await jws(
      {
        counter: 4,
        machine_key: jwk(K.machine),
        machine_statement_hash: hashOf(M),
        person_key: jwk(K.person),
        revocation_reason: 'compromise',
        signer_key: J.enclave,
        signer_statement_hash: hashOf(AE),
        statement_type: 'atrib/machine-revocation/v1',
      },
      [{ p256: P256.enclave }],
    ),
    [],
    '1.13.5',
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
    person_frozen: false,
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
    person_frozen: false,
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
    const fork1 = await personLink(
      R1,
      6,
      SEEDS.person2,
      K.person2,
      K.thiefRecovery,
      SEEDS.recovery2,
    )
    const fork2 = await personLink(R1, 7, SEEDS.person2, K.person2, K.stranger, SEEDS.recovery2)
    walkCase(
      'walk-rotated-chain-forked-frozen',
      "After a rotation, two links by the successor fork the chain. The machine has only the retired key's statement, which is reported with person_rotated true; a forked chain reads as frozen.",
      { record: machineRecord, statements: [G, R1, M, fork1, fork2], anchors: [hashOf(G)] },
      happy(M, chainR1, {
        person_rotated: true,
        successor_key: K.person2,
        person_frozen: true,
        errors: ['chain_forked'],
      }),
    )
  }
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
      'walk-bare-key-statement-out-of-scope',
      'Beside the valid machine statement, a malformed copy carries the machine key as a bare string. It names no key, so it is outside the error scope and the walk reports no code for it.',
      {
        record: machineRecord,
        statements: [
          G,
          M,
          await jws({ ...claimsOf(M), machine_key: K.machine }, [SEEDS.person, SEEDS.machine]),
        ],
        anchors: [hashOf(G)],
      },
      happy(M, chainG),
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

  // ── Approval keys in the person walk (§1.13.7 steps 6 and 7) ────────
  /**
   * A signer that takes away: the person key, or an approval key with the
   * approval-key statement it names as signer_statement_hash (`via`; by
   * default AE for the enclave key, AP for the passkey, and a hash that
   * names nothing for any other key).
   */
  type TakeAwaySigner = 'person' | (P256Signer & { via?: Json }) | (AssertionSpec & { via?: Json })
  const NO_STATEMENT = 'sha256:' + '00'.repeat(32)
  const signerHash = (priv: Uint8Array, via: Json | undefined): string => {
    if (via !== undefined) return hashOf(via)
    const thumbOf = p256Thumb(p256Jwk(priv))
    if (thumbOf === p256Thumb(J.enclave)) return hashOf(AE)
    if (thumbOf === p256Thumb(J.passkey)) return hashOf(AP)
    return NO_STATEMENT
  }
  /** A statement that only takes away, by the person key or an approval key. */
  const takeAway = (claims: Json, signer: TakeAwaySigner, personSeed = SEEDS.person) => {
    if (signer === 'person') return jws(claims, [personSeed])
    if ('p256' in signer) {
      const { via, ...entry } = signer
      return jws(
        {
          ...claims,
          signer_key: p256Jwk(signer.p256),
          signer_statement_hash: signerHash(signer.p256, via),
        },
        [entry],
      )
    }
    const { via, ...spec } = signer
    return jws(
      {
        ...claims,
        signer_key: p256Jwk(signer.priv),
        signer_statement_hash: signerHash(signer.priv, via),
      },
      [],
      { assertions: [spec] },
    )
  }
  const machineRevocationBy = (counter: number, signer: TakeAwaySigner, reason = 'compromise') =>
    takeAway(
      {
        counter,
        machine_key: jwk(K.machine),
        machine_statement_hash: hashOf(M),
        person_key: jwk(K.person),
        revocation_reason: reason,
        statement_type: 'atrib/machine-revocation/v1',
      },
      signer,
    )
  const freezeBy = (
    counter: number,
    signer: TakeAwaySigner,
    personKey = K.person,
    personSeed = SEEDS.person,
  ) =>
    takeAway(
      { counter, person_key: jwk(personKey), statement_type: 'atrib/person-freeze/v1' },
      signer,
      personSeed,
    )
  const approvalRevocationBy = (
    target: Json,
    counter: number,
    signer: TakeAwaySigner,
    reason = 'compromise',
  ) => {
    const t = claimsOf(target)
    return takeAway(
      {
        approval_key: t['approval_key'],
        approval_key_statement_hash: hashOf(target),
        counter,
        person_key: t['person_key'],
        revocation_reason: reason,
        statement_type: 'atrib/approval-key-revocation/v1',
      },
      signer,
    )
  }
  const unfreeze = async (
    freeze: Json,
    counter: number,
    recSeed: Uint8Array = SEEDS.recovery,
    personSeed: Uint8Array = SEEDS.person,
    personKey: string = K.person,
  ) =>
    jws(
      {
        counter,
        freeze_hash: hashOf(freeze),
        person_key: jwk(personKey),
        recovery_key: jwk(await key(recSeed)),
        statement_type: 'atrib/person-unfreeze/v1',
      },
      [personSeed, recSeed],
    )

  {
    const F = await freezeBy(6, 'person')
    walkCase(
      'walk-person-frozen',
      'A freeze by the person key: the walk reports the machine statement as usual and person_frozen true. A host that keeps state stops accepting new machine and approval-key statements from that person key.',
      { record: machineRecord, statements: [G, M, F], anchors: [hashOf(G)] },
      happy(M, chainG, { person_frozen: true }),
    )
    walkCase(
      'walk-person-unfrozen',
      'An unfreeze by the person key and the recovery key in force lifts the freeze.',
      {
        record: machineRecord,
        statements: [G, M, F, await unfreeze(F, 7)],
        anchors: [hashOf(G)],
      },
      happy(M, chainG),
    )
    const revByEnclave = await machineRevocationBy(4, { p256: P256.enclave })
    walkCase(
      'walk-machine-revoked-by-approval-key',
      'An off-log machine revocation signed by a certified Secure Enclave approval key in force counts like one by the person key: the machine is revoked, unordered (D173).',
      { record: machineRecord, statements: [G, M, AE, revByEnclave], anchors: [hashOf(G)] },
      happy(M, chainG, {
        machine_revoked: true,
        revocation_ordered: false,
        revocation_reason: 'compromise',
      }),
    )
    walkCase(
      'walk-machine-revocation-signer-not-certified',
      'The same revocation without the approval-key statement it names in S: its signer is not authorized, so it does not count (signer_not_authorized).',
      { record: machineRecord, statements: [G, M, revByEnclave], anchors: [hashOf(G)] },
      happy(M, chainG, { errors: ['signer_not_authorized'] }),
    )
    walkCase(
      'walk-machine-revocation-survives-signer-revocation',
      'The person key later revokes the enclave key that signed the machine revocation. Taking away is one way: statements carry no log position, so the revocation of its signer cannot be ordered after it, and the machine stays revoked. A holder of the person key alone cannot undo it.',
      {
        record: machineRecord,
        statements: [G, M, AE, revByEnclave, await approvalRevocationBy(AE, 3, 'person')],
        anchors: [hashOf(G)],
      },
      happy(M, chainG, {
        machine_revoked: true,
        revocation_ordered: false,
        revocation_reason: 'compromise',
      }),
    )
    {
      const L1 = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
      walkCase(
        'walk-machine-revocation-survives-recovery-replacement',
        'The enclave key revokes the machine; then the person replaces the recovery key and does not certify the enclave key again. The revocation still counts: replacing the recovery key never brings back a revoked machine.',
        {
          record: machineRecord,
          statements: [G, M, AE, revByEnclave, L1],
          anchors: [hashOf(G)],
        },
        happy(
          M,
          { anchor: G, head: L1, recovery: K.recovery2 },
          { machine_revoked: true, revocation_ordered: false, revocation_reason: 'compromise' },
        ),
      )
    }
    walkCase(
      'walk-machine-revocation-passkey-wrong-rp',
      'A machine revocation signed by the passkey with an assertion for another relying party: valid on its own, but the walk checks the rp_id and origins of the passkey statement and refuses it.',
      {
        record: machineRecord,
        statements: [
          G,
          M,
          AP,
          await machineRevocationBy(
            4,
            passkeyAssertion({ rpId: 'other.example', origin: 'https://other.example' }),
          ),
        ],
        anchors: [hashOf(G)],
      },
      happy(M, chainG, { errors: ['signer_not_authorized'] }),
    )
    walkCase(
      'walk-machine-revoked-by-passkey',
      'A machine revocation signed by the passkey with an assertion for its own relying party counts.',
      {
        record: machineRecord,
        statements: [G, M, AP, await machineRevocationBy(4, passkeyAssertion(), 'retirement')],
        anchors: [hashOf(G)],
      },
      happy(M, chainG, {
        machine_revoked: true,
        revocation_ordered: false,
        revocation_reason: 'retirement',
      }),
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

  // ══ Family E: approval walk ═══════════════════════════════════════
  const keyReport = (statement: Json, revoked = false): Json => {
    const c = claimsOf(statement)
    return {
      approval_key: c['approval_key'],
      approval_key_thumbprint: p256Thumb(c['approval_key'] as Json),
      approval_kind: c['approval_kind'],
      approval_name: c['approval_name'] ?? null,
      may_approve: c['may_approve'] ?? null,
      origins: c['origins'] ?? null,
      rp_id: c['rp_id'] ?? null,
      statement_hash: hashOf(statement),
      revoked,
    }
  }
  const approvalChain = (
    head: Json,
    personKey: string,
    keys: Json[],
    overrides: Json = {},
  ): Json => ({
    person_anchor: hashOf(G),
    person_anchored: true,
    person_key: personKey,
    person_head_hash: hashOf(head),
    person_forked: false,
    person_ambiguous: false,
    person_frozen: false,
    freezes: [],
    approval_keys: [...keys].sort((a, b) =>
      (a['approval_key_thumbprint'] as string) < (b['approval_key_thumbprint'] as string) ? -1 : 1,
    ),
    errors: [],
    ...overrides,
  })
  const approvalCase = (
    name: string,
    description: string,
    statements: Json[],
    chains: Json[],
    anchors: string[] | null = [hashOf(G)],
  ) =>
    add(name, {
      spec_section: '1.13.10',
      family: 'approval',
      description,
      input: { statements, anchors },
      expected: { chains },
    })

  approvalCase(
    'approval-certified',
    'The person certifies a Secure Enclave key and a passkey, each with the recovery key: both are certified and in force.',
    [G, AE, AP],
    [approvalChain(G, K.person, [keyReport(AE), keyReport(AP)])],
  )
  approvalCase(
    'approval-unanchored',
    'No anchors: the genesis in S starts the chain, and person_anchored is false.',
    [G, AE, AP],
    [approvalChain(G, K.person, [keyReport(AE), keyReport(AP)], { person_anchored: false })],
    null,
  )
  approvalCase(
    'approval-no-recovery',
    'A holder of the person key alone enrolls an approval key, co-signing with a recovery key of their own: the statement is valid on its own, but its second entry is not by the current recovery key of the chain, so the key is not certified.',
    [G, await enclaveStatement(enclaveClaims(1), SEEDS.thiefRecovery)],
    [approvalChain(G, K.person, [], { errors: ['recovery_signature_invalid'] })],
  )
  {
    const L1 = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
    const AP2 = await passkeyStatement(passkeyClaims(2), passkeyAssertion(), SEEDS.recovery2)
    approvalCase(
      'approval-recovery-replaced',
      'A person statement replaces the recovery key. Only the recovery key in force at the head certifies: the enclave key, co-signed by the replaced key, which may have leaked, is no longer certified until the new recovery key certifies it again. Its statement still authorizes what it takes away, so it reports no error.',
      [G, L1, AE, AP2],
      [approvalChain(L1, K.person, [keyReport(AP2)])],
    )
    const FE = await freezeBy(6, { p256: P256.enclave })
    approvalCase(
      'approval-freeze-survives-recovery-replacement',
      'The enclave key freezes the chain; then the person replaces the recovery key and does not certify the enclave key again. Taking away is one way: the freeze still counts, though the enclave key is no longer listed.',
      [G, AE, FE, L1],
      [approvalChain(L1, K.person, [], { person_frozen: true, freezes: [hashOf(FE)] })],
    )
    const AP3 = await passkeyStatement(passkeyClaims(3), passkeyAssertion(), SEEDS.recovery2)
    approvalCase(
      'approval-revocation-survives-recovery-replacement',
      'The enclave key revokes the passkey at counter 4; the person replaces the recovery key and certifies the passkey again at counter 3. The revocation still covers it, so the passkey is revoked.',
      [G, AE, AP, await approvalRevocationBy(AP, 4, { p256: P256.enclave }), L1, AP3],
      [approvalChain(L1, K.person, [keyReport(AP3, true)])],
    )
    const F = await freezeBy(6, 'person')
    approvalCase(
      'approval-unfreeze-old-recovery',
      'An unfreeze naming a recovery key the person has since replaced no longer lifts the freeze. It was sound when made, so it reports no code; the person lifts the freeze again under the new recovery key.',
      [G, L1, F, await unfreeze(F, 7, SEEDS.recovery)],
      [
        approvalChain(L1, K.person, [], {
          person_frozen: true,
          freezes: [hashOf(F)],
        }),
      ],
    )
    approvalCase(
      'approval-unfreeze-current-recovery',
      'The same freeze, lifted by an unfreeze co-signed with the recovery key in force at the head.',
      [G, L1, F, await unfreeze(F, 7, SEEDS.recovery2)],
      [approvalChain(L1, K.person, [])],
    )
  }
  approvalCase(
    'approval-retired-by-rotation',
    'A rotation retires every approval-key statement its person_key signed: after rotating to person2, the enclave key is no longer listed.',
    [G, R1, AE],
    [approvalChain(R1, K.person2, [])],
  )
  {
    const oldRecovery = await enclaveStatement(
      enclaveClaims(6, { person_key: jwk(K.person2) }),
      SEEDS.recovery,
      SEEDS.person2,
    )
    const laptop = await enclaveStatement(
      enclaveClaims(7, {
        approval_key: J.laptop,
        approval_name: 'laptop',
        person_key: jwk(K.person2),
      }),
      SEEDS.recovery2,
      SEEDS.person2,
      { p256: P256.laptop },
    )
    approvalCase(
      'approval-rotation-recovery-resets',
      'After a rotation the current recovery key is the successor recovery key: the successor certifying a key with the retired recovery key is refused, and with the successor recovery key it is certified.',
      [G, R1, oldRecovery, laptop],
      [
        approvalChain(R1, K.person2, [keyReport(laptop)], {
          errors: ['recovery_signature_invalid'],
        }),
      ],
    )
  }
  const AE4 = await enclaveStatement(enclaveClaims(4, { approval_name: 'mac-mini' }))
  approvalCase(
    'approval-highest-counter',
    'Two statements for the enclave key: the one with the higher counter is current.',
    [G, AE, AE4],
    [approvalChain(G, K.person, [keyReport(AE4)])],
  )
  approvalCase(
    'approval-fork',
    'Two different statements for the enclave key at the highest counter are a fork: the key is not certified (approval_statement_fork). The passkey is unaffected.',
    [G, AP, AE4, await enclaveStatement(enclaveClaims(4, { approval_name: 'mac-two' }))],
    [approvalChain(G, K.person, [keyReport(AP)], { errors: ['approval_statement_fork'] })],
  )
  approvalCase(
    'approval-revoked-by-person',
    'The person key revokes the enclave key: it stays listed, with revoked true.',
    [G, AE, AP, await approvalRevocationBy(AE, 3, 'person')],
    [approvalChain(G, K.person, [keyReport(AE, true), keyReport(AP)])],
  )
  approvalCase(
    'approval-revoked-by-passkey',
    'Any certified approval key may take away: the passkey revokes the enclave key.',
    [G, AE, AP, await approvalRevocationBy(AE, 3, passkeyAssertion())],
    [approvalChain(G, K.person, [keyReport(AE, true), keyReport(AP)])],
  )
  approvalCase(
    'approval-revoked-key-revocation-counts',
    'A thief holds the enclave key and uses it to revoke the passkey, while the person key revokes the enclave key. Neither revocation carries a log position, so neither can be ordered before the other: both count, both keys are revoked, and the person certifies the passkey again with the recovery key.',
    [
      G,
      AE,
      AP,
      await approvalRevocationBy(AE, 3, 'person'),
      await approvalRevocationBy(AP, 4, { p256: P256.enclave }),
    ],
    [approvalChain(G, K.person, [keyReport(AE, true), keyReport(AP, true)])],
  )
  {
    // Attack: an agent holding only the person key tries to undo a freeze
    // the person made with an approval key, by revoking that key.
    const F = await freezeBy(6, { p256: P256.enclave })
    approvalCase(
      'approval-freeze-survives-signer-revocation',
      'The person freezes the chain with the enclave key; a holder of the person key alone then revokes the enclave key. Taking away is one way, so the freeze still counts: only an unfreeze, which needs the recovery key, lifts it.',
      [G, AE, F, await approvalRevocationBy(AE, 3, 'person')],
      [
        approvalChain(G, K.person, [keyReport(AE, true)], {
          person_frozen: true,
          freezes: [hashOf(F)],
        }),
      ],
    )
    // Attack: a thief holding the passkey revokes the enclave key that
    // froze the chain and revoked the passkey.
    approvalCase(
      'approval-thief-cannot-undo-freeze',
      'The person uses the enclave key to freeze the chain and revoke a stolen passkey; the thief uses the passkey to revoke the enclave key. Both keys are revoked and the chain stays frozen.',
      [
        G,
        AE,
        AP,
        F,
        await approvalRevocationBy(AP, 4, { p256: P256.enclave }),
        await approvalRevocationBy(AE, 5, passkeyAssertion()),
      ],
      [
        approvalChain(G, K.person, [keyReport(AE, true), keyReport(AP, true)], {
          person_frozen: true,
          freezes: [hashOf(F)],
        }),
      ],
    )
    const APnew = await passkeyStatement(
      passkeyClaims(9, { origins: ['https://new.example'], rp_id: 'new.example' }),
      passkeyAssertion({ rpId: 'new.example', origin: 'https://new.example' }),
    )
    const FP = await freezeBy(6, passkeyAssertion())
    approvalCase(
      'approval-freeze-by-superseded-statement',
      'A freeze by the passkey names the statement that certified it for its first relying party. The person then certifies the passkey again for another relying party: the freeze still counts, since a take-away is authorized by the statement it names, whatever came after.',
      [G, AP, FP, APnew],
      [
        approvalChain(G, K.person, [keyReport(APnew)], {
          person_frozen: true,
          freezes: [hashOf(FP)],
        }),
      ],
    )
  }
  {
    // Attack: a holder of the person key, a replaced recovery key and the
    // enclave key tries to undo the enclave key's freeze by forking its
    // statements.
    const L1 = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
    const AE2 = await enclaveStatement(enclaveClaims(2), SEEDS.recovery2)
    const F = await freezeBy(6, { p256: P256.enclave, via: AE2 })
    const rival = await enclaveStatement(
      enclaveClaims(2, { approval_name: 'rival' }),
      SEEDS.recovery,
    )
    approvalCase(
      'approval-fork-cannot-undo-take-away',
      'The enclave key, certified again under the new recovery key, freezes the chain naming that statement. An attacker holding the person key, the replaced recovery key and the enclave key adds a rival statement at the same counter. The fork leaves the enclave key uncertified (approval_statement_fork), but the freeze names a statement of the tenure, so it still counts.',
      [G, L1, AE, AE2, F, rival],
      [
        approvalChain(L1, K.person, [], {
          person_frozen: true,
          freezes: [hashOf(F)],
          errors: ['approval_statement_fork'],
        }),
      ],
    )
    const resigned = await jws(claimsOf(AE), [
      SEEDS.person,
      SEEDS.recovery2,
      { p256: P256.enclave },
    ])
    approvalCase(
      'approval-recovery-copy-resigned',
      'After the recovery key is replaced, a holder of the new recovery key alone copies the enclave statement and re-signs its second entry. The statement names the replaced recovery key, so the copy is not valid and the enclave key stays uncertified until the person and the device sign a new statement.',
      [G, L1, AE, resigned],
      [approvalChain(L1, K.person, [])],
    )
  }
  {
    const outsider = await enclaveStatement(
      enclaveClaims(1, { approval_key: J.thief, approval_name: 'agent' }),
      SEEDS.thiefRecovery,
      SEEDS.person,
      { p256: P256.thief },
    )
    approvalCase(
      'approval-signer-outside-tenure',
      'A freeze names an approval-key statement co-signed by a recovery key that was never in the chain. That statement takes no part (recovery_signature_invalid), so it authorizes nothing (signer_not_authorized) and the chain is not frozen.',
      [G, outsider, await freezeBy(6, { p256: P256.thief, via: outsider })],
      [
        approvalChain(G, K.person, [], {
          errors: ['recovery_signature_invalid', 'signer_not_authorized'],
        }),
      ],
    )
  }
  approvalCase(
    'approval-mutual-revocation',
    'Each approval key revokes the other and the person key revokes neither: both revocations apply, so both keys are revoked.',
    [
      G,
      AE,
      AP,
      await approvalRevocationBy(AE, 3, passkeyAssertion()),
      await approvalRevocationBy(AP, 4, { p256: P256.enclave }),
    ],
    [approvalChain(G, K.person, [keyReport(AE, true), keyReport(AP, true)])],
  )
  approvalCase(
    'approval-revocation-signer-not-certified',
    'A revocation signed by a P-256 key whose signer_statement_hash names no statement in S does not count (signer_not_authorized).',
    [G, AE, AP, await approvalRevocationBy(AE, 3, { p256: P256.thief })],
    [
      approvalChain(G, K.person, [keyReport(AE), keyReport(AP)], {
        errors: ['signer_not_authorized'],
      }),
    ],
  )
  approvalCase(
    'approval-revocation-signer-wrong-kind',
    'The passkey is certified as a passkey, so it signs with an assertion. A revocation that carries an ES256 entry by the same key does not match its statement (signer_not_authorized).',
    [G, AE, AP, await approvalRevocationBy(AE, 3, { p256: P256.passkey })],
    [
      approvalChain(G, K.person, [keyReport(AE), keyReport(AP)], {
        errors: ['signer_not_authorized'],
      }),
    ],
  )
  approvalCase(
    'approval-revocation-reference-invalid',
    'A revocation whose counter is not higher than the statement it references is not valid (revocation_invalid).',
    [G, AE, AP, await approvalRevocationBy(AE, 1, 'person')],
    [
      approvalChain(G, K.person, [keyReport(AE), keyReport(AP)], {
        errors: ['revocation_invalid'],
      }),
    ],
  )
  {
    const AE5 = await enclaveStatement(enclaveClaims(5))
    approvalCase(
      'approval-recertified-after-revocation',
      'A revocation covers only statements with a lower counter. The person certifies the enclave key again at a higher counter, so the current statement is not covered and the key is in force.',
      [G, AE, await approvalRevocationBy(AE, 3, 'person'), AE5],
      [approvalChain(G, K.person, [keyReport(AE5)])],
    )
  }
  {
    const F = await freezeBy(6, 'person')
    approvalCase(
      'approval-frozen-by-person',
      'A freeze by the person key: the chain is frozen.',
      [G, AE, F],
      [approvalChain(G, K.person, [keyReport(AE)], { person_frozen: true, freezes: [hashOf(F)] })],
    )
  }
  {
    const F = await freezeBy(6, passkeyAssertion())
    approvalCase(
      'approval-frozen-by-passkey',
      'A freeze signed by the passkey with an assertion for its relying party: the chain is frozen without the person key.',
      [G, AP, F],
      [approvalChain(G, K.person, [keyReport(AP)], { person_frozen: true, freezes: [hashOf(F)] })],
    )
  }
  approvalCase(
    'approval-freeze-wrong-rp',
    'A passkey freeze whose assertion was made for another relying party: valid on its own, refused by the walk (signer_not_authorized), and the chain is not frozen.',
    [
      G,
      AP,
      await freezeBy(
        6,
        passkeyAssertion({ rpId: 'other.example', origin: 'https://other.example' }),
      ),
    ],
    [approvalChain(G, K.person, [keyReport(AP)], { errors: ['signer_not_authorized'] })],
  )
  {
    const F = await freezeBy(6, { p256: P256.enclave })
    approvalCase(
      'approval-freeze-by-revoked-key',
      'A freeze by an approval key that the person key revoked still counts: offline, a freeze cannot be ordered against the revocation. A host that keeps state may refuse a freeze from a key it already knows is revoked; to stop repeated freezes by a stolen key, the person rotates the person key.',
      [G, AE, await approvalRevocationBy(AE, 3, 'person'), F],
      [
        approvalChain(G, K.person, [keyReport(AE, true)], {
          person_frozen: true,
          freezes: [hashOf(F)],
        }),
      ],
    )
  }
  {
    const F = await freezeBy(6, { p256: P256.enclave })
    approvalCase(
      'approval-unfreeze',
      'A freeze by the enclave key, lifted by an unfreeze from the person key and the recovery key.',
      [G, AE, F, await unfreeze(F, 7)],
      [approvalChain(G, K.person, [keyReport(AE)])],
    )
    approvalCase(
      'approval-unfreeze-without-recovery',
      'An unfreeze co-signed by a key that is not the current recovery key of the chain does not lift the freeze (recovery_signature_invalid).',
      [G, AE, F, await unfreeze(F, 7, SEEDS.thiefRecovery)],
      [
        approvalChain(G, K.person, [keyReport(AE)], {
          person_frozen: true,
          freezes: [hashOf(F)],
          errors: ['recovery_signature_invalid'],
        }),
      ],
    )
    const F2 = await freezeBy(8, 'person')
    approvalCase(
      'approval-one-unfreeze-per-freeze',
      'Two freezes and one unfreeze: an unfreeze lifts only the freeze it names, so the chain stays frozen.',
      [G, AE, F, F2, await unfreeze(F, 7)],
      [approvalChain(G, K.person, [keyReport(AE)], { person_frozen: true, freezes: [hashOf(F2)] })],
    )
  }
  {
    const F = await freezeBy(6, 'person')
    approvalCase(
      'approval-bare-key-freeze-out-of-scope',
      'A malformed freeze carries the person key as a bare string. It names no key, so it is outside the error scope: the chain reports the valid freeze and no code.',
      [
        G,
        AE,
        F,
        await jws({ counter: 7, person_key: K.person, statement_type: 'atrib/person-freeze/v1' }, [
          SEEDS.person,
        ]),
      ],
      [approvalChain(G, K.person, [keyReport(AE)], { person_frozen: true, freezes: [hashOf(F)] })],
    )
  }
  approvalCase(
    'approval-freeze-retired-key',
    'A freeze signed by a retired person key takes no part.',
    [G, R1, await freezeBy(6, 'person')],
    [approvalChain(R1, K.person2, [])],
  )
  {
    const r1 = await personLink(G, 1, SEEDS.person, K.person, K.recovery2, SEEDS.recovery)
    const r2 = await personLink(G, 2, SEEDS.person, K.person, K.thiefRecovery, SEEDS.recovery)
    approvalCase(
      'approval-chain-forked',
      'Two links on the genesis fork the chain, as a holder of the person key and a replaced recovery key could do to bring that recovery key back. A forked chain has no current recovery key, so no approval key is certified and only the person key is authorized, and it reads as frozen, so a fork never hides a freeze; person_forked says why.',
      [G, r1, r2, AE],
      [
        approvalChain(G, K.person, [], {
          person_frozen: true,
          person_forked: true,
          errors: ['chain_forked'],
        }),
      ],
    )
  }

  {
    const agentKey = await enclaveStatement(
      enclaveClaims(1, { approval_key: J.thief, approval_name: 'agent' }),
      SEEDS.thiefRecovery,
      SEEDS.person,
      { p256: P256.thief },
    )
    const chains = [
      approvalChain(G, K.person, [keyReport(AE)], {
        person_anchored: false,
        person_ambiguous: true,
        errors: ['recovery_signature_invalid'],
      }),
      approvalChain(thiefGenesis, K.person, [keyReport(agentKey)], {
        person_anchor: hashOf(thiefGenesis),
        person_anchored: false,
        person_ambiguous: true,
        errors: ['recovery_signature_invalid'],
      }),
    ].sort((a, b) => ((a['person_anchor'] as string) < (b['person_anchor'] as string) ? -1 : 1))
    approvalCase(
      'approval-contested-unanchored',
      'A holder of the person key signs a rival genesis with its own recovery key and certifies its own approval key there. With no anchors both chains start and share the current key, so each is person_ambiguous; a consumer acts only on a pinned anchor.',
      [G, thiefGenesis, AE, agentKey],
      chains,
      null,
    )
  }

  // ── F. Device bindings (§1.13.13) ──────────────────────────────────
  {
    const TYP_BINDING = 'atrib-device-binding+json'
    const good: Json = {
      binding_type: 'atrib/device-binding/v1',
      box: base64urlEncode(seed(0x31)),
      device: K.stranger,
      join: 'join-1',
      machine_key: jwk(K.machine),
      workspace: 'workspace-1',
    }
    const bindingCase = async (
      name: string,
      description: string,
      claims: Json,
      opts: { signers?: Signer[]; typ?: string; valid?: boolean; rawPayload?: string } = {},
    ) => {
      const binding = await jws(claims, opts.signers ?? [{ seed: SEEDS.machine }], {
        typ: opts.typ ?? TYP_BINDING,
        ...(opts.rawPayload !== undefined ? { rawPayload: opts.rawPayload } : {}),
      })
      add(name, {
        spec_section: '1.13.13',
        family: 'binding',
        description,
        input: { binding, machine_key: K.machine },
        expected: opts.valid === true ? { valid: true, claims } : { valid: false },
      })
    }
    await bindingCase(
      'binding-valid',
      'One entry by the machine key over exactly the claims.',
      good,
      {
        valid: true,
      },
    )
    await bindingCase(
      'binding-no-join',
      'A device that no join added names the empty string.',
      { ...good, join: '' },
      { valid: true },
    )
    await bindingCase('binding-extra-claim', 'The claims are a closed set.', { ...good, note: 'x' })
    const { join: _join, ...withoutJoin } = good
    await bindingCase('binding-missing-join', 'join is required, even when empty.', withoutJoin)
    await bindingCase('binding-type-unknown', 'Another binding_type.', {
      ...good,
      binding_type: 'atrib/device-binding/v2',
    })
    await bindingCase(
      'binding-typ-statement',
      'A machine statement typ: a binding is not a statement.',
      good,
      { typ: 'atrib-machine-statement+json' },
    )
    await bindingCase('binding-wrong-key', 'Signed by another key under its own kid.', good, {
      signers: [{ seed: SEEDS.stranger }],
    })
    await bindingCase(
      'binding-signature-wrong-key',
      "Signed by another key under the machine key's kid.",
      good,
      { signers: [{ seed: SEEDS.stranger, kid: thumb(K.machine) }] },
    )
    await bindingCase('binding-two-entries', 'Two entries where one is allowed.', good, {
      signers: [{ seed: SEEDS.machine }, { seed: SEEDS.stranger }],
    })
    await bindingCase('binding-claims-other-machine', 'The claims name another machine key.', {
      ...good,
      machine_key: jwk(K.thief),
    })
    await bindingCase('binding-device-is-machine', 'The device key is the machine key.', {
      ...good,
      device: K.machine,
    })
    await bindingCase('binding-device-small-order', 'The device key is the identity point.', {
      ...good,
      device: base64urlEncode(new Uint8Array(32).fill(1, 0, 1)),
    })
    await bindingCase('binding-workspace-empty', 'workspace is not empty.', {
      ...good,
      workspace: '',
    })
    await bindingCase('binding-join-too-long', 'join has 257 characters.', {
      ...good,
      join: 'j'.repeat(257),
    })
    await bindingCase('binding-not-jcs', 'The payload is JSON but not JCS.', good, {
      rawPayload: JSON.stringify(good, null, 1),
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
      approval_enclave: p256Thumb(p256Jwk(P256.enclave)),
      approval_passkey: p256Thumb(p256Jwk(P256.passkey)),
      approval_thief: p256Thumb(p256Jwk(P256.thief)),
      approval_laptop: p256Thumb(p256Jwk(P256.laptop)),
    },
    note: 'Six families: statement payload, hash and validity, with each statement a General JWS JSON Serialization object (family "statement"); the §1.13.7 person walk (family "walk"); §1.9.2 rule 4 revoker authorization (family "revoker"); the §1.13.6 join code (family "join"); the §1.13.10 approval walk (family "approval"); §1.13.13 device bindings (family "binding"). Walk inputs map to evaluatePerson(record, genesis_record, certificates, statements, { anchors, revocations, recordLogIndex, trustedTimeMs }); a null anchors, record_log_index or trusted_time_ms means the input is absent. Approval inputs map to evaluateApprovalKeys(statements, { anchors }), with null anchors absent. Binding inputs map to checkDeviceBinding(binding, machine_key). Approval keys in keys are RFC 7638 thumbprints.',
  }
  writeFileSync(join(CORPUS_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  process.stdout.write(`generated ${cases.length} cases at ${CORPUS_ROOT}\n`)
}

main().catch((e) => {
  process.stderr.write(`${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`)
  process.exit(1)
})
