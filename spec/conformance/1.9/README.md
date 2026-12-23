# atrib spec [§1.9](../../../atrib-spec.md#19-key-rotation-and-revocation) conformance corpus

Test fixtures for key rotation and revocation per spec [§1.9](../../../atrib-spec.md#19-key-rotation-and-revocation) ([D033](../../../DECISIONS.md#d033-key-rotation-and-revocation)).

This corpus is the shared contract between every implementation that
processes `key_revocation` records and applies the `'revoked_after_revocation'`
verification state. It is used by `@atrib/verify`, `services/graph-node`, and
any third-party implementation that consumes atrib records.

## Status

**Twelve cases, in two families.**

1. **verification_state** (`pre-revocation-record.json`,
   `post-revocation-record.json`). They share an input sequence (4
   entries: 2 pre-revocation, the revocation itself, 1 post-revocation)
   and assert the [§1.9.3](../../../atrib-spec.md#193-verifier-semantics)
   contract that flips records signed by the retired key after the
   revocation's `log_index`.
2. **revoker_authorization** (`"kind": "revoker_authorization"`). Each
   asserts who may sign a revocation under
   [§1.9.2](../../../atrib-spec.md#192-signing-rules) rules 1 and 2, as
   `{authorized, rule}` or `{authorized, reason}`. Every revocation is
   validly signed by its `creator_key`, so a case isolates the
   authorization decision from the record signature ([§1.4.3](../../../atrib-spec.md#143-verification-procedure)).

All files are byte-identical regenerations of
`packages/log-dev/scripts/generate-conformance-1.9.ts` (run with
`pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-1.9.ts`).

The reference implementation (`packages/verify/test/conformance-1.9.test.ts`)
loads each fixture. For the first family it builds a revocation registry
and asserts every expected verification_state; for the second it runs
`evaluateRevokerAuthorization` with the case's trust roots and evidence.

## The cases

```
spec/conformance/1.9/
  README.md
  manifest.json
  cases/
    pre-revocation-record.json                     # retired key, before the revocation → 'signature_valid'
    post-revocation-record.json                    # retired key, after the revocation → 'revoked_after_revocation'
    valid-rotation.json                            # rule 1, signed by the retired key, with successor
    valid-retirement.json                          # rule 1, signed by the retired key, no successor
    valid-compromise-emergency.json                # rule 2, emergency key registered in an earlier anchored state
    invalid-wrong-signer.json                      # unrelated key, no rule field → no_authorization_path
    invalid-emergency-wrong-signer.json            # unrelated key claims rule 2 → not registered
    invalid-emergency-not-registered.json          # anchored claim lists no emergency key
    invalid-emergency-registered-after-revocation.json # the registering anchor follows the revocation in the log
    invalid-emergency-for-non-compromise.json      # rule 2 with reason 'rotation' → reason_not_permitted
    invalid-emergency-claim-not-proved.json        # served claim differs from the bytes the lookup proof commits to
    invalid-emergency-no-evidence.json             # rule 2 with no evidence → registration_not_resolved
```

## Rule 2 evidence

A rule 2 case carries one anchored directory state in
`input.emergency_registration`:

- `anchor`: a signed `directory_anchor` body
  ([§6.2.4](../../../atrib-spec.md#624-anchor-cross-reference-into-the-tessera-log)),
  signed by `trust.directory_operator_key`.
- `anchor_proof`: its log proof bundle (`log_index`, a checkpoint signed
  under `trust.log_checkpoint_key`, the inclusion proof and the leaf hash).
  `log_index` must be below `input.revocation_log_index`.
- `lookup`: the directory's lookup of `revoked_key` at the anchor's epoch
  (`GET /v6/lookup/<key>?at=<epoch>`). The proof must verify against the
  anchored root and commit to exactly the JCS bytes of `lookup.claim`; the
  claim must be signed by `revoked_key` and list the signer in
  `emergency_keys`.

The directory is the reference AKD from `@atrib/directory`
(`HardCodedAkdVRF`, `WhatsAppV1Configuration`); the log is a local RFC 6962
tree. Reasons from the rule 2 check carry an `emergency_` prefix, as
`evaluateRevokerAuthorization` reports them.

## Each case file shape

```json
{
  "name": "valid-rotation",
  "spec_section": "1.9",
  "description": "...",
  "input": {
    "log_entries": [
      { "log_index": 0, "record": { ... }, "comment": "..." },
      { "log_index": 1, "record": { ... }, "comment": "key_revocation here" },
      { "log_index": 2, "record": { ... }, "comment": "post-revocation" }
    ],
    "directory_state": { ... }
  },
  "expected": {
    "verification_states": {
      "0": "signature_valid",
      "1": "signature_valid",
      "2": "revoked_after_revocation"
    }
  }
}
```

## How to run

A reference verifier consumes the manifest, processes log entries in order,
and asserts that each record's resulting verification_state matches the
expected value. Both `@atrib/verify` and `services/graph-node` MUST pass
every case.
