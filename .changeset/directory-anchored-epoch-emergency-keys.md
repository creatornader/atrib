---
'@atrib/directory': minor
'@atrib/verify': minor
'@atrib/cli': minor
---

Directory lookups can be proved at an anchored epoch, absent keys get a proof, and emergency keys can revoke a stolen key ([D198](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d198-directory-proofs-at-an-anchored-epoch-absence-proofs-and-emergency-key-registration)).

- `@atrib/directory`: `lookup()` of a key with no claim returns an absence proof, and every result carries `epoch`. New `proveAbsence()`, `verifyAbsenceProof()`, and `verifyLookupProofValue()`, which returns what a lookup proof proves so a verifier can check the claim it was served. Identity claims take an optional `emergency_keys` list.
- `@atrib/verify`: `resolveIdentity()` looks the key up at the selected anchor's epoch and checks membership or absence against the anchored root. New options `verifyLookupProofValue` (the served claim must be the one proved) and `verifyAbsenceProof`; the older `verifyLookupProof` still works and adds `step-7-claim-not-bound`. A key with no claim now runs steps 1 to 5 before the lookup, so it can come back `rejected`, and against a log-anchored root a missing or undecodable proof is a rejection, not a warning. New `verifyEmergencyKeyRegistration()`, and `evaluateRevokerAuthorization()` and `resolveDelegationRevocations()` accept [§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 2 revocations with an anchored directory state as evidence (`emergency_registration`, `emergencyKeyTrust`). A rule 2 revocation without that evidence is rejected.
- `@atrib/cli`: `publish-claim --emergency-keys` registers emergency keys, and `revoke --revoked-key <key> --reason compromise` signs a revocation of another key with an emergency key.
