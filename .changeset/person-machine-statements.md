---
'@atrib/verify': minor
---

Add person and machine statements ([spec §1.13](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#113-person-and-machine-statements), [D193](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d193-person-and-machine-statements-name-the-key-behind-a-delegation-principal)). New exports verify statements (`statementErrors`, `statementHash`, `statementSigningInput`), check a certificate scope against a machine statement scope (`scopeWithin`), compute the join commitment and code (`joinCommitment`, `joinCode`, `normalizeJoinCode`, `machineStatementMatchesJoin`), and run the person walk (`evaluatePerson`), which resolves a record's machine key to a person through an anchored chain.

`evaluateRevokerAuthorization` takes an optional statement set and accepts [§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 4 revocations: a person key revoking a machine key through `machine_statement_hash`. `resolveDelegationRevocations` takes `statements` and returns `unresolved` and `unresolvedKeys` for rule 4 records whose statement cannot be resolved but whose revoker has standing. `evaluateDelegation` takes `unresolvedKeys` and reports `revoked: null` for them. A record carrying both `delegation_cert_hash` and `machine_statement_hash` is now rejected as malformed.
