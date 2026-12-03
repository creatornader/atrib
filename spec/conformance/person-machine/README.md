# atrib spec [§1.13](../../../atrib-spec.md#113-person-and-machine-statements) conformance corpus

Test fixtures for person and machine statements per spec [§1.13](../../../atrib-spec.md#113-person-and-machine-statements) ([D193](../../../DECISIONS.md#d193-person-and-machine-statements-name-the-key-behind-a-delegation-principal), [D194](../../../DECISIONS.md#d194-identity-statements-are-jws-objects-with-jwk-keys)). Each statement is a JWS in the General JWS JSON Serialization, with Ed25519 JWK keys and one signature entry per signer. A person key certifies machine keys, which the machine keys co-sign, and each machine key is then a depth-0 [§1.11](../../../atrib-spec.md#111-delegation-certificates) principal for its run keys. The person's chain starts at an anchored genesis and links each later statement and rotation by hash, co-signed by the recovery key in force.

## Families

| Family      | Cases         | Asserts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `statement` | `statement-*` | The payload (the JCS claims), the statement hash over the payload bytes, and the standalone validity codes: the JWS envelope, protected headers (`alg`, `kid`, `typ`, no unprotected header), the entry count, a non-JCS payload, JWK members (a private `d` is malformed), unknown fields and types, malformed keys, genesis counter, machine names, windows, self-statements, the machine co-signature, and a copy with a broken entry that shares its hash with the valid statement. |
| `walk`      | `walk-*`      | The whole [§1.13.7](../../../atrib-spec.md#1137-person-walk) `person` block: depth 0 and 1, scope attenuation, anchored and unanchored chains, an invalid copy that does not hide the valid one, a thief's rival genesis, rotations retiring the old key by key rather than counter, a refused recovery-key replacement, key reuse, chain and statement forks, unchained and contested statements, the in-force rule under trusted and untrusted time, and each revocation row.         |
| `revoker`   | `rule4-*`     | [§1.9.2](../../../atrib-spec.md#192-signing-rules) rule 4 authorization and the [§1.9.3](../../../atrib-spec.md#193-verifier-semantics) unresolved state: authorized, a stranger's unresolvable reference rejected, unresolved with standing, reason limits, both fields malformed, and a signer who is not the statement's person.                                                                                                                                                     |
| `join`      | `join-code`   | The [§1.13.6](../../../atrib-spec.md#1136-join-code) commitment and 8-character Crockford code for fixed nonces, and the normalization of a typed code.                                                                                                                                                                                                                                                                                                                                 |

Walk inputs map to `evaluatePerson(record, genesis_record, certificates, statements, { anchors, revocations, recordLogIndex, trustedTimeMs })`. A `null` for `anchors`, `record_log_index` or `trusted_time_ms` means the input is absent. Two implementations given the same inputs MUST produce identical `person` blocks, so the walk cases pin the whole block, and the reference test also replays every walk with the statement set reversed, and shuffled with every statement repeated.

## Generator

`packages/log-dev/scripts/generate-conformance-person-machine.ts`. Run with:

```sh
pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-person-machine.ts
```

Seeds and times are hardcoded, so regeneration is byte-identical. Expected walk outputs are written by hand from the spec text; only byte-level values (payloads, hashes, the join code) are computed by the generator, with primitives independent of the reference implementation.

## Reference implementation

`packages/verify/src/person-machine.ts` (statements, join code, person walk) and the rule 4 path in `packages/verify/src/delegation.ts`, pinned by `packages/verify/test/conformance-person-machine.test.ts`.
