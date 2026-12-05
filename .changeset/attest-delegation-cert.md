---
'@atrib/attest': minor
---

`emitInProcess` and `attestInProcess` take an optional `delegationCert`, a [§1.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#111-delegation-certificates) certificate for the signing key. The certificate goes to each mirror line's `_local.delegation_cert`, and a context genesis the call signs carries `delegation_cert_hash` ([§1.11.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1113-the-delegation_cert_hash-field)), stamped before signing. Later records carry nothing new. A certificate that does not cover the key, or has expired, is skipped with an `atrib:` warning ([§1.11.10](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11110-producer-requirements)). Without the option nothing changes.
