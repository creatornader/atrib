---
'@atrib/verify': minor
'@atrib/mcp': minor
---

Machine-key signer interface client ([spec §1.13.12](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11312-machine-key-signer-interface), [D197](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d197-a-machine-key-holder-answers-typed-operations-on-its-own-socket)). `@atrib/verify` adds `createMachineSigner`, `machineSignerFromEnv`, `runContextId`, `MachineSignerRefusal`, `SIGN_RUN_RECORD_FIELDS`, the `ATRIB_MACHINE_SIGNER_*` setting names and the types `MachineSigner` and `MachineSignerOptions`. The client asks a holder of the machine key for run-key certificates, run signatures and statement co-signatures, and checks each answer against the pinned machine key. Both packages add `delegationCertShapeError`, and `delegationCertErrors` now rejects a certificate whose `cert_type` is not `atrib/delegation-cert/v1` (`cert_type_invalid`) or whose members are not exactly the [§1.11.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1111-certificate-format) set (`cert_fields_invalid`), so a record-shaped object signed by a record-signing key no longer reads as a certificate.
