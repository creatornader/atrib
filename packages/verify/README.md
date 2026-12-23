# `@atrib/verify`

**Independent verification for atrib's verifiable action layer. Checks signed records, evidence blocks, handoff packets, and settlement documents. Re-runs the [payments profile §8](https://github.com/creatornader/atrib/blob/main/docs/payments-profile.md#8-the-calculation-algorithm) calculation algorithm (relocated from [spec §4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm) per [D147](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core)) locally and checks the result against what a recommendation document claims. Verification uses caller-pinned keys and policy rather than an intermediary's verdict.**

This is the **verifier half** of the atrib protocol, used by merchants closing
transactions, auditors checking agent activity, teams accepting handoffs,
policy systems reviewing high-impact actions, regulators querying historical
state, and any party that needs to validate atrib data independently. The agent
and tool servers produce signed attribution records. The Merkle log stores
commitments to them. This package answers the questions a verifier can decide
from supplied evidence: _does the distribution recompute, did the claimed key
sign these bytes, is the body consistent with its commitment, and which
independent evidence corroborates the claim?_ It does not infer that a signed
claim is true merely because its signature and hash verify.

## Install

```bash
pnpm add @atrib/verify
```

Verify a local build with `pnpm --filter @atrib/verify test`.

Build workspace dependencies before package-local tests: run
`pnpm --filter @atrib/mcp build` and `pnpm --filter @atrib/verify build`.
The package entry points resolve built files. Root test orchestration already
runs the required builds.

## Source-bound statement reception

`verifyEvidenceSet` evaluates complete signed records, private openings and
exact artifact bytes under a supplied policy and evaluation time. Its
[contract](../../docs/source-bound-evidence.md) separates record/body integrity,
source, binding, authority, effect, coverage and publication. It leaves generic
`verifyRecord.valid` unchanged and never changes application acceptance.

Publication uses the existing anchor verifier with caller-pinned log keys.
Absent proofs remain `unresolved / not_submitted`. Invalid supplied proofs are
`rejected / dependency_invalid` without aborting other statement checks.

Supplying openings discloses their nonce and private parameters to the receiver.
Signing does not set retention or disclosure policy. Middleware public-log
submission remains enabled by default. A public binary log entry exposes the
record hash, signer, context, timestamp and event byte. Configured log-to-graph
fanout forwards the full signed record, which the graph can archive. Optional
record-body archive submission and local mirror storage are separate. The mirror
can contain raw tool arguments and results in `_local`.

```typescript
import { verifyEvidenceSet } from '@atrib/verify'

const result = await verifyEvidenceSet({
  records,
  openings: new Map(openingEntries),
  artifacts: new Map(artifactByteEntries),
  policy,
  evaluation: { purpose: 'historical', evaluated_at, dispatch_record },
  requestHash,
  sourceVerifiers,
})
```

Each exact source method URI selects an `EvidenceSourceVerifier`. Its `verify`
method receives copied record/body data, hash-checked artifact bytes and the
policy's pinned source keys. A supported result returns one normalized
`facts.claim` derived from authenticated artifacts, plus the supporting hashes.
The receiver compares this claim with the complete opening except nonce/basis.
The claim includes effect payload hash, object, version and state, or coverage
surface/window/expected/captured sets. `facts.authority` authenticates the sorted
authority record references. Coverage requires an authenticated observation
`cursor` and the method's `compareCursors` function. Methods that use native
hashes return `native_event_hash` and `native_events` for the exact membership join.
`singleDestinationPerDelivery` declares the method's native multiplicity rule.
The adapter must verify its artifact format and native authentication before
returning support. Supplied assertions cannot serve as their own proof.
The synthetic corpus adapter ships only in tests.

Adapters receive the receiver's fixed `evaluatedAt` time. They must use it for
time checks rather than consult the machine clock.

Current-purpose authority is a pre-dispatch conclusion. Its
`no_dispatch_observed` reason means no source-supported dispatch was supplied.
It does not establish that no action ran. Consumers must inspect every statement
and its missing-source or rejected-source facts before choosing the next action.
Historical reception names one supported dispatch explicitly.

Standard dimension states use bare values such as `supported` and `unresolved`.
These values describe this result format, not source identities. Evidence type
and method URIs identify contracts and namespaces. Source-native scoped IDs
retain their namespace/id pair. Consumers should map dimension states separately
from URI and scoped-ID values; neither spelling establishes source trust.

Core reason codes such as `source_untrusted` use bare strings. Adapters may
return namespaced diagnostic URIs, such as a method-specific signature failure.
Preserve those complete values when mapping them to labels. A URI names the
diagnostic contract; it does not make the source more trusted than a bare code.

The receiver performs no fetching. Unknown methods, missing artifacts and
freshness failures remain unresolved. It checks at most 32 dependency hops,
256 references and 16 MiB of dependency bytes per traversal, with a 1 MiB
artifact limit. Limit failures report `resource_limit`. Invalid evaluation
objects are rejected at the API boundary. Only supplied publication proofs
verified against explicitly pinned log keys can support publication.

Direct API input must contain JSON records, openings and policy. Before cloning,
preflight omits any opening deeper than 64 levels. Its record's body integrity
stays `unresolved / resource_limit`; other statements retain their facts. The
omitted subtree is not inspected beyond that depth or counted toward remaining
node/string budgets. Preflight rejects detected cycles and non-JSON objects with
`TypeError`. It rejects more than 4,096 records/openings/artifacts, 100,000 visited
JSON nodes, 64 MiB of visited strings plus artifact bytes, or excessive depth
outside openings with `RangeError('resource_limit')`. These API errors produce no
verdict. Invalid shared evaluation configuration also produces no verdict because
statement checks require one valid evaluation time. Dependency limits within
admitted input remain unresolved dimensions with a named reason.

## Quick start

```typescript
import { AtribVerifier } from '@atrib/verify'

const verifier = new AtribVerifier({
  merchantKey: process.env.ATRIB_MERCHANT_KEY, // optional, base64url Ed25519 seed
  graphEndpoint: 'https://graph.atrib.dev/v1', // defaults to atrib.dev endpoints
  logEndpoint: 'https://log.atrib.dev/v1',
})

// recommendationDoc is a §4.7 settlement RecommendationDocument produced by a
// calculator or merchant (signed distribution over record hashes).
const result = await verifier.verify(recommendationDoc)
// {
//   valid: true,
//   signatureOk: true,
//   calcMatch: true,
//   distribution: { 'sha256:...': 0.4, 'sha256:...': 0.6 },
//   warnings: [],
//   graph_node_count: 7,
// }
```

`valid === true` means **both** the document's Ed25519 signature verified against the calculator's published key **and** the local recalculation produced the same distribution within `1e-9`. Either failing flips `valid` to `false` and the specific failure is reported in `signatureOk` / `calcMatch` / `warnings` so you know exactly what went wrong.

## What `verify()` actually does (per spec [§5.5.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#552-verifying-a-settlement-recommendation))

