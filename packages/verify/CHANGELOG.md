# @atrib/verify

## 0.20.1

### Patch Changes

- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3

## 0.20.0

### Minor Changes

- 07ef734: Directory lookups can be proved at an anchored epoch, absent keys get a proof, and emergency keys can revoke a stolen key ([D199](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d199-directory-proofs-at-an-anchored-epoch-absence-proofs-and-emergency-key-registration)).

  - `@atrib/directory`: `lookup()` of a key with no claim returns an absence proof, and every result carries `epoch`. New `proveAbsence()`, `verifyAbsenceProof()`, and `verifyLookupProofValue()`, which returns what a lookup proof proves so a verifier can check the claim it was served. Identity claims take an optional `emergency_keys` list.
  - `@atrib/verify`: `resolveIdentity()` looks the key up at the selected anchor's epoch and checks membership or absence against the anchored root. New options `verifyLookupProofValue` (the served claim must be the one proved) and `verifyAbsenceProof`; the older `verifyLookupProof` still works and adds `step-7-claim-not-bound`. A key with no claim now runs steps 1 to 5 before the lookup, so it can come back `rejected`, and against a log-anchored root a missing or undecodable proof is a rejection, not a warning. New `verifyEmergencyKeyRegistration()`, and `evaluateRevokerAuthorization()` and `resolveDelegationRevocations()` accept [§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 2 revocations with an anchored directory state as evidence (`emergency_registration`, `emergencyKeyTrust`). A rule 2 revocation without that evidence is rejected.
  - `@atrib/cli`: `publish-claim --emergency-keys` registers emergency keys, and `revoke --revoked-key <key> --reason compromise` signs a revocation of another key with an emergency key.

### Patch Changes

- Updated dependencies [3b4f04d]
  - @atrib/mcp@0.30.2

## 0.19.0

### Minor Changes

- c50cc20: Device bindings ([spec §1.13.13](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11313-device-binding), [D198](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d198-a-machine-key-holder-signs-device-bindings-its-configuration-lists)): the machine signer client gains `bindDevice`, which asks a machine-key holder to sign a binding of a device key its configuration lists, and `checkDeviceBinding` checks one.

### Patch Changes

