# Sealed commitments conformance corpus

Cases for [§2.13](../../../atrib-spec.md#213-sealed-commitments)
([D206](../../../DECISIONS.md#d206-records-reach-the-public-log-through-shared-seals-by-default)):
batches, seals, seal proofs, batch streams and publication levels. Signatures,
Merkle paths, log entries and log checkpoints are real. The keys and the logs are
made up.

A verifier of seal proofs reads `input.record`, `input.proof` and
`input.trusted_logs` (log id to base64url Ed25519 key), and must give exactly
`expected`.

## Seal proofs

| Case                                    | What it shows                                                              |
| --------------------------------------- | -------------------------------------------------------------------------- |
| `valid-three-record-batch`              | A record proved through its batch, its seal and the log                    |
| `valid-single-record-batch-sealed-late` | A batch of one has an empty path. `sealed_late` is a signal, not a failure |
| `record-time-after-seal`                | A record that claims a time after its seal is valid and flagged            |
| `seal-too-small`                        | A seal under 256 leaves still proves the record, with `seal_padded: false` |
| `valid-lowest-position-per-log`         | The lowest index counts in each log, and each log has its own position     |
| `valid-unusable-log-proofs-skipped`     | Malformed, foreign and false log proofs are skipped when one is good       |
| `reject-first-failure`                  | With two faults, the first check in order names the failure                |
| `reject-first-failure-batch`            | The same, with a changed batch record and a wrong path                     |
| `reject-first-failure-path`             | The same, with a wrong path and a wrong seal                               |
| `reject-malformed-proof-type`           | A proof type the verifier does not know                                    |
| `reject-malformed-path`                 | A path element that is not 32 bytes                                        |
| `reject-malformed-index`                | A negative index                                                           |
| `reject-malformed-path-encoding`        | A path element that is not padded base64                                   |
| `reject-malformed-record`               | An array in place of a record                                              |
| `reject-malformed-extra-member`         | A member the format does not define                                        |
| `reject-record-hash-mismatch`           | A genuine proof for another record                                         |
| `reject-record-signature`               | A changed record that was sealed anyway                                    |
| `reject-batch-size-altered`             | A batch size the batch record does not commit to                           |
| `reject-batch-wrong-event-type`         | A signed observation in place of a batch record                            |
| `reject-batch-salted`                   | A batch record that carries `args_salt`                                    |
| `reject-batch-signature`                | A batch record changed after signing                                       |
| `reject-record-not-in-batch`            | The path of another position                                               |
| `reject-index-past-size`                | An index equal to the number of leaves                                     |
| `reject-extra-path-element`             | A path longer than the tree allows                                         |
| `reject-seal-size-altered`              | A seal size the seal record does not commit to                             |
| `reject-seal-wrong-event-type`          | A signed observation in place of a seal                                    |
| `reject-seal-salted`                    | A seal that carries `args_salt`                                            |
| `reject-seal-signature`                 | A seal changed after signing                                               |
| `reject-batch-not-in-seal`              | A genuine seal that does not cover the batch                               |
| `reject-seal-not-in-log`                | A genuine log proof for another entry                                      |
| `reject-untrusted-log-key`              | A checkpoint that does not verify under the trusted key                    |

## Trees, order and levels

| Case                        | What it shows                                                                                                                                         |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tree-leaves-are-raw-bytes` | Leaves are raw 32-byte hashes, not their text form                                                                                                    |
| `empty-batch`               | A batch with no records commits to the empty-tree root                                                                                                |
| `seal-entry-shape`          | The log entry of a seal that covers a batch and of one that covers nothing differ only in hash and time                                               |
| `revocation-order`          | The seal's index decides the order against a revocation in the same log. In another log it is unknown. One log where the record comes first is enough |
| `batch-signer-principal`    | When a batch speaks for the record's machine                                                                                                          |
| `batch-stream`              | Gaps and forks in one stream, and a stranger's batch that belongs to another                                                                          |
| `fact-bounds`               | The limits behind `sealed_late`, `record_after_seal` and `seal_padded`                                                                                |
| `publication-level`         | Whether a record is held, sealed or submitted at each level                                                                                           |

Not covered:

- What a sealing service does over time ([§2.13.4](../../../atrib-spec.md#2134-sealing-service)):
  schedule, HTTP responses, random placement, limits, its own key and context, what it
  keeps and what it tells others. It needs a running service, and none exists yet.
- What a producer does over time ([§2.13.3](../../../atrib-spec.md#2133-batch-streams),
  [§2.13.7](../../../atrib-spec.md#2137-publication-levels)): checking the proof it gets
  back, waiting for a service, one stream per process, and sending no held or sealed
  hash to a log, archive or anchor. No producer seals yet.
- Rules that need the rest of a verifier: `witnessed` through a seal, thresholds of
  several logs, a sealed `key_revocation` having no effect
  ([§1.9.3](../../../atrib-spec.md#193-verifier-semantics)), and not ordering records
  under one seal.

## Regenerate

```sh
pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-2.13.ts
```

Seeds and timestamps are fixed, so a second run writes the same bytes. The
reference test is `packages/verify/test/conformance-2.13.test.ts`.