1. **Resolves the calculator's public key** from `recommendationDoc.calculated_by`. For the well-known `resolve.atrib.dev` service, the key is fetched from the `/pubkey` endpoint. For other calculators, the merchant supplies the key out-of-band.
2. **Verifies the Ed25519 signature** over the JCS-canonicalized recommendation document (excluding the `signature` field).
3. **Fetches the attribution graph** at `recommendationDoc.graph_tree_size` from the configured graph endpoint. Pinning to a specific tree size makes the verification reproducible; the graph is fixed, not "live."
4. **Fetches the session policy record** referenced by `policy_record_id`, or uses the spec [§4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#43-the-default-policy) default policy if `policy_record_id === 'default'`.
5. **Re-runs `calculate(graph, policy, sessionPolicyRecord)`** locally; a pure function with no network calls and no randomness.
6. **Compares distributions** using `distributionsMatch()` (within `1e-9` per recipient, accounting for floating-point drift across implementations).

The key invariant per spec [§4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm): any party with the same graph and the same policy MUST get the same distribution. If they don't, either the calculator cheated, the document was tampered with, or one party has a buggy implementation. Either way the merchant should not pay against this document.

## Post-hoc calculation ([§5.5.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#553-post-hoc-calculation-no-agent-sdk))

If the agent that drove the session was not atrib-aware (no `@atrib/agent` middleware), the merchant can still produce a signed recommendation after the fact, as long as the tools were attributed:

```typescript
const recommendation = await verifier.calculate({
  context_id: 'sess_abc123...',
  policy: 'default', // or a full PolicyDocument
  signWith: 'merchant', // signs with merchantKey if present
})
// → fully-shaped RecommendationDocument, ready to settle against
```

Per the [§5.8](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#58-degradation-contract) degradation contract, this never throws on a missing key; if `signWith === 'merchant'` but `merchantKey` is unset, the document is returned **unsigned** with a warning rather than crashing the merchant pipeline.

## API reference

Payment-specific APIs now also ship at `@atrib/verify/payments`:
`verifySettlementRecommendation`, `calculate`, `verifyAp2ViEvidence`,
`verifyAp2ViEvidenceAsync`, and structural MPP receipt inspection helpers
(`inspectMppReceipt`, `inspectMppHttpReceiptHeader`, and
`inspectMppMcpResult`). MPP inspection is declared evidence only. It does not
verify a payment method or settlement rail. Root exports remain during the
deprecation cycle.

Nostr and Buzz event evidence APIs ship at the package root:
`deriveNostrEventId`, `verifyNostrEvent`, `verifyBuzzOwnerAttestation`, and
`verifyBuzzEvent`. The Buzz verifier checks the event and optional NIP-OA
owner authorization. It does not infer community admission, relay retention,
audit inclusion, or runtime execution from a valid event.

Checkpoint witness acquisition also ships at the package root:
`fetchCheckpointWitnessThreshold()`. The caller pins the log name, log key,
checkpoint URL, and each witness name, key, and endpoint:

```typescript
import { fetchCheckpointWitnessThreshold } from '@atrib/verify'

const result = await fetchCheckpointWitnessThreshold({
  log: {
    name: 'log.atrib.dev/v1',
    publicKey: pinnedLogKey,
    checkpointUrl: 'https://log.atrib.dev/v1/checkpoint',
  },
  witnesses: [
    {
      name: 'witness.example.org',
      publicKey: pinnedWitnessKey,
      baseUrl: 'https://witness.example.org',
    },
  ],
  requiredWitnesses: 1,
})

if (!result.threshold.thresholdMet) {
  throw new Error(JSON.stringify(result.witnesses))
}
```

The helper fetches cosignatures from the pinned witness endpoints, verifies
them locally, and reports transport and verification results separately for
each endpoint. It constructs a fresh note from the verified operator signature
and endpoint-returned cosignatures. A witness-looking line delivered only by
the log does not count. Responses are bounded to 16 KiB and requests time out
after 10 seconds by default. Callers can override both limits.

Use `fetchWitnessCosignaturesForCheckpoint()` when a proof bundle already
contains the exact checkpoint that must be witnessed. `resolveIdentity()` uses
that path when `trustedWitnessEndpoints` is supplied, so a newer log
checkpoint cannot replace the checkpoint that covers the selected directory
anchor.

`verifyWitnessRetirement()` verifies an
`atrib.witness-retirement.v1` artifact against the public key named inside it.
A valid artifact is revocation input for caller-owned trust policy. The caller
must remove that key and epoch from its accepted witness set. Verification of
the artifact alone does not mutate policy.

### `new AtribVerifier(options)`

| Field             | Type     | Default                        | Description                                                                                                                  |
| ----------------- | -------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `logEndpoint`     | `string` | `https://log.atrib.dev/v1`     | The Merkle log to fetch checkpoints and proofs from.                                                                         |
| `graphEndpoint`   | `string` | `https://graph.atrib.dev/v1`   | The graph query endpoint (spec [§3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#3-graph-query-interface)). |
| `resolveEndpoint` | `string` | `https://resolve.atrib.dev/v1` | Reserved for v2 remote calculation.                                                                                          |
| `merchantKey`     | `string` | unset                          | Base64url Ed25519 32-byte seed. Optional. `verify()` works without it.                                                       |

### `verify(doc, options): Promise<VerificationResult>`

Independently re-runs the [§4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm) calculation and verifies the document signature. Always returns a result object; never throws. Inspect `valid`, `signatureOk`, `calcMatch`, and `warnings` to understand the outcome.

This method operates on `RecommendationDocument` shapes (settlement-recommendation flow per spec [§5.5.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#552-verify)). When the caller supplies `ap2ViEvidence`, the verifier attaches the async AP2 / VI result as `ap2_vi_evidence`. That block is tiered and does not change the base recommendation signature or calculation checks. For verifying individual `AtribRecord`s, see `verifyRecord` below.

### `verifyRecord(record, options): Promise<RecordVerificationResult>`

Per-record verification. Verifies a single signed record's Ed25519 signature and surfaces per-record annotations defined by spec sections [§1.2.5](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#125-informed_by) ([D041](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type)), [§1.2.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#126-provenance_token) ([D044](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring)), [§6.7](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#67-capability-declarations) ([D051](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes)), and [§8.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#84-coarsened-timing-posture) ([D045](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d045-privacy-postures-normative-spec-section)).

```typescript
import { verifyRecord } from '@atrib/verify'

const result = await verifyRecord(record, {
  upstreamCandidate, // optional, for provenance_token resolution
  informedByCandidates: [], // optional, for informed_by[] resolution
  identityClaim, // optional, for capability_check (caller does directory lookup)
  resolvedFacts, // optional, caller-resolved facts for capability_check
  authorizationEvidence, // optional, OAuth/MCP, AAuth, or x401 evidence blocks
  ap2ViEvidence, // optional, transaction-only AP2 / VI evidence bundle
  ap2ViEvidenceOptions, // optional, passed to verifyAp2ViEvidenceAsync()
  trustedCreatorKeys, // optional, trusted transaction signer keys
  delegationCertificates, // optional, certificates for the §1.11 walk
  delegationTrustedTimeMs: Date.now(), // host/verifier clock for expiry
  delegationScopeFacts, // optional amount, counterparty, and usage facts
  proofBundle, // optional, post-signing anchor proofs for this record
  anchorTrust, // required with proofBundle; caller-owned anchor trust policy
})
// result: {
//   valid: boolean
//   signatureOk: boolean
//   posture: { timestamp_granularity, timestamp_consistent, timestamp_granularity_explicit }
//   provenance?:              { token, upstream_record_hash, upstream_resolved }
//   informed_by_resolution?:  { resolved: string[], dangling: string[] }
//   capability_check?:        { envelope, in_envelope, mismatches, unresolvable }
//   evidence?:                EvidenceVerificationBlock[]
//   ap2_vi_evidence?:         Ap2ViEvidenceVerification
//   cross_attestation?:       CrossAttestationAnnotation
//   delegation?:              DelegationOutcome
//   anchor_plurality?:        AnchorPluralityVerdict
//   warnings: string[]
// }
```

**Implemented per-record annotations:**

- `provenance`: `{ token, upstream_record_hash, upstream_resolved }` per session-genesis record carrying `provenance_token` ([D044](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring) / [§1.2.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#126-provenance_token)). The 16-byte token truncation is irreversible: `upstream_record_hash` populates only when the caller supplies a candidate whose canonical-form SHA-256[:16] matches the token.
- `informed_by_resolution`: `{ resolved: string[], dangling: string[] }` per record carrying `informed_by` ([D041](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type) / [§1.2.5](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#125-informed_by)). Dangling references are flagged but do not fail verification: they signal "the verifier has not seen upstream context," not "the record is invalid."
- `posture`: `{ timestamp_granularity, timestamp_consistent, timestamp_granularity_explicit, args_commitment_form, result_commitment_form, tool_name_form }` ([D045](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d045-privacy-postures-normative-spec-section) / [D061](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-§121) / [§8.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#82-opaque-name-posture) / [§8.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#83-salted-commitment-posture) / [§8.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#84-coarsened-timing-posture)). Always populated. Surfaces (a) the declared timing granularity, whether the timestamp value structurally matches the spec's trailing-zero invariant, and whether the field was explicitly set vs defaulted; (b) the structurally-detected `args_hash` / `result_hash` commitment scheme: `'salted-sha256'` when `args_salt` / `result_salt` is present, `'plain-sha256'` otherwise (the `'hmac-sha256'` variant from [§8.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#83-salted-commitment-posture) is signaled out-of-band and is not structurally detectable); and (c) the [§8.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#82-opaque-name-posture) `tool_name_form`: `'hashed'` when `tool_name` matches `^sha256:[0-9a-f]{64}$`, `'plain'` for any other present value, `null` when the field is absent. Per [D061](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-121) the [§8.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#82-opaque-name-posture) verbatim-vs-opaque distinction is NOT structurally detectable, both surface as `'plain'`.
- `capability_check`: `{ envelope, in_envelope, mismatches, unresolvable }` ([D051](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes) / [§6.7](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#67-capability-declarations)). Populated only when the caller passes a resolved `identityClaim` in options. Checks the record's `event_type` against the envelope's `event_types` allowlist and the record's `timestamp` against `expires_at`. `tool_names`, `max_amount`, and `counterparties` are checked when the caller supplies `resolvedFacts` from the local body or protocol event. Missing facts flag `unresolvable: true` rather than passing silently. Per [§6.7.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#673-out-of-envelope-records) out-of-envelope is a signal, not invalidation: mismatches do not flip `valid` to false. The caller is responsible for fetching the active envelope at the record's timestamp via `@atrib/directory`'s `lookup()` (or a cached equivalent); `@atrib/verify` intentionally has no `@atrib/directory` dependency.
- `cross_attestation`: `{ signers_count, signers_valid, missing }` ([D052](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records) / [§1.7.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#176-cross-attestation-requirement-for-transaction-records)). Populated only on transaction records (`event_type = transaction`). Each entry in `signers[]` is verified against the cross-attestation canonical bytes (JCS form with `signers: []` and the top-level `signature` field omitted, per [§1.7.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#176-cross-attestation-requirement-for-transaction-records)). `signatureOk` requires a valid signer entry whose `creator_key` matches the record's top-level `creator_key`; unrelated counterparty signers do not validate the record on behalf of its creator. `missing: true` when fewer than 2 distinct signer keys verify, atrib's normative minimum. The record itself gets all eight [§1.4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#143-verification-procedure) steps either way. Duplicate entries from one key do not inflate `signers_valid`, and an entry whose key or signature is not in canonical base64url does not verify. Per [§1.7.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#176-cross-attestation-requirement-for-transaction-records) missing is a signal, not invalidation: `valid` stays true if the underlying signature path holds. Agent-side Path 2 fallback records usually surface as `signers_count: 1, missing: true` until a counterparty signs the same bytes. Legacy single-signer transaction records (no `signers[]` array, only top-level `signature`) surface as `signers_count: 0, missing: true` so consumers can flag them while accepting the cryptographic validity.
  - Trusted signer composition ([D149](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d149-cross-attestation-composes-with-a-trust-set-for-sybil-resistance) / [§1.7.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#176-cross-attestation-requirement-for-transaction-records)): pass `trustedCreatorKeys` to `verifyRecord` and the annotation additionally carries `signers_trusted` (distinct verified keys that are in the trust set) and `sybil_suspected` (`signers_valid >= 2` but `signers_trusted < 2`, e.g. two untrusted keys signing the same bytes). `signers_valid` counts verified keys, not trusted ones, so a consumer requiring non-malleable authority MUST gate on the exported `isTrustedCrossAttested(annotation)` (i.e. `signers_trusted >= 2`), not on `signers_valid >= 2` alone. `trust_evaluated` is always present on transaction cross_attestation: `false` is a loud signal that no trust set was supplied and only the trust-blind count was computed, so a consumer gating an action can tell the trust check was skipped. `signers_trusted` / `sybil_suspected` are omitted until a trust set is passed, and, like `missing`, are a signal that never flips `valid`.
- `delegation`: the [§1.11.4 certificate walk](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1114-verifier-walk). Pass `delegationCertificates` and, when available, the context genesis record. Prefer `delegationRevocations: [{ record, log_index }]` over a precomputed key set: `verifyRecord()` checks each revocation signature, record shape, log position, and revoker authorization before deriving `revoked`. `delegationRecordLogIndex` preserves historical views; omitting it computes the current view. Rejected evidence appears under `delegation.revocation_evidence`, not as an accepted revocation. `delegationRevokedKeys` remains available for callers that already maintain a verified registry. Pass `delegationTrustedTimeMs` when the result gates acceptance. Without it, `in_window` uses the signed record timestamp and reports `time_basis: "record_timestamp_claim"` with `time_trusted: false`. Scope checks list absent amount, counterparty, trusted-time, tool, or cost facts under `unverifiable` and set `fully_evaluated: false`; missing facts no longer look like a positive scope evaluation. The result never changes signature validity.
- `anchor_plurality`: the [D138 §2.11 result](../../DECISIONS.md#d138-anchor-plurality-as-the-default-trust-posture). Pass both `proofBundle` and `anchorTrust`. The result reports verified, pending, malformed, and independent anchor counts, plurality and single-anchor tier facts, and cross-log hard-rejection facts. The bundle must commit to the record's canonical hash. A missing paired option, a mismatched bundle, or a hard anchor rejection adds a warning.

- `resolveAttestationCorroboration(options)` / `isCorroborated(result, N)` ([D150](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d150-attestation-is-corroboration-generalized-off-transactions-extension-first) / [§8.7.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#876-attestation-corroboration-extension)): the general form of Layer 5 corroboration, lifted off transactions. An attestation is a separate signed extension-URI record (`https://atrib.dev/v1/extensions/attestation`) in which a signer that is NOT the target's producer vouches for a target record by reference, content `{ attests: 'reliable', target, reason? }` committed via `args_hash`. `resolveAttestationCorroboration` aggregates distinct verified attestors of a target and, reusing the [D149](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d149-cross-attestation-composes-with-a-trust-set-for-sybil-resistance) trust-set model, surfaces `attestors_valid` / `attestors_trusted` / `under_corroborated` / `trust_evaluated`. It counts ONLY `attests: 'reliable'` records (never annotation records) and rejects self-attestation, so recall-tagging cannot masquerade as trust. `isCorroborated(result, N)` (`attestors_trusted >= N`, default 2) is the guarded gate. Signal only: never flips `valid`; the fail-closed requirement lives in `@atrib/action-gate` `requireCorroborated`.
- `evidence`: generic tiered external authorization evidence blocks ([D109](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d109-mcpoauth-authorization-evidence-uses-generic-tiered-evidence-blocks) / [§5.5.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#556-generic-authorization-evidence-blocks)). Populated when the caller passes `authorizationEvidence` or when AP2 / VI evidence is mirrored into the generic shape. Each block has `{ valid, protocol, issuer, subject, scope, attenuation_ok, delegation_ok, constraints, errors, warnings }`. Current authorization adapters are MCP/OAuth, AAuth, and x401. These blocks do not alter `valid`, `signatureOk`, or `capability_check`.
- `ap2_vi_evidence`: the async AP2 / VI verifier result ([D094](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d094-ap2--vi-evidence-attaches-to-verifier-results-as-a-tiered-block) / [§5.5.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#554-ap2--verifiable-intent-evidence-checks)). Populated only when the caller passes `ap2ViEvidence` for a transaction record. It does not alter `valid`, `signatureOk`, or `cross_attestation`; consumers inspect `ap2_vi_evidence.valid` for AP2 authorization evidence.

### `evaluateResultClaim(record, options): ResultClaimEvaluation`

Classifies what the supplied result evidence establishes:

```typescript
import { evaluateResultClaim } from '@atrib/verify'

const result = evaluateResultClaim(record, {
  result: disclosedResult,
  corroborations: [{ signer_key: toolKey, result_hash: record.result_hash!, verified: true }],
  trusted_signer_keys: new Set([toolKey]),
  min_corroborations: 1,
})
```

`status` is one of:

- `uncommitted`;
- `committed_only`;
- `evidence_inconsistent`;
- `body_consistent_uncorroborated`; or
- `corroborated`.

The helper deduplicates trusted verified corroborators by signer key. Every
result carries `truth_established: false`. A signature proves who committed to
bytes. Body replay proves those bytes match the commitment. Independent
signers can corroborate the same bytes. None of those checks proves an
arbitrary real-world claim.

### `verifyHandoffClaims(claims, options): Promise<HandoffVerificationResult>`

Verifier-side Pattern 3 handoff acceptance. Use this when one agent receives another agent's `record_hash` claim and needs to verify the supplied record, private body material, and proof before signing its own `informed_by` follow-up.

```typescript
import { handoffClaimsFromEvidencePacket, verifyHandoffClaims } from '@atrib/verify'

const claims = handoffClaimsFromEvidencePacket({
  required_record_hashes: [record_hash],
  records: [
    {
      record_hash,
      record,
      proof,
      _local: { content: body },
    },
  ],
})

const handoff = await verifyHandoffClaims(claims, {
  trusted_creator_keys: [agentAPublicKey],
  allowed_context_ids: [expectedContextId],
  require_body: true,
  require_body_commitment: true,
  require_log_inclusion: true,
  log_public_key: logPublicKey,
  max_age_ms: 60_000,
})

if (handoff.all_accepted) {
  const informedBy = handoff.accepted_record_hashes
  // Sign the receiving agent's next record with informed_by: informedBy.
}
```

Checks performed:

- Record hash binding: supplied record hash must equal the claimed `record_hash`.
- Signature: `verifyRecord()` must accept the signed record.
- Trust set: `creator_key` must be in `trusted_creator_keys` when supplied.
- Context policy: `context_id` must be in `allowed_context_ids` when supplied.
- Freshness: record timestamp must be within `max_age_ms` when supplied.
- Body commitments: supplied `body`, `args`, or `result` must match `args_hash` / `result_hash` when required.
- Log proof: supplied proof must bind to the serialized log entry for that record, verify the inclusion path, and verify the C2SP checkpoint signature when `log_public_key` is supplied. The checkpoint may carry several signature lines, such as witness cosignatures; one of them must be from that key.

`handoffClaimsFromEvidencePacket()` accepts parsed [D062](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d062-local-mirror-sidecar--two-tier-private-local--public-canonical-persistence) local mirror envelopes, private continuation packets, or arrays of evidence entries. It preserves missing required hashes as verifier rejections. The helper never fetches private material. Callers provide records, body material, and proof bundles from a local mirror, private handoff packet, Record Body Archive Layer, log lookup, or another channel. Rejected claims carry named reasons such as `wrong_signer`, `wrong_context`, `stale`, `body_hash_mismatch`, and `proof_invalid`.

The library helper backs the `@atrib/verify-mcp` `atrib-verify` primitive promoted by [D106](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d106-verify-is-promoted-to-cognitive-primitive-7). The MCP wrapper handles agent-facing use; this package remains the verifier library.

### `verifyOAuthAuthorizationEvidence(evidence): Promise<OAuthAuthorizationEvidenceVerification>`

Verifier-side OAuth / MCP authorization evidence checking. This runs outside the record signature path and does not fetch tokens, mint credentials, call token-introspection endpoints, or contact authorization servers. Callers supply a compact access-token JWT plus trusted JWKS, caller-verified claims, or a caller-supplied OAuth token-introspection response from a path they control. Hosts that want a library helper for the live step can call `introspectOAuthToken()` first, then pass its result into `verifyRecord()`.

```typescript
import { verifyRecord } from '@atrib/verify'

const result = await verifyRecord(record, {
  authorizationEvidence: [
    {
      protocol: 'mcp_oauth',
      accessTokenJwt,
      jwks: [issuerJwk],
      issuer: 'https://auth.example',
      audience: 'https://mcp.example/mcp',
      protectedResourceMetadata: {
        resource: 'https://mcp.example/mcp',
        authorization_servers: ['https://auth.example'],
      },
      requiredScopes: ['files:read'],
      expectedClientId: 'https://client.example/client.json',
    },
  ],
})
```

For opaque access tokens, keep live network policy at the host boundary:

```typescript
import {
  introspectOAuthToken,
  oauthEvidenceFromIntrospectionResult,
  verifyRecord,
} from '@atrib/verify'

const introspection = await introspectOAuthToken({
  endpoint: 'https://auth.example/oauth/introspect',
  token: opaqueAccessToken,
  clientAuthentication: {
    method: 'basic',
    clientId: process.env.OAUTH_CLIENT_ID ?? '',
    clientSecret: process.env.OAUTH_CLIENT_SECRET ?? '',
  },
  expectedIssuer: 'https://auth.example',
  expectedAudience: 'https://mcp.example/mcp',
})

const result = await verifyRecord(record, {
  authorizationEvidence: [
    oauthEvidenceFromIntrospectionResult(introspection, {
      protocol: 'mcp_oauth',
      requiredScopes: ['files:read'],
    }),
  ],
})
```

Checks performed when evidence is present:

- JWT signature, `iss`, `aud`, `exp`, `nbf`, and clock-skew checks when `accessTokenJwt` and `jwks` are supplied.
- MCP protected-resource binding through `aud`, token `resource`, and protected-resource metadata.
- Required OAuth scopes from `scope` or `scp`.
- Optional RFC 9396-style `authorization_details` constraints by `type`, `actions`, and `locations`.
- Optional `client_id`, subject, actor subject, and `cnf.jkt` checks.
- Optional DPoP proof checks for `htm`, `htu`, `ath`, `jti`, `iat`, nonce when supplied, and `cnf.jkt` binding.

The default signature policy is `require`. Missing trusted keys or unverified decoded claims make the evidence block invalid. Use `signaturePolicy: "best-effort"` only for advisory triage. DPoP replay state stays caller-owned: pass `seenJtis` for one-process checks, `MemoryDpopReplayCache` for one-process services, or `createFetchDpopReplayCache()` when a deployment exposes a shared atomic replay-cache endpoint. A Cloudflare Worker and Durable Object reference for the HTTP replay-cache endpoint and host-owned introspection proxy lives at [`packages/integration/examples/cloudflare-agents/oauth-evidence-infra/`](https://github.com/creatornader/atrib/blob/main/packages/integration/examples/cloudflare-agents/oauth-evidence-infra/).

```typescript
import { createFetchDpopReplayCache, verifyRecord } from '@atrib/verify'

const dpopReplayCache = createFetchDpopReplayCache({
  endpoint: 'https://replay-cache.example.com/v1/dpop/check',
  headers: { Authorization: `Bearer ${process.env.REPLAY_CACHE_TOKEN}` },
})

const result = await verifyRecord(record, {
  authorizationEvidence: [
    {
      protocol: 'mcp_oauth',
      claims,
      claimsVerified: true,
      dpopProof,
      dpopReplayCache,
    },
  ],
})
```

The shared endpoint must atomically remember the posted key until `expires_at_seconds` and return `{ "accepted": true }` for a new proof or `{ "accepted": false }` for replay. The storage backend can be Redis, Durable Objects, Postgres, or another compare-and-set primitive owned by the host.

Producer-side MCP capture lives in `@atrib/mcp` behind the opt-in `authorizationEvidence` option. The producer writes evidence into the local-only sidecar without storing raw bearer tokens by default. Verifiers can pass that sidecar's `authorizationEvidence` and `resolvedFacts` to `verifyRecord()`.

### `verifyX401AuthorizationEvidence(evidence): X401AuthorizationEvidenceVerification`

Verifier-side x401 proof evidence checking. This runs outside the record signature path and does not verify OpenID4VP credentials, fetch remote credential results, call issuers, exchange OAuth tokens, or mint verification tokens. Callers supply decoded x401 objects or base64url JSON header values, then pass `resultVerified: true` or `tokenVerified: true` only after their own credential or token verifier accepts the result.

```typescript
import { encodeX401HeaderObject, verifyRecord } from '@atrib/verify'

const result = await verifyRecord(record, {
  authorizationEvidence: [
    {
      protocol: 'x401',
      x401: {
        headers: {
          'PROOF-REQUEST': encodeX401HeaderObject(proofRequest),
          'PROOF-RESPONSE': encodeX401HeaderObject(resultArtifact),
        },
        resultVerified: true,
        expectedRequestId: 'proof-template-financial-customer-v1',
        expectedAgentId: 'did:web:agent.example',
        expectedAgentOrigin: 'https://agent.example/origin',
        agentOrigin: 'https://agent.example/origin',
        agentOriginVerified: true,
        issuerTrustVerified: true,
        issuerTrustRootType: 'proof-trust-list',
        issuerTrustRootRef: 'https://trust.example/x401.json',
        proofPaymentBindingVerified: true,
        proofPaymentBindingRef: 'ap2-receipt:checkout-123',
        requiredSatisfiedRequirements: ['kyc:basic'],
      },
    },
  ],
})
```

Checks performed when evidence is present:

- x401 envelope, version, `credential_requirements.digital.requests[]`, and the OAuth token endpoint when the optional `oauth` member is present.
- Request id and result-artifact binding when both are present.
- Visible OpenID4VP nonce from the credential request.
- Result artifact or x401 token object shape.
- Optional agent id, credential protocol, and satisfied requirement ids.
- Optional caller-owned agent-origin, issuer-trust, and proof-payment binding verifier facts.
- `PROOF-RESULT` error objects.
- Payment separation: x401 `payment` hints are reported as informational and do not satisfy x402, MPP, AP2, ACP, or UCP.

The default verification policy is `require`. A decoded proof response without `resultVerified: true` or `tokenVerified: true` is invalid, because parsing a header is not credential verification. Use `verificationPolicy: "best-effort"` for advisory review or `"off"` when another layer has already enforced the requirement. Optional agent-origin, issuer-trust, and proof-payment binding fields record caller-owned verifier outcomes. Explicit `false` values fail the evidence block. References are hashed in public details. Older draft names such as `PROOF-REQUIRED`, `PROOF-PRESENTATION`, and `presentation_requirements` are accepted with warnings by default; set `allowLegacyHeaders: false` or `allowLegacyFields: false` to reject them.

The returned `details` object is safe for archive projection and Explorer rendering by default. It exposes proof request, response, and result hashes, `proof_gate` status, `payment_separation`, hashed origin, trust-root, and proof-payment binding references, the visible request id, visible nonce, agent id, credential protocol, and whether a `credential_result_uri` was present. It does not expose raw credential payloads, raw proof-response header values, raw verification tokens, trust-list documents, proof-payment binding documents, or fetched result-by-reference bodies.

The offline x401 corpus lives at [`spec/conformance/5.5.6/x401/`](https://github.com/creatornader/atrib/blob/main/spec/conformance/5.5.6/x401/). It covers current headers, result artifacts, token responses, result-by-reference, request-id mismatch, proof-result errors, unverified proof failures, legacy-header strict mode, payment-hint separation, external origin facts, issuer-trust facts, and proof-payment binding facts.

### `verifyAAuthAuthorizationEvidence(evidence): Promise<AAuthAuthorizationEvidenceVerification>`

Verifier-side AAuth authorization evidence checking. This runs outside the record signature path and does not fetch AAuth metadata, fetch JWKS, mint tokens, call a PS, call an AS, or perform user interaction. Callers supply a compact AAuth JWT plus trusted JWKS, caller-verified claims, or decoded claims under an explicit `signaturePolicy`.

```typescript
import { verifyRecord } from '@atrib/verify'

const result = await verifyRecord(record, {
  authorizationEvidence: [
    {
      protocol: 'aauth',
      tokenKind: 'auth_token',
      accessMode: 'auth-token',
      tokenJwt: authTokenJwt,
      jwks: [issuerJwk],
      issuer: 'https://ps.example',
      audience: 'https://api.example',
      resource: 'https://api.example',
      requiredScopes: ['files:read'],
      expectedAgent: 'aauth:researcher@example.com',
      expectedActSubject: 'aauth:researcher@example.com',
      httpSignature: {
        verified: true,
        scheme: 'jwt',
        coveredComponents: ['@method', '@authority', '@path', 'signature-key'],
        signingKeyJkt,
      },
    },
  ],
})
```

Checks performed when evidence is present:

- AAuth JWT type (`aa-agent+jwt`, `aa-resource+jwt`, or `aa-auth+jwt`), signature, `iss`, `aud`, `exp`, `iat`, and clock-skew checks when `tokenJwt` and `jwks` are supplied.
- Resource binding through `aud`, token `resource`, and caller-supplied `aauth-resource.json` facts such as `access_mode`.
- Required scopes from the token `scope` claim.
- Agent, subject, `parent_agent`, `act.sub`, and mission reference checks.
- HTTP Message Signature evidence: caller-verified signature status, covered components, `Authorization` coverage for `AAuth-Access`, and signing-key binding through `cnf.jwk` / `agent_jkt`.
- Optional R3 document hash checks when the caller supplies R3 evidence.

The default signature policy is `require`. Missing trusted keys or unverified decoded claims make the evidence block invalid. Use `signaturePolicy: "best-effort"` or `"off"` only for advisory review where the caller has already made its own trust decision. The offline corpus for this adapter lives at [`spec/conformance/5.5.6/aauth/`](https://github.com/creatornader/atrib/blob/main/spec/conformance/5.5.6/aauth/).

### `verifyAp2ViEvidence(...)` and `verifyAp2ViEvidenceAsync(...)`

AP2 / Verifiable Intent evidence checking for merchants and auditors. This runs outside the transaction detector path. It does not alter the graph, the settlement calculation, or record validity. It answers a narrower question: did the AP2 receipts and VI mandate chain form a coherent evidence bundle?

```typescript
import { verifyAp2ViEvidence, verifyAp2ViEvidenceAsync } from '@atrib/verify'

const result = verifyAp2ViEvidence({
  trustedIssuerKeys: [issuerJwk],
  ap2: {
    paymentReceipt,
    checkoutReceipt,
    closedPaymentMandate,
    closedCheckoutMandate,
  },
  vi: {
    credentials: [
      { layer: 'L1', sdJwt: issuerCredential },
      { layer: 'L2', sdJwt: userMandate },
      { layer: 'L3_PAYMENT', sdJwt: agentPaymentMandate, parentPresentation },
      { layer: 'L3_CHECKOUT', sdJwt: agentCheckoutMandate, parentPresentation },
    ],
  },
})
```

Use the async verifier when AP2 receipts arrive as compact signed JWTs:

```typescript
const result = await verifyAp2ViEvidenceAsync(
  {
    receiptJwtIssuers: [
      {
        issuer: 'https://verifier.example',
        audience: 'merchant:checkout',
        metadataUrl: 'https://verifier.example/.well-known/ap2',
      },
    ],
    ap2: {
      paymentReceiptJwt,
      closedPaymentMandate,
    },
  },
  { receiptJwtPolicy: 'require' },
)
```

Checks performed when evidence is present:

- AP2 PaymentReceipt / CheckoutReceipt success, required fields, and `reference` binding to a closed mandate serialization or explicit closed-mandate hash.
- Compact AP2 receipt JWT verification with `jose`, using trusted local JWKS, `jwksUrl`, or verifier metadata containing inline `jwks` or `jwks_uri`.
- Receipt JWT hardening for unsupported `alg`, `alg: "none"`, missing `kid`, unexpected `crit`, malformed compact JWTs, unsupported JWKS keys, duplicate `kid`, metadata precedence, issuer key isolation, and clock-edge behavior.
- VI SD-JWT parsing for L1, L2, L3 payment, and L3 checkout credentials.
- Async VI SD-JWT / SD-JWT VC conformance with OpenWallet `@sd-jwt/core` and `@sd-jwt/sd-jwt-vc`.
- VI SD-JWT structural checks for duplicate disclosures, duplicate digest references, unused disclosures, unsupported `_sd_alg`, and future `nbf`.
- ES256 signatures: L1 via trusted issuer keys, L2 via L1 `cnf.jwk`, L3 via the L2 delegated agent key.
- `sd_hash` links, disclosure digest links, autonomous L2 `cnf.jwk` consistency, and final checkout/payment binding.
- Typed AP2 mandate constraints: merchant allowlists, checkout line items, payment amount ranges, allowed payees, allowed payment instruments, allowed PISPs, execution windows, and `payment.reference`.

The default signature policy is `require`. Missing keys or invalid signatures make `valid` false while still returning a structured result. Use `signaturePolicy: "best-effort"` for structural triage where issuer keys are not yet available.

The default receipt JWT policy is also `require`. Invalid receipt JWTs make `valid` false. Use `receiptJwtPolicy: "best-effort"` when decoded receipt objects are already available and JWT verification is an advisory signal.

The async verifier also defaults `sdJwtConformancePolicy` to `require` when VI credentials are present. Each credential result includes `sdJwtConformance.status`, `profile`, and an optional reason. Use `sdJwtConformancePolicy: "best-effort"` for advisory conformance checks, or `"off"` to keep the async result aligned with the decoded structural verifier. The default profile is `sd-jwt-vc`; callers may pass `sdJwtConformanceProfile: "sd-jwt"` for the core SD-JWT profile.

VC type metadata and status-list fetches are explicit. If a caller enables `sdJwtVc.loadTypeMetadata` or submits credentials with VC status references, it should provide `sdJwtVc.vctFetcher` or `sdJwtVc.statusListFetcher`. The verifier does not perform hidden network fetches for those checks.

The native SD-JWT conformance check adds a trailing `~` when a VI credential is a bare signed JWT with no disclosures. The caller-supplied credential stays unchanged. Signature checks and child `sd_hash` bindings use the original bytes. Both `sd-jwt` and `sd-jwt-vc` profiles enforce signature, disclosure, and time checks through SD-JWT 0.25.0. SD-JWT VC 0.25 accepts only the `dc+sd-jwt` `typ`, so the `sd-jwt-vc` profile checks each VI credential against the `typ` its layer requires instead (`sd+jwt` for L1, `kb-sd-jwt` or `kb-sd-jwt+kb` for later layers). A credential with any other `typ`, including `dc+sd-jwt`, gets `sdJwtConformance.status: "invalid"` with reason `typ` and is not passed to the library.

The default constraint policy is `require`. Failed, unresolved, or unsupported disclosed AP2 constraints make `valid` false. Use `constraintPolicy: "best-effort"` to keep those findings advisory, or `"off"` to skip them. The lower-level `evaluateAp2ViConstraints(input, disclosures?)` helper is exported for decoded mandate material and fixture replay.

Checkout line-item checks accept both atrib's decoded `line_items[]` fixture shape and VI checkout JWT payloads that carry purchased products under `cart.items[].sku`. `payment.reference` is evaluated against the open checkout mandate disclosure digest and the same final checkout-payment binding surfaced as `checkoutPaymentBindingOk`.

The local AP2 / VI evidence corpus lives under `packages/agent/test/fixtures/ap2/`. It includes signed immediate evidence, signed autonomous success evidence, a decoded constraint replay case, and a named autonomous negative matrix. The integration package also carries upstream-generated AP2 / VI artifacts under `packages/integration/test/fixtures/ap2-vi-reference/`. The crypto conformance corpus lives under `spec/conformance/ap2-vi-crypto/`. It pins offline JOSE, JWKS, metadata, SD-JWT, and clock-edge cases for the async verifier.

The same evidence bundle can be passed to `verifyRecord(record, { ap2ViEvidence, ap2ViEvidenceOptions })` for transaction records or to `verifier.verify(doc, { ap2ViEvidence, ap2ViEvidenceOptions })` for settlement recommendation verification. Both APIs attach the result as `ap2_vi_evidence`; neither API fetches AP2 / VI material on its own.

### `evaluatePerson(record, genesis, certificates, statements, options): Promise<PersonOutcome | null>`

The [§1.13.7 person walk](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1137-person-walk) ([D193](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d193-person-and-machine-statements-name-the-key-behind-a-delegation-principal), [D194](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d194-identity-statements-are-jws-objects-with-jwk-keys)). It runs the [§1.11.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1114-verifier-walk) certificate walk first. It then resolves the principal, a machine key, to the person who certified it, through machine statements and the person chain those statements name. `statements` holds person statements, person rotations, machine statements and off-log machine revocations, in any order and with duplicates allowed.

```ts
// Resolve the key_revocation records first; rule 4 records resolve against the statements.
const resolved = await resolveDelegationRevocations(revocationEvidence, certificates, {
  statements,
})
const revocations = [
  ...resolved.accepted.map(({ log_index, revoked_key, revocation_reason }) => ({
    log_index,
    revoked_key,
    revocation_reason,
    status: 'accepted' as const,
  })),
  ...resolved.unresolved.map((r) => ({ ...r, status: 'unresolved' as const })),
]
const person = await evaluatePerson(record, genesis, certificates, statements, {
  anchors: [pinnedAnchorHash], // genesis person statement hashes the caller trusts
  revocations,
  recordLogIndex,
  trustedTimeMs: Date.now(),
})
```

The result is `null` when the certificate walk is ambiguous, when the record has no string `creator_key`, or when no object in `statements` has claims whose `machine_key` is a JWK with exactly `crv`, `kty` and `x`, and the principal as its `x`. Otherwise it carries:

- the machine's name and statement hash, window, scope and revocation state;
- the person key, its anchor and whether that anchor is trusted;
- the person chain's head and current recovery key;
- whether the key was rotated, and to which successor;
- `person_ambiguous`, with `candidates` when rival statements disagree;
- `errors` as typed codes.

It is offline and deterministic, and never throws on malformed input. Call it directly: `verifyRecord()` does not produce a `person` block. It never changes record validity. `resolveDelegationRevocations` checks each `key_revocation` record and applies [§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 4 against the `statements` it is given, as does `evaluateRevokerAuthorization`. Rule 2 (emergency key) records need the anchored directory state that registered the key: pass it per record as `emergency_registration` and the trust roots as the `emergencyKeyTrust` option (see [Emergency-key revocations](#emergency-key-revocations)); without them a rule 2 record is rejected. `verifyRecord()`'s `delegationRevocations` path takes no statements, so it rejects every rule 4 record.

Statements are JWS objects in the General JWS JSON Serialization, with Ed25519 JWK keys and one signature entry per signer ([§1.13.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1131-common-rules), [D194](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d194-identity-statements-are-jws-objects-with-jwk-keys)), so any JOSE library can check their signatures. A JOSE library can also sign one if each protected header comes out as the JCS form of `alg`, `kid` and `typ`: with `jose`, pass those members in that order. The walk reads and reports keys by the JWK's `x`, the same string records carry.

```ts
const statement = await signStatement(
  {
    counter: 1,
    exp: 1_800_000_000, // NumericDate seconds
    machine_key: ed25519Jwk(machineX),
    machine_name: 'laptop',
    person_key: ed25519Jwk(personX),
    statement_type: MACHINE_STATEMENT_TYPE,
  },
  [personSeed, machineSeed], // signer seeds in role order
)
```

The statement helpers are:

- `signStatement`, `statementHash`, `statementErrors` and `statementView`;
- `ed25519Jwk` and `jwkThumbprint`;
- the eight `*_TYPE` constants, `STATEMENT_TYP`, `STATEMENT_ALG` and `APPROVAL_ALG`;
- `p256Thumbprint`, `statementChallenge` and `STATEMENT_CHALLENGE_TAG`, for approval keys;
- `scopeWithin`.

### `evaluateApprovalKeys(statements, options): Promise<ApprovalChainOutcome[]>`

The [§1.13.10 approval walk](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11310-approval-walk) ([D195](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d195-approval-keys-and-freeze-statements)). An approval key is a P-256 key that never leaves its device: a Secure Enclave key, which signs an `ES256` JWS entry, or a passkey, which signs a WebAuthn assertion carried in the statement's `assertions` member. The person certifies one with an approval-key statement that the chain's current recovery key co-signs and names in its `recovery_key` claim, so the person key alone cannot add one, and replacing the recovery key leaves every approval key uncertified until the new one certifies it again. Any approval key the person certified can revoke another approval key or a machine, or freeze the person key; unfreezing needs the person key and the current recovery key.

```ts
const [chain] = await evaluateApprovalKeys(statements, { anchors: [pinnedAnchorHash] })
const inForce = chain.approval_keys.filter((k) => !k.revoked)
if (chain.person_frozen) {
  // refuse new machine and approval-key statements from chain.person_key
}
```

For each chain it returns the current person key, its head, whether the chain is forked, ambiguous (another chain holds the same person key) or frozen, the hashes of the freezes in force, every certified approval key (its JWK and RFC 7638 thumbprint, kind, name, `may_approve`, relying party and origins for a passkey, statement hash, and whether it is revoked), and `errors`. Taking away is one way: a revocation or freeze by an approval key names, in `signer_statement_hash`, the approval-key statement that certified its signer, and counts when its entry matches that statement, whatever came after it: a later statement for the key, its revocation, or a new recovery key, because no statement carries a log position that could order the two. A stolen approval key can therefore only take away; the person stops it by rotating the person key. A forked chain certifies nothing, authorizes only the person key, and reads as frozen, so a fork never hides a freeze. `evaluatePerson` reports `person_frozen` from the same walk, and counts a machine revocation with `signer_key` when that walk authorizes its signer.

ES256 entries and assertions are checked with WebCrypto (`globalThis.crypto.subtle`); `statementErrors` and both walks throw when it is unavailable, rather than report a signature failure. A passkey signs `statementChallenge(statement)`, the base64url of `SHA-256(STATEMENT_CHALLENGE_TAG || 0x00 || payload bytes)`, as its WebAuthn challenge. The verifier checks the RP ID hash, user presence and user verification, the client data type, challenge, origin and frame flags, that the client data names no member twice, and the strict DER signature; it does not check the signature counter or backup flags. `signStatement` signs Ed25519 roles only; an approval key's entry or assertion is made on its device.

The join code ([§1.13.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1136-join-code)) uses `joinCommitment`, `joinCode`, `normalizeJoinCode` and `machineStatementMatchesJoin`. The `spec/conformance/person-machine/` corpus exercises `statementHash`, `statementErrors`, the walk (and through it `statementView` and `scopeWithin`) and the first three join helpers. `test/person-machine-jose.test.ts` checks every corpus statement `statementErrors` accepts, of all eight types, and one `signStatement` output with the `jose` library, and checks that `statementErrors` accepts a statement `jose` signs. `test/person-signer.test.ts` covers `machineStatementMatchesJoin` through the signer client below.

### `createPersonSigner(options)` and `personSignerFromEnv(env)`

The client side of the [§1.13.11 person-key signer interface](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11311-person-key-signer-interface) ([D196](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d196-a-person-key-holder-answers-on-its-own-socket)). A tool that relays a machine's join, or asks for a revocation, reaches a holder of the person key over a Unix socket instead of reading the key. The holder, typically an app that asks the person for a press, signs only machine statements at the end of a join and machine or approval-key revocations without `signer_key`.

```ts
const signer = personSignerFromEnv() // ATRIB_PERSON_SIGNER_SOCK, ATRIB_PERSON_SIGNER_PUBKEY
if (signer) {
  const holderNonce = await signer.joinCommit(commitment) // send to the joining machine
  // ...the joining machine reveals; the person types the code it shows into the holder
  const statement = await signer.joinReveal(commitment, joinRequest, machineNonce)
  // send statement to the joining machine, which adds its own entry
}
```

Every answer is checked against the pinned person key: one signature entry with the exact protected header for that key and type, a signature that verifies, a JCS payload, the requested type and `person_key`, and for a join well-formed claims (known fields, two different JWK-form keys, a safe counter, a non-empty window, a valid name) and `machineStatementMatchesJoin`; a revocation must be valid on its own. `personSignerFromEnv` returns `null` when `ATRIB_PERSON_SIGNER_SOCK` is unset and throws when the pinned key is missing. A request is bounded by `ATRIB_PERSON_SIGNER_TIMEOUT_MS`, 120000 by default, since an answer waits on the person. The client accepts a socket the calling user owns, and refuses a symbolic link, a socket another account owns, and one in a directory owned by an account other than the caller or root, or that a group or other users can write (create it in a `0700` directory). Only the socket's own directory is checked, not its ancestors. Choosing the pinned key, the current key of the chain at the anchor you pin, is the caller's job. The holder is host software and not part of this package; its rules have no reference implementation or test here yet.

### `createMachineSigner(options)`, `machineSignerFromEnv(env)` and `runContextId(namespace, sessionId)`

The client side of the [§1.13.12 machine-key signer interface](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11312-machine-key-signer-interface) ([D197](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d197-a-machine-key-holder-answers-typed-operations-on-its-own-socket)). A holder keeps the machine key, and each run's seed, out of reach of the processes that sign records. It certifies a run key for a run named by a namespace and a session id, signs that run's records, adds the machine's entry to a machine statement the person signed, and binds a device key its configuration lists.

```ts
const signer = machineSignerFromEnv() // ATRIB_MACHINE_SIGNER_SOCK, ATRIB_MACHINE_SIGNER_PUBKEY
if (signer) {
  const cert = await signer.runKey('example-agent', sessionId) // §1.11 certificate for the run key
  const signed = await signer.signRun('example-agent', sessionId, {
    ...unsignedRecord, // context_id must be runContextId('example-agent', sessionId)
    creator_key: cert.run_pubkey,
  })
}
```

`loadStatement` sends the machine statement and `chain`, the other statements the [§1.13.7 person walk](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1137-person-walk) needs: the person chain, and any off-log machine revocation with the statements it references. The holder takes no unsigned revocation evidence. `runContextId` is the first 32 hex digits of SHA-256 over `namespace:session_id`; the holder computes the same and never takes a raw `context_id`. Every answer is checked against the pinned machine key: `public-key` must answer it; a certificate must be valid under [§1.11.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1112-signing-certificate-hash-and-depth), name it as principal and the run's context, not have ended (at the earlier of `not_after` and `scope.expires_at`), and not start more than five minutes ahead; a `signRun` signature must verify under the record's `creator_key`, which must be the run key the holder certified (with no certificate for the run outside the holder's ten-minute live margin, `signRun` asks `run-key` first); a `cosign` answer must keep the payload and every entry sent, add one entry with the pinned key's exact protected header, and be valid on its own. Before it asks for a signature, `signRun` refuses a record with a member other than those of the [§1.2.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#121-field-definitions) table, `annotates` and `revises`, a transaction or `key_revocation`, a timestamp more than five minutes from now or outside the run certificate's window, another context or run key, or a `delegation_cert_hash` on a record that is not the genesis or that is not the run certificate's hash; whether the event type is in the statement's scope is the holder's to check. A refusal throws `MachineSignerRefusal`, whose `retryable` says whether the holder was only not ready or rate-limited. A request is bounded by `ATRIB_MACHINE_SIGNER_TIMEOUT_MS`, 10000 by default. The client accepts a socket owned by root, by `ATRIB_MACHINE_SIGNER_UID`, or by the caller, and refuses a symbolic link, a socket another account owns, and one in a directory another account owns or a group or other users can write. The holder is host software and not part of this package; its rules are tested here only through a test holder.

`bindDevice({ box, device, join, workspace })` returns the [§1.13.13 device binding](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11313-device-binding) of one of the machine's device keys ([D198](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d198-a-machine-key-holder-signs-device-bindings-its-configuration-lists)). The holder refuses a device its configuration does not list, and the answer must be a valid binding by the pinned key over exactly the device asked for.

### `checkDeviceBinding(binding, machineKey)`

Checks a [§1.13.13](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11313-device-binding) device binding by `machineKey` and returns its claims, or a string saying why it is not valid. It does not check the rest of what a receiver must: that a valid machine statement for the same key is held, that the binding came from the device it names, that `workspace` is its own group and, during a join, that `join` is that join's id.

### `calculate(options): Promise<RecommendationDocument>`

Post-hoc calculation when no agent SDK was present. Always returns a fully-shaped document, unsigned with a warning if the merchant key is missing.

### `resolveIdentity(creatorKey, options)`

The [§6.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#63-verifier-consultation-algorithm) identity consultation accepts caller-pinned trust roots for the directory and the log. Step 3 reconstructs the selected `directory_anchor` leaf, verifies its inclusion proof against the log's signed C2SP checkpoint, and counts only fresh, valid, distinct cosignatures from `trustedWitnessKeys`.

Witnesses publish their own cosignatures. The log does not aggregate them. A production caller supplies `fetchWitnessCosignatures`, fetches each trusted witness's `/v1/cosig/...` response for the verified checkpoint, and returns those C2SP lines:

```ts
const result = await resolveIdentity(record.creator_key, {
  directoryEndpoint: 'https://directory.atrib.dev/v6',
  directoryOperatorKey,
  logEndpoint: 'https://log.atrib.dev/v1',
  logCheckpointKey: { name: 'log.atrib.dev/v1', publicKey: logPublicKey },
  fetchAnchorBody,
  previousAnchorRecordHash: verifierState.lastAcceptedDirectoryAnchorHash,
  verifyAuditProof,
  trustedWitnessKeys: witnesses.map(({ name, publicKey }) => ({ name, publicKey })),
  witnessThreshold: 2,
  fetchWitnessCosignatures: async (checkpoint) => {
    const root = Buffer.from(checkpoint.rootHash).toString('base64url')
    const lines = await Promise.all(
      witnesses.map(async ({ endpoint }) => {
        const url = `${endpoint}/v1/cosig/${encodeURIComponent(checkpoint.origin)}/${root}`
        const response = await fetch(url)
        if (response.status === 404) return null
        if (!response.ok) throw new Error(`witness returned ${response.status}`)
        return response.text()
      }),
    )
    return lines.filter((line): line is string => line !== null)
  },
})
```

`previousAnchorRecordHash` is verifier state, not a value inferred from the
current log response. When supplied, step 5 follows signed `chain_root` links
from the selected anchor to that exact hash. It verifies every path body's
canonical hash and directory signature, strict descending log order, and log
inclusion under `logCheckpointKey` before calling `verifyAuditProof` for the
exact prior-to-current epoch range. An unrelated adjacent anchor is ignored.
After accepting the result, persist
`result.anchor?.anchor_record_hash` as the next consultation's prior hash.

The first consultation has no continuity baseline, so omit
`previousAnchorRecordHash` and expect `append_only_consistent` to remain
`null`. Supplying `verifyAuditProof` without the prior hash adds
`step-5-previous-anchor-not-supplied`; it does not make the verifier guess.

`anchor_witness_count` is `null` when the caller omits the pinned log key, the operator checkpoint or anchor inclusion proof fails verification, or configured witness retrieval fails. A value of `0` means the checkpoint and anchor inclusion verified, but the evidence presented to the verifier contained no valid trusted witness signature. A threshold shortfall adds `step-3-witness-insufficient` as a soft signal.

Steps 6 and 7 run after the anchor is selected: the lookup asks for the anchor's epoch (`?at=<epoch>`), and the proof is checked against the anchored root. Pass `verifyLookupProofValue` and `verifyAbsenceProof` from `@atrib/directory`, with `directoryVrfPublicKey`, to check both answers:

- For a registered key, `verifyLookupProofValue` returns what the proof proves, and the claim served must be exactly those bytes (`step-7-claim-not-proved` otherwise, a hard failure). The older `verifyLookupProof` checks the proof alone and adds `step-7-claim-not-bound`.
- For an absent key, `verifyAbsenceProof` checks the `absence_proof`. A valid one gives `identity_resolution_method: "no_claim_registered"` with `lookup_proof_valid: true`; an invalid one is a hard failure (`step-7-absence-proof-invalid`).
- An answer for an epoch other than the anchor's is rejected (`step-6-lookup-epoch-mismatch`); one that states no epoch adds `step-6-lookup-epoch-not-stated`.
- A pinned `directoryVrfPublicKey` that is not 32 bytes is rejected (`step-7-vrf-key-invalid`) rather than skipped. A `503` lookup with a `Retry-After` of at most 5 seconds is retried once.
- Against a log-anchored root, a missing or undecodable proof is rejected too. Without one (no anchor found), it stays a warning with `lookup_proof_valid: null`.
- A key with no claim now goes through steps 1 to 5 like a registered one, so a hard failure there gives `rejected` rather than `no_claim_registered`.

### Emergency-key revocations

[§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 2 lets a key listed in the owner's `emergency_keys` sign a `compromise` revocation of the owner's key ([D199](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d199-directory-proofs-at-an-anchored-epoch-absence-proofs-and-emergency-key-registration)). `verifyEmergencyKeyRegistration(revocation, revocationLogIndex, evidence, trust)` checks the evidence offline, and `evaluateRevokerAuthorization` and `resolveDelegationRevocations` call it:

```ts
import { directoryVrfPublicKey, verifyLookupProofValue } from '@atrib/directory'

const evidence = {
  anchor, // GET /v6/anchors/<hash> on the directory: the signed directory_anchor body
  anchor_proof, // GET /v1/proof/<hash> on the log
  lookup, // GET /v6/lookup/<revoked_key>?at=<anchor epoch> on the directory
}
const resolved = await resolveDelegationRevocations(
  [{ record: revocation, log_index: revocationLogIndex, emergency_registration: evidence }],
  [],
  {
    emergencyKeyTrust: {
      directoryOperatorKey,
      directoryOrigin: 'directory.atrib.dev/v6',
      logCheckpointKey: { name: 'log.atrib.dev/v1', publicKey: logPublicKey },
      directoryVrfPublicKey: await directoryVrfPublicKey(),
      verifyLookupProofValue,
    },
  },
)
```

The anchor must be signed by the pinned operator key and included in a checkpoint signed by the pinned log key, at a log index below the revocation's. The lookup must be at the anchor's epoch, its proof must commit to exactly the claim presented, and that claim must be signed by `revoked_key` and list the signer. Any one such state is enough: a later claim that drops the key does not undo it, since a thief holding the owner's key could publish one. A rejection reason is prefixed `emergency_`, such as `emergency_emergency_key_not_registered`, `emergency_anchor_not_before_revocation` or `emergency_evidence_malformed`; a revocation index that is not a non-negative integer gives `emergency_revocation_log_index_invalid`. A record carrying `emergency_signed_by` with `delegation_cert_hash` or `machine_statement_hash` is `record_malformed`. The revocation record's own signature is still checked by `verifyRecord`, whose `delegationRevocations` option takes no emergency evidence and so rejects every rule 2 record; resolve those with `resolveDelegationRevocations` first.

### Lower-level primitives

For advanced use (custom calculators, alternative signing flows), the package also exports:

- `delegationCertErrors(cert)` / `delegationCertShapeError(cert)`: [§1.11.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1112-signing-certificate-hash-and-depth) certificate validity. Since [D197](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d197-a-machine-key-holder-answers-typed-operations-on-its-own-socket) the first check is the shape: `cert_type` must be `atrib/delegation-cert/v1` (`cert_type_invalid`) and the members exactly the [§1.11.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1111-certificate-format) set (`cert_fields_invalid`), so a record-shaped object no longer reads as a certificate. `delegationCertShapeError` runs only that check
- `calculate(graph, policy, sessionPolicyRecord)`: the pure [§4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm) calculation function
- `DEFAULT_POLICY`: the spec [§4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#43-the-default-policy) default policy document
- `isValidPolicy(doc)`: schema check for `PolicyDocument`
- `signRecommendation(unsigned, privateKey)`: JCS + Ed25519 signing
- `verifyRecommendationSignature(doc, publicKey)`: signature verification
- `evaluateAp2ViConstraints(input, disclosures?)`: decoded AP2 open-mandate constraint checking
- `verifyAp2ViEvidence(bundle, options?)`: decoded AP2 / VI receipt and mandate-chain evidence checking
- `verifyAp2ViEvidenceAsync(bundle, options?)`: compact AP2 receipt JWT verification, async VI SD-JWT / VC conformance, plus decoded evidence checks. `verifyRecord()` and `AtribVerifier.verify()` call this when supplied with `ap2ViEvidence`
- `verifyAuthorizationEvidence(evidence)`: generic external authorization evidence dispatch for `verifyRecord()` evidence blocks
- `verifyOAuthAuthorizationEvidence(evidence)`: OAuth / MCP authorization evidence checks for access-token JWTs or caller-verified claims
- `verifyAAuthAuthorizationEvidence(evidence)`: AAuth authorization evidence checks for agent, resource, and auth tokens plus caller-verified HTTP signature facts
- `verifyX401AuthorizationEvidence(evidence)`: x401 proof evidence checks for proof request, proof response, proof result, and caller-verified proof outcomes
- `encodeX401HeaderObject(value)` / `decodeX401HeaderObject(value)`: base64url JSON helpers for x401 proof headers
- `introspectOAuthToken(options)`: host-owned OAuth token introspection helper for opaque-token evidence
- `oauthEvidenceFromIntrospectionResult(result, base?)`: adapter from host-owned introspection result to OAuth evidence input
- `createFetchDpopReplayCache(options)`: HTTP-backed DPoP replay-cache adapter for fleet-shared replay checks
- `MemoryDpopReplayCache`: in-process implementation of the `DpopReplayCache` contract for tests and single-worker deployments
- `verifyHandoffClaims(claims, options?)`: Pattern 3 handoff claim acceptance before a receiving agent signs an `informed_by` follow-up
- `verifyOperatorCheckpoint(note, trustedKey)`: parse and verify one C2SP checkpoint against an operator key pinned by the caller
- `createWitnessCosignature(options)`: create the normative timestamped 76-byte C2SP witness cosignature
- `verifyCheckpointWitnessThreshold(note, policy)`: verify the operator signature, trusted witness cosignatures, freshness, distinct-key count, and caller-selected threshold
- `verifyCheckpointConsistencyFromLeafHashes(previous, current, leafHashes)`: recompute prior and current RFC 6962 roots from a witness-held leaf history before accepting an extension
- `analyzeCheckpointGossip(observations, operatorKey)`: verify independently observed checkpoints, compare equal-size roots or complete leaf-hash prefixes, detect source rollback, and return deterministic split-view incident objects. Different-size checkpoints without prefix evidence are `inconclusive`, never silently consistent
- `recommendationSigningInput(doc)`: the canonical bytes that get signed
- `distributionsMatch(a, b)`: float-tolerant equality (within `1e-9` per recipient)
- `fetchGraph(endpoint, contextId, treeSize?)`, `fetchSessionPolicyRecord`, `fetchPolicyDocument`

## Why pure functions matter

The [§4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm) calculation algorithm is intentionally a **pure function** of `(graph, policy)`:

- **No network calls** during calculation. The graph and policy are fetched up front and then `calculate()` runs in-memory.
- **No timestamps** beyond those already embedded in the records. Two runs an hour apart on the same inputs produce the same output.
- **No randomness**. No "tie-breaker by hash of current time" or anything like that. Ties are broken deterministically per the spec.
- **No floating-point ordering surprises**. The algorithm walks the graph in a deterministic order so two implementations on identical input produce identical output (within `1e-9` for the final distribution shares).

This is what makes verification possible: the merchant's local recalculation is the same code the calculator ran, producing the same output, so any disagreement is a real signal; not implementation drift.

## §5.8 degradation contract

Per the absolute invariant (also enforced in `@atrib/mcp` and `@atrib/agent`), atrib failures never break the host:

- Missing or invalid `merchantKey` → constructor logs an `atrib: ...` warning, sets `merchantPrivateKey = null`, and does not throw.
- `verify()` errors during signature resolution, graph fetch, or calculation are caught and surfaced as `warnings: string[]` with `valid = false`.
- `calculate({ signWith: 'merchant' })` with a missing key returns an unsigned document plus a warning, rather than throwing.

The merchant's payment pipeline never crashes because of an atrib problem. It just gets `valid: false` and decides what to do with that.

## Test coverage

The test suite covers the [§4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm) calculation algorithm, graph endpoint client, JCS canonicalization, Ed25519 signing, settlement recommendations, policy templates, policy builder, calculation edge cases, property-based testing with fast-check, AP2 / VI evidence checking, AP2 / VI crypto conformance, x401 proof evidence checking, x401 authorization evidence conformance, tiered AP2 / VI verifier attachment, checkpoint and witness signature verification, witness thresholds and freshness, and full `verify()` / `calculate()` paths including [§5.8](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#58-degradation-contract) degradation.

Run them with `pnpm --filter @atrib/verify test`.

## Spec references

| Spec section                                                                                                                         | What this package implements                                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [§3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#3-graph-query-interface)                                          | Graph query interface (client side)                                                                                                                                                                                                                                  |
| [Payments profile §5](https://github.com/creatornader/atrib/blob/main/docs/payments-profile.md#5-the-default-policy)                 | Default policy document (relocated from [spec §4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#43-the-default-policy) per [D147](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core)) |
| [Payments profile §8](https://github.com/creatornader/atrib/blob/main/docs/payments-profile.md#8-the-calculation-algorithm)          | Pure calculation algorithm (relocated from [spec §4.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#46-the-calculation-algorithm))                                                                                                                  |
| [Payments profile §9](https://github.com/creatornader/atrib/blob/main/docs/payments-profile.md#9-settlement-recommendation-document) | Recommendation document signing/verification (relocated from [spec §4.7](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#47-settlement-recommendation-document))                                                                                       |
| [§5.5](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#55-atribverify-merchant-verification-library)                   | `AtribVerifier` class. `verify()` and `calculate()`                                                                                                                                                                                                                  |
| [§5.5.4](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#554-ap2--verifiable-intent-evidence-checks)                   | AP2 / VI evidence checks                                                                                                                                                                                                                                             |
| [§5.8](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#58-degradation-contract)                                        | Degradation contract; failures never break the host                                                                                                                                                                                                                  |
| [§2.9](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#29-witnessing-and-cosignatures)                                 | Pinned-key checkpoint and witness cosignature verification                                                                                                                                                                                                           |

The full protocol spec is at [`atrib-spec.md`](https://github.com/creatornader/atrib/blob/main/atrib-spec.md).

## See also

- [`@atrib/mcp`](https://github.com/creatornader/atrib/blob/main/packages/mcp/README.md), server-side middleware that produces the signed records `verify()` ultimately validates
- [`@atrib/agent`](https://github.com/creatornader/atrib/blob/main/packages/agent/README.md), agent-side interceptor + framework adapters
- [`@atrib/log-dev`](https://github.com/creatornader/atrib/blob/main/packages/log-dev/README.md), development-mode Merkle log stub. Returns placeholder Merkle hashes that **will not pass** strict cryptographic verification, fine for end-to-end shape testing, not for production verification.
- [`services/witness-node`](https://github.com/creatornader/atrib/blob/main/services/witness-node/README.md), the external-operator-ready checkpoint witness reference service
- [`packages/integration/examples/end-to-end/`](https://github.com/creatornader/atrib/blob/main/packages/integration/examples/end-to-end/), runnable demo wiring everything together
- [`DECISIONS.md`](https://github.com/creatornader/atrib/blob/main/DECISIONS.md), architectural decision log

---

> **A note on documentation links.** The atrib protocol repository is currently private (in-progress public preparation). Links in this README to the spec and sister packages (`atrib-spec.md`, `packages/agent/README.md`, etc.) point at `github.com/creatornader/atrib/blob/main/...` URLs that will resolve once the repository goes public. Until then, see [`atrib.dev`](https://atrib.dev) for the protocol overview.

## Part of atrib

atrib is an open protocol for verifiable agent actions. Every action becomes a signed, chain-linked record that anyone can verify against a public Merkle log, with no operator to trust. This package is one entrypoint. See the [full package family](https://github.com/creatornader/atrib#packages) and the [protocol spec](https://github.com/creatornader/atrib/blob/main/atrib-spec.md).
