---
'@atrib/attest': minor
'@atrib/emit': minor
---

`emitInProcess` and `attestInProcess` take an optional `delegationCert`, a [§1.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#111-delegation-certificates) certificate for the signing key. The call first checks it as [§1.11.10](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11110-producer-requirements) asks: principal signature, coverage of the signing key, its window, and its `context_id` and `scope.event_types` when present. A certificate that passes goes to each mirror line's `_local.delegation_cert`, and a context genesis the call signs carries `delegation_cert_hash` ([§1.11.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1113-the-delegation_cert_hash-field)), stamped before signing. A certificate that fails is dropped, the result's `warnings` says why, and the record is signed without it. Without the option nothing changes. `@atrib/emit` re-exports the option.
