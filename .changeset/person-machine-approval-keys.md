---
'@atrib/verify': minor
---

Approval keys, revocation and freeze for person and machine statements ([spec §1.13.8 to §1.13.10](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1138-approval-key-statement), [D195](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d195-approval-keys-and-freeze-statements)). An approval key is a P-256 JWK that signs with an `ES256` entry (a Secure Enclave key) or a WebAuthn assertion carried in the new `assertions` envelope member (a passkey). New statement types: approval-key statement, approval-key revocation, freeze and unfreeze. Machine revocations accept an optional `signer_key`. New exports: `evaluateApprovalKeys`, `p256Thumbprint`, `statementChallenge`, `APPROVAL_ALG`, the four new `*_TYPE` constants and their claim types, `P256Jwk`, `StatementAssertion`, `ApprovalChainOutcome`, `ApprovalKeyReport` and `EvaluateApprovalKeysOptions`.

Behavior changes: `PersonOutcome` gains `person_frozen`; the error codes gain `approval_signature_invalid`, `approval_statement_fork` and `signer_not_authorized`; a protected header may carry `alg: "ES256"` for an approval key's role; and an off-log machine revocation with `signer_key` counts only while that signer is an approval key in force.