- de060f4: Verification is stricter where it was looser than the spec, and accepts two cases it wrongly refused:

  - A transaction record with `signers[]` gets all eight [§1.4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#143-verification-procedure) steps. The spec version, event type, timestamp and context id were skipped.
  - A key or signature must be in canonical base64url, the one spelling a conforming encoder writes. Four spellings of a key decode to the same bytes, so one key could count as two signers or miss its revocation. Records, signer entries and delegation certificates with another spelling no longer verify. A `revoked_key` in another spelling still revokes, and `buildRevocationRegistry` lists it under the canonical one. `@atrib/mcp` exports the strict decoder as `base64urlDecodeCanonical`.
  - A small-order key, whose signature anyone can write, no longer counts as a signer or a certificate's principal.
  - A record with a good creator signature behind broken entries for the same key verifies in both packages. At most 8 such entries are tried.
  - A `context_id` or an evidence statement's `chain_root` that is an array is rejected.
  - An evidence body with text JCS cannot encode is rejected on its own, instead of making `verifyEvidenceSet` throw for the whole set.
  - A handoff proof passes when any signature line of its checkpoint (at most 100) is from the pinned log key, so witnessed checkpoints verify.

- Updated dependencies [de060f4]
  - @atrib/mcp@0.30.1

## 0.18.0

### Minor Changes

- f457994: Machine-key signer interface client ([spec §1.13.12](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11312-machine-key-signer-interface), [D197](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d197-a-machine-key-holder-answers-typed-operations-on-its-own-socket)). `@atrib/verify` adds `createMachineSigner`, `machineSignerFromEnv`, `runContextId`, `MachineSignerRefusal`, `SIGN_RUN_RECORD_FIELDS`, the `ATRIB_MACHINE_SIGNER_*` setting names and the types `MachineSigner` and `MachineSignerOptions`. The client asks a holder of the machine key for run-key certificates, run signatures and statement co-signatures, and checks each answer against the pinned machine key. Both packages add `delegationCertShapeError`, and `delegationCertErrors` now rejects a certificate whose `cert_type` is not `atrib/delegation-cert/v1` (`cert_type_invalid`) or whose members are not exactly the [§1.11.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1111-certificate-format) set (`cert_fields_invalid`), so a record-shaped object signed by a record-signing key no longer reads as a certificate.

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/mcp@0.30.0

## 0.17.1

### Patch Changes

- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0

## 0.17.0

### Minor Changes

- 142343d: Person-key signer interface client ([spec §1.13.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11311-person-key-signer-interface), [D196](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d196-a-person-key-holder-answers-on-its-own-socket)). New exports `createPersonSigner`, `personSignerFromEnv`, `ATRIB_PERSON_SIGNER_SOCK_ENV`, `ATRIB_PERSON_SIGNER_PUBKEY_ENV`, `ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV` and the types `PersonSigner`, `PersonSignerOptions` and `PersonTakeAwayClaims`. The client relays a [§1.13.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1136-join-code) join to a holder of the person key over a Unix socket, or asks it for a machine or approval-key revocation, and checks every answer against the pinned person key. No statement format, walk or corpus changes.
- 74f2528: Approval keys, revocation and freeze for person and machine statements ([spec §1.13.8 to §1.13.10](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1138-approval-key-statement), [D195](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d195-approval-keys-and-freeze-statements)). An approval key is a P-256 JWK that signs with an `ES256` entry (a Secure Enclave key) or a WebAuthn assertion carried in the new `assertions` envelope member (a passkey). New statement types: approval-key statement, approval-key revocation, freeze and unfreeze. Approval-key statements and unfreezes name their co-signing `recovery_key`. Machine revocations accept an optional `signer_key` with `signer_statement_hash`, as freezes and approval-key revocations do. New exports: `evaluateApprovalKeys`, `p256Thumbprint`, `statementChallenge`, `STATEMENT_CHALLENGE_TAG`, `APPROVAL_ALG`, the four new `*_TYPE` constants and their claim types, `P256Jwk`, `StatementAssertion`, `ApprovalChainOutcome`, `ApprovalKeyReport` and `EvaluateApprovalKeysOptions`.

  Behavior changes: `PersonOutcome` gains `person_frozen`; the error codes gain `approval_signature_invalid`, `approval_statement_fork` and `signer_not_authorized`; a protected header may carry `alg: "ES256"` for an approval key's role; a payload that starts with a byte order mark is malformed; and an off-log machine revocation with `signer_key` counts when its signer is a certified approval key, and keeps counting after that key is revoked or the recovery key is replaced. The approval walk reports `person_ambiguous` when another chain holds the same person key. A forked chain certifies nothing and reads as frozen (in the person walk, for a statement it reports from that chain). `statementView` maps a key claim that is not a JWK of [§1.13.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1131-common-rules) form to `null`. ES256 and assertion checks throw when WebCrypto is unavailable.

- f7bc42c: Person and machine statements are now JWS objects ([spec §1.13.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1131-common-rules), [D194](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d194-identity-statements-are-jws-objects-with-jwk-keys)). Each statement uses the General JWS JSON Serialization, with Ed25519 JWK keys, one signature entry per signer whose `kid` is the signer's RFC 7638 thumbprint, the RFC 9864 `Ed25519` algorithm, and NumericDate `nbf` and `exp`. The statement hash covers the payload bytes. This breaks the 0.16.0 statement API: `statementSigningInput` and `signStatementInput` are removed, `signStatement` builds a signed statement, and `statementView`, `ed25519Jwk`, `jwkThumbprint`, `STATEMENT_TYP` and `STATEMENT_ALG` are new. `PersonMachineStatement` is removed; the statement types are now `Statement`, `StatementSignature`, `Ed25519Jwk`, `StatementClaims`, `PersonStatementClaims`, `PersonRotationClaims`, `MachineStatementClaims` and `MachineRevocationClaims`. `JoinRequest` carries JWK keys and `nbf` and `exp`.

  Behavior changes: a statement's protected header must be the JCS form of `alg`, `kid` and `typ`; `exp` is exclusive, so a record made at `exp` is out of window; copies of one statement are merged by payload hash, the walk checks a recovery entry against every valid copy, and a statement with no valid copy reports every copy's codes; rule 4 revoker resolution picks a valid copy among statements with the same hash. A `machine_statement_hash` computed under 0.16.0 hashed the whole signed object, so it no longer resolves.

## 0.16.0

### Minor Changes

- 38a9435: Add person and machine statements ([spec §1.13](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#113-person-and-machine-statements), [D193](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d193-person-and-machine-statements-name-the-key-behind-a-delegation-principal)). New exports verify statements (`statementErrors`, `statementHash`, `statementSigningInput`), check a certificate scope against a machine statement scope (`scopeWithin`), compute the join commitment and code (`joinCommitment`, `joinCode`, `normalizeJoinCode`, `machineStatementMatchesJoin`), and run the person walk (`evaluatePerson`), which resolves a record's machine key to a person through an anchored chain.

  `evaluateRevokerAuthorization` takes an optional statement set and accepts [§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 4 revocations: a person key revoking a machine key through `machine_statement_hash`. `resolveDelegationRevocations` takes `statements` and returns `unresolved` and `unresolvedKeys` for rule 4 records whose statement cannot be resolved but whose revoker has standing. `evaluateDelegation` takes `unresolvedKeys` and reports `revoked: null` for them. A record carrying both `delegation_cert_hash` and `machine_statement_hash` is now rejected as malformed.

- 2509ffc: Update `@sd-jwt/core` and `@sd-jwt/sd-jwt-vc` to 0.25.0. The `vctFetcher` option type is now the upstream `VctFetcher`.

  SD-JWT verification is stricter on the default path, so VI credentials that passed SD-JWT conformance before can now fail with `vi_sd_jwt_conformance_invalid`. The library now rejects issuer-signed and Key Binding JWTs whose header has `crit`, and in the `sd-jwt-vc` profile it rejects credentials where a protected claim (`iss`, `nbf`, `exp`, `cnf`, `vct`, `vct#integrity`, `aka_vcts` or `status`) arrives in a Disclosure or has selectively disclosable parts.

  SD-JWT VC 0.25 also rejects any `typ` header other than `dc+sd-jwt`, so the `sd-jwt-vc` profile now verifies a VI credential against the `typ` its layer requires (`sd+jwt` for L1, `kb-sd-jwt` or `kb-sd-jwt+kb` for later layers). A credential with any other `typ`, including `dc+sd-jwt`, fails SD-JWT conformance with reason `typ` before the library runs, in addition to the existing `vi_typ_mismatch` check.

### Patch Changes

- Updated dependencies [f30631d]
  - @atrib/mcp@0.28.0

## 0.15.2

### Patch Changes

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1

## 0.15.1

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0

## 0.15.0

### Minor Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.
- ca2debb: Add closed source-bound evidence body schemas, cryptographic nonces and body
  commitments. Export a receiver that checks exact requests, authenticated source
  artifacts, pinned authority snapshots, coverage and conflicts from supplied
  bytes and policy. Keep generic record validity separate from evidence reliance.

  Validate source and basis locator slots while preserving arbitrary JSON
  parameters and state. Reject recognized credentials in relative query and fragment hints.
  Distinguish absent publication proofs from present invalid proofs without
  aborting other evidence checks.

  Allow non-tool statements to omit content_id and transactions to use their
  creator's signers entry without a top-level signature. Align submission helper
  checks with the five-minute future-clock limit already enforced by core record
  verification. Let callers supply a fixed evaluation clock to that verifier.

  This changes TypeScript source compatibility. Callers must handle optional
  `content_id` on non-tool statements and the signature union, including signers-only
  transactions without a top-level `signature`. The minor release for these `0.x`
  packages includes these breaking source changes. Signing and log-leaf algorithms
  remain unchanged; accepted record shapes and the submission clock window change.

  The stable `@atrib/sdk` and `@atrib/emit` APIs expose these changed record fields.
  Their major releases mark the same source compatibility break. The `0.x`
  `@atrib/attest`, `@atrib/openinference`, `@atrib/memory-tool`, and
  `@atrib/action-gate` APIs also expose these fields through signed records,
  submission callbacks, or mapping results. `@atrib/agent` exposes them through
  attribution receipts. Their minor releases mark that break.

  The stable `@atrib/annotate` and `@atrib/revise` registration helpers expose
  record types through submission queues. `@atrib/trace` exposes them through
  trace compaction arguments. Their major releases mark the source break.
  The `0.x` `@atrib/cli` package exposes record types through its shipped,
  unrestricted identity subpath. `@atrib/summarize` exposes them through its
  exported `__test_only__.selectRecords` helper. Minor releases mark these source
  changes, including the test helper without making it a production guarantee.

### Patch Changes

- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
  - @atrib/mcp@0.26.0

## 0.14.1

### Patch Changes

- ea023f3: Accept x401 proof requests without the optional `oauth` member. The OAuth token endpoint is still required when `oauth` is present.
- bd922cc: Update SD-JWT to 0.22.0, JOSE to 6.2.12, and secp256k1 to 3.2.0. Adapt bare VI credentials to the native SD-JWT presentation format while preserving original signature and delegation-hash inputs.
- Updated dependencies [27f9b95]
- Updated dependencies [5d51ea6]
  - @atrib/mcp@0.25.2

## 0.14.0

### Minor Changes

- 8811d2c: Refine payment-related completion detection and add structural MPP receipt
  inspection for HTTP and MCP response paths.

### Patch Changes

- Updated dependencies [8a616d9]
  - @atrib/mcp@0.25.1

## 0.13.2

### Patch Changes

- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0

## 0.13.1

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0

## 0.13.0

### Minor Changes

- ffa7378: Add endpoint-aware checkpoint witness acquisition with caller-pinned log and
  witness endpoints, bounded transport, per-endpoint verification outcomes,
  exact-checkpoint identity integration, and signed retirement verification.

## 0.12.4

### Patch Changes

- f98f932: Upgrade SD-JWT dependencies to 0.20.0 for GHSA-f9j6-8p6x-r9j6. Reject repeated disclosure digest references in the preserved upstream AP2 / VI artifact.

## 0.12.3

### Patch Changes

- Updated dependencies [f16d2dc]
  - @atrib/mcp@0.23.0

## 0.12.2

### Patch Changes

- 71b756d: Make directory append-only verification follow the caller's exact previously
  accepted anchor through signed, log-included predecessor links.

## 0.12.1

### Patch Changes

- 0678e07: Verify identity-resolution witness coverage against caller-pinned log and witness keys, including the selected directory anchor's inclusion proof and its body-to-log-entry binding. Reject a membership response that declares a different directory epoch from the selected anchor.

## 0.12.0

### Minor Changes

- d3dfaf7: Add Nostr event and Buzz owner-attestation verification. Keep relay, community,
  audit, and runtime claims separate from event-carried cryptographic evidence.

## 0.11.0

### Minor Changes

- 5da8f9b: Strengthen the signed-action reference path. The wrapper now defaults to
  tool, argument, and result commitments with linked request and outcome
  records. Runtime coverage manifests bind expected capture surfaces to bounded
  run evidence. Action Gate adds a one-time protected MCP executor. Verification
  adds pinned witness checks, checkpoint gossip incidents, trusted-time
  delegation evaluation, and explicit missing-scope evidence. The CLI adds a
  named principal, workspace, agent, and ephemeral-run identity flow with
  accepted prior-run retirement. Protected execution and verification consume
  verified, reloadable revocation views.
  Recall and the TypeScript SDK add a policy-bound current-state projection
  over verified revision lineages. The projection exposes every active head,
  keeps forks unresolved, bounds fork and exclusion fan-out with truncation
  metadata, and reports its signer, context, and inclusion basis. The open
  explorer session view renders public revision commitments, conflicts, and
  partial roots without claiming that browser projection applied receiver
  policy.
  The specification now contains one normative session-checkpoint section
  instead of two byte-identical copies.
  Log subscriptions now resume after an exact log-index cursor, honor native
  `EventSource` reconnect headers, and reject cursor rollback instead of losing
  or duplicating the disconnected interval. The open explorer uses that stream
  for live activity and keeps polling as a compatibility fallback.
  The explorer action view now distinguishes the log's compact commitment entry
  from the signed record body. It reports whether the configured archive returned
  the body, never labels a commitment projection as a raw record, and serves
  direct action, session, identity, and trace routes from the fallback log host.
  The TypeScript client adds an explicit application action helper that signs a
  salted request before execution and a linked salted terminal outcome. Direct
  attest calls now carry argument and result salts through the same record path
  as middleware. Verification classifies committed, inconsistent,
  uncorroborated, and corroborated result evidence without claiming that hashes
  prove real-world truth.

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/mcp@0.22.0

## 0.10.0

### Minor Changes

- 4c2510d: Add the [D165](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting) `cost_policy` capability-envelope sub-field (`model_tiers`, `max_tokens`) to `DelegationScope`, with `checkCostPolicy(policy, usage)` for caller-supplied usage facts. Signal-only per [§6.7.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#673-out-of-envelope-is-a-signal-not-invalidation); the record-only [§1.11.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1114-verifier-walk) walk produces no `cost_policy` mismatch. New conformance case `walk-scope-cost-policy` with pinned usage vectors.

## 0.9.0

### Minor Changes

- c8f2fb2: Add payments subpath exports and injectable transaction detectors.
- c8f2fb2: Add anchor plurality results to per-record verification.

### Patch Changes

- Updated dependencies [c8f2fb2]
  - @atrib/mcp@0.21.0

## 0.8.3

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0

## 0.8.2

### Patch Changes

- 6f6ca5f: Docs: rewrite the degradation-section tailing-negation fragment ("no throw") into a full clause as part of the repo-wide writing-rules pass. No code or API changes.

## 0.8.1

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1

## 0.8.0

### Minor Changes

- 3c8e63d: Add the universal evidence-envelope module per [D137](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d137-universal-evidence-envelope-as-the-single-protocol-level-attachment-model) (`validateEnvelope`, the atrib-maintained profile registry, the frozen legacy-protocol mapping, opaque rendering) with an opt-in `verifyRecord({ evidenceEnvelopes })` projection; the `anchor_plurality` verifier annotation per [D138](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d138-anchor-plurality-as-the-default-trust-posture); session-checkpoint verification per [D139](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d139-session_checkpoint-event-type-the-session-stream-formalized) (structural validation, freshness tiering, full verification); `evaluateDelegation` with an opt-in verifyRecord delegation block per [D140](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d140-delegation-certificates-principal-keys-certify-ephemeral-run-keys); and the `continuation-packet` profile as the ninth registry entry per [D142](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d142-orchestration-topology-baton-pass-and-join-records-as-attest-conventions). Evidence remains signal-not-block: `verifyRecord().valid` semantics are unchanged.

### Patch Changes

- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0

## 0.7.10

### Patch Changes

- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1

## 0.7.9

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0

## 0.7.8

### Patch Changes

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6

## 0.7.7

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5

## 0.7.6

### Patch Changes

- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4

## 0.7.5

### Patch Changes

- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3

## 0.7.4

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2

## 0.7.3

### Patch Changes

- Updated dependencies [5ee04c5]
  - @atrib/mcp@0.17.1

## 0.7.2

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0

## 0.7.1

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1

## 0.7.0

### Minor Changes

- 114248a: Add opt-in producer archive submission after log proof, pass archive config through the generic MCP wrapper, and expose an HTTP-backed DPoP replay-cache adapter for shared deployment state.

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0

## 0.6.0

### Minor Changes

- 4bec234: Add host-owned OAuth introspection helpers and shared DPoP replay-cache support for MCP/OAuth evidence verification.

## 0.5.2

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1

## 0.5.1

### Patch Changes

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0

## 0.5.0

### Minor Changes

- 24e8160: Promote Pattern 3 handoff verification into the verifier library and agent-facing MCP primitive.

  `@atrib/verify` now accepts packet-derived handoff claims, checks allowed contexts, and preserves missing required records as explicit rejections. `@atrib/verify-mcp` exposes the read-only `atrib-verify` primitive for receiving agents before they link follow-up work through `informed_by`.

### Patch Changes

- d19cb28: Add AP2 counterparty transaction attestation support.

  `@atrib/mcp` now exposes `signTransactionAttestation()` so AP2 counterparties can sign the finalized atrib transaction bytes. `@atrib/verify` now counts distinct verified signer keys for transaction cross-attestation, so duplicate signer entries cannot satisfy the two-party requirement.

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
  - @atrib/mcp@0.14.0

## Unreleased

### Patch Changes

- Accept official Verifiable Intent checkout payloads that carry purchased products under `cart.items[].sku`, and evaluate `mandate.payment.reference` against the existing checkout-payment binding check.
- Count distinct valid signer keys for transaction `cross_attestation.signers_valid`. Duplicate signer entries no longer satisfy the two-party minimum.

## 0.4.0

### Minor Changes

- 9ae04bf: Add typed AP2 / Verifiable Intent mandate constraint evaluation to verifier evidence results.
- ad3c179: Add async AP2 / Verifiable Intent SD-JWT conformance checks to `@atrib/verify`.

  `verifyAp2ViEvidenceAsync()` now verifies VI credentials with OpenWallet `sd-jwt-js`, reports per-credential `sdJwtConformance`, and supports require, best-effort, and off policies. The AP2 integration test now exercises the async verifier path across package exports.

### Patch Changes

- Updated dependencies [24c4331]
  - @atrib/mcp@0.13.0

## 0.3.7

### Patch Changes

- 01c91cd: Add optional reference status metadata to graph nodes and edges so clients can distinguish external references from missing references.
- Updated dependencies [ee37209]
  - @atrib/mcp@0.12.0

## 0.3.6

### Patch Changes

- Updated dependencies [7658b17]
  - @atrib/mcp@0.11.1

## 0.3.5

### Patch Changes

- Updated dependencies [b263d91]
  - @atrib/mcp@0.11.0

## 0.3.4

### Patch Changes

- Updated dependencies [847852f]
  - @atrib/mcp@0.10.0

## 0.3.3

### Patch Changes

- Updated dependencies [64f3c86]
  - @atrib/mcp@0.9.1

## 0.3.2

### Patch Changes

- Updated dependencies [df7b3d3]
  - @atrib/mcp@0.9.0

## 0.3.1

### Patch Changes

- Updated dependencies [ec688d0]
  - @atrib/mcp@0.8.0

## 0.3.0

### Minor Changes

- b89d7b8: Upgrade major versions of four core deps: `@noble/ed25519` 2 → 3,
  `@noble/hashes` 1 → 2 (where applicable), `canonicalize` 2 → 3, and
  `@opentelemetry/sdk-trace-base` 1 → 2 (peer dep on `@atrib/openinference`).

  atrib's own public APIs are unchanged, and signing-output, hash-output, and
  JCS-canonicalization-output remain byte-identical — verified by the signing
  corpus (spec [§1.4](../atrib-spec.md#14-signing-and-verification)) and the Wycheproof Ed25519 test vectors.

  The single user-visible break is `@atrib/openinference`'s peer dep: consumers
  of that package must now use `@opentelemetry/sdk-trace-base@^2.7.1` (instead
  of `^1.27.0`). The OTel SDK v2 also replaced `provider.addSpanProcessor(p)`
  with the `new BasicTracerProvider({ spanProcessors: [p] })` constructor form;
  the adapter and its tests have been migrated accordingly.

  The other deps' major-version changes were API-shape internal:
  `@noble/ed25519` v3 moved sha512 wiring from `etc.sha512Sync` to
  `hashes.sha512` and renamed `utils.randomPrivateKey` to `utils.randomSecretKey`;
  `@noble/hashes` v2 is ESM-only and requires `.js` extensions on import paths;
  `canonicalize` v3 is ESM-only (atrib was already ESM-only). None of these
  shifts touch atrib's exported surface.

### Patch Changes

- Updated dependencies [b89d7b8]
  - @atrib/mcp@0.7.0

## 0.2.6

### Patch Changes

- Updated dependencies [e1f336c]
  - @atrib/mcp@0.6.2

## 0.2.5

### Patch Changes

- Updated dependencies [b16d08b]
- Updated dependencies [b16d08b]
  - @atrib/mcp@0.6.1

## 0.2.4

### Patch Changes

- Updated dependencies [eb46d66]
  - @atrib/mcp@0.6.0

## 0.2.3

### Patch Changes

- Updated dependencies [b06c720]
  - @atrib/mcp@0.5.0

## 0.2.2

### Patch Changes

- Updated dependencies [b22913a]
  - @atrib/mcp@0.4.0

## 0.2.1

### Patch Changes

- Updated dependencies [03fe031]
  - @atrib/mcp@0.3.0

## 0.2.0

### Minor Changes

- 79199ee: Add `args_commitment_form` and `result_commitment_form` posture detection (atrib spec [§8.3](../../atrib-spec.md#83-salted-commitment-posture) / [D045](../../DECISIONS.md#d045-privacy-postures-normative-spec-section)).

  `@atrib/mcp` `AtribRecord` type gains optional `args_salt` and `result_salt` fields. These were already MAY fields per spec [§1.2.1](../../atrib-spec.md#121-field-definitions) (lines 293-294 of `atrib-spec.md`) but had not been surfaced in the TypeScript type. JCS-canonical sort positions: `args_salt` between `annotates` and `chain_root` (a-n < a-r < c); `result_salt` between `provenance_token` and `revises` (p < r-e-s < r-e-v). Backward-compatible (absence preserves default posture).

  `@atrib/verify` `PostureAnnotation` gains `args_commitment_form` and `result_commitment_form` fields (`'plain-sha256' | 'salted-sha256'`). Detection is structural per [§8.3](../../atrib-spec.md#83-salted-commitment-posture): presence of `args_salt` / `result_salt` ⇒ `salted-sha256`; absence ⇒ `plain-sha256`. The [§8.3](../../atrib-spec.md#83-salted-commitment-posture) `hmac-sha256` variant is signaled out-of-band and is not structurally detectable.

  5 new tests added; verify package now at 247 passing.

  Implements the args/result commitment-posture half of the [§8.3](../../atrib-spec.md#83-salted-commitment-posture) surface. The `tool_name_form` ([§8.2](../../atrib-spec.md#82-opaque-name-posture)) surface remains blocked on a [§1.2.1](../../atrib-spec.md#121-field-definitions) spec extension to add `tool_name` as a MAY field.

- 98c6ff9: Add `capability_check` per-record annotation ([D051](../../DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes) / atrib spec [§6.7](../../atrib-spec.md#67-capability-declarations)).

  `verifyRecord(record, options)` now accepts `options.identityClaim` and surfaces a `capability_check: { envelope, in_envelope, mismatches, unresolvable }` field on the result. The verifier checks the record against the envelope's `event_types` allowlist and `expires_at` cutoff. Constraints that depend on data not on the standard record shape (`tool_names` against `tool_call`) or out-of-band protocol-event data (`max_amount`, `counterparties` against `transaction`) flag `unresolvable: true` rather than passing or failing silently, per spec [§6.7.2](../../atrib-spec.md#672-verifier-semantics).

  Per spec [§6.7.3](../../atrib-spec.md#673-out-of-envelope-is-a-signal-not-invalidation) out-of-envelope is a signal, not invalidation: mismatches do not flip `valid` to false. Callers decide policy.

  The caller is responsible for fetching the active capability envelope at the record's timestamp (typically via `@atrib/directory`'s `lookup()` or a cached equivalent). `@atrib/verify` intentionally has no `@atrib/directory` dependency, the new `ResolvedIdentityClaim` interface is structurally compatible with `@atrib/directory`'s `IdentityClaim`, so callers can pass either the directory's response or a hand-rolled cache entry.

  New exports: `CapabilityEnvelope`, `CapabilityCheckAnnotation`, `ResolvedIdentityClaim`, `VerifyRecordOptions.identityClaim`.

- 8abcb67: [D052](../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records) / [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records): cross-attestation type + verifier surface.

  `@atrib/mcp` `AtribRecord` type gains optional `signers?: SignerEntry[]` field for transaction records per spec [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records). New `canonicalCrossAttestationInput(record)` helper exported alongside `canonicalRecord` / `canonicalSigningInput` produces the JCS form with `signers: []` and the top-level `signature` field omitted, the bytes every signer in `signers[]` covers per [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records).

  `@atrib/verify` `verifyRecord()` now surfaces `cross_attestation: { signers_count, signers_valid, missing }` on transaction records (`event_type = transaction`). Verifies each signer's Ed25519 signature against the cross-attestation canonical bytes; flags `missing: true` when below the [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records) normative minimum of 2 verified signers. Per [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records) missing is a SIGNAL, not invalidation: the underlying signature path keeps the record cryptographically valid. Legacy single-signer transaction records (no `signers[]`, top-level `signature` only) surface as `signers_count: 0, missing: true`.

  The verifier's top-level signature check is skipped for transaction records that carry a populated `signers[]` array per [§1.2.1](../../atrib-spec.md#121-field-definitions)'s "signature is OPTIONAL on transaction records" clause; in those records `signatureOk` is set to `true` and the actual cryptographic validity flows through `cross_attestation.signers_valid`.

  `spec/conformance/1.7.6/` corpus (5 cases) ships alongside: legacy-single-signer, one-signer (below minimum), two-signers-valid (canonical happy path), three-signers (above minimum), tampered-second-signature (count vs valid independence). Reference test at `packages/verify/test/conformance-1.7.6.test.ts`.

  7 new verifier tests + 5 conformance-corpus reference tests added; verify package now at 279 passing tests.

  **Middleware-side signing of multi-signer transaction records is a separable follow-up.** This change implements the verifier; the producer-side counterparty-coordination protocol (how the agent and counterparty exchange signatures over the same canonical bytes) is its own design problem and ships in a separate ADR when payment-protocol integration work begins.

- 3161e59: [D061](../../DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-121): add `tool_name`, `args_hash`, `result_hash` to the [§1.2.1](../../atrib-spec.md#121-field-definitions) canonical record schema.

  Closes the spec gap where [§8.2](../../atrib-spec.md#82-opaque-name-posture) (opaque-name posture) and [§8.3](../../atrib-spec.md#83-salted-commitment-posture) (salted-commitment posture) referenced record fields that had never been added to the [§1.2](../../atrib-spec.md#12-the-attribution-record) canonical shape. Verifier surfaces for both postures now have structural inputs to detect against.

  `@atrib/mcp` `AtribRecord` type gains three optional fields with documented JCS-canonical sort positions:
  - `tool_name?`, last in current schema (`t-o-...` after `t-i-...`)
  - `args_hash?`, between `annotates` and `args_salt`
  - `result_hash?`, between `provenance_token` and `result_salt`

  All three default to absence (preserving the [§8.1](../../atrib-spec.md#81-default-posture) default posture). Backward-compatible: existing records continue to verify identically.

  `@atrib/verify` `PostureAnnotation` gains `tool_name_form: 'hashed' | 'plain' | null`. Detection per the [D061](../../DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-121) fix to [§8.2](../../atrib-spec.md#82-opaque-name-posture)'s regex ambiguity:
  - `'hashed'` when value matches `^sha256:[0-9a-f]{64}$` (unambiguous)
  - `'plain'` for any other present value (verbatim and opaque-label NOT structurally distinguishable; both surface as plain)
  - `null` when the field is absent

  5 new verifier tests + 4 conformance-corpus reference tests added; verify package now at 267 passing tests. New `spec/conformance/8.2/` corpus (4 cases) ships alongside.

  [§8.2](../../atrib-spec.md#82-opaque-name-posture) prose updated to acknowledge the regex ambiguity. [§8.3](../../atrib-spec.md#83-salted-commitment-posture) prose clarifies that `args_hash` / `result_hash` are [§1.2.1](../../atrib-spec.md#121-field-definitions) MAY fields. [§1.2.1](../../atrib-spec.md#121-field-definitions) standard-shape example record + field table extended with all three fields.

  Middleware-side opt-in (config-gated emission of the new fields) is a separate follow-up; this change is verifier-only and spec-only and does not change the bytes any existing record produces.

### Patch Changes

- Updated dependencies [79199ee]
- Updated dependencies [8abcb67]
- Updated dependencies [3161e59]
- Updated dependencies [a3d24f9]
- Updated dependencies [d7c806c]
  - @atrib/mcp@0.2.0

## 0.1.2

### Patch Changes

- edf710f: Refine package descriptions for accuracy and consistency.
  - `@atrib/cli`: previous description listed macOS Keychain as if required (it's an optional backend; CLI works on any platform via `--key-file`) and singled out "publish identity claims" as the headline (one of several capabilities). New description: "Key management, identity-claim publishing, and revocation."
  - `@atrib/directory`: dropped "AKD-backed" (implementation detail) from the headline; replaced with "with cryptographic proofs" which captures the value proposition without leaking the implementation choice into the package summary. Also disambiguated "spec [§6](../../atrib-spec.md#6-key-directory)" to "atrib spec [§6](../../atrib-spec.md#6-key-directory)" since the npm package page strips surrounding context.
  - `@atrib/verify`: removed awkward double-"re-" stutter ("re-derivation" + "re-calculation"); replaced with "Independent" which carries the verifier semantic without the verb-stacking. Also disambiguated "[§4.6](../../atrib-spec.md#46-the-calculation-algorithm)" to "atrib spec [§4.6](../../atrib-spec.md#46-the-calculation-algorithm)".

## 0.1.1

### Patch Changes

- 5809fc2: Refresh package descriptions and READMEs for npm consistency.
  - All 6 descriptions now follow the consistent shape `<noun> for atrib. <specific value>.`
  - Removed em dashes per the writing rules
  - `@atrib/mcp-wrap` description no longer mentions an arbitrary "~30 MCPs" cap (it works for any MCP)
  - Lowercased "atrib" to "atrib" across author + description fields per the brand convention
  - Wrote READMEs for `@atrib/cli` and `@atrib/directory` (previously had none)
  - Rewrote 115 broken relative links across mcp/agent/verify READMEs to absolute github URLs that auto-heal at public-flip
  - Stripped temporary `repository` field from package.jsons (404s while repo is private; restored at public-flip)

- Updated dependencies [5809fc2]
  - @atrib/mcp@0.1.2
