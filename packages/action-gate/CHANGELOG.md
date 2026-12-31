# @atrib/action-gate

## 0.3.8

### Patch Changes

- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3
  - @atrib/verify@0.20.1

## 0.3.7

### Patch Changes

- Updated dependencies [07ef734]
- Updated dependencies [3b4f04d]
  - @atrib/verify@0.20.0
  - @atrib/mcp@0.30.2

## 0.3.6

### Patch Changes

- Updated dependencies [c50cc20]
- Updated dependencies [de060f4]
  - @atrib/verify@0.19.0
  - @atrib/mcp@0.30.1

## 0.3.5

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/verify@0.18.0
  - @atrib/mcp@0.30.0

## 0.3.4

### Patch Changes

- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0
  - @atrib/verify@0.17.1

## 0.3.3

### Patch Changes

- Updated dependencies [142343d]
- Updated dependencies [74f2528]
- Updated dependencies [f7bc42c]
  - @atrib/verify@0.17.0

## 0.3.2

### Patch Changes

- Updated dependencies [38a9435]
- Updated dependencies [f30631d]
- Updated dependencies [2509ffc]
  - @atrib/verify@0.16.0
  - @atrib/mcp@0.28.0

## 0.3.1

### Patch Changes

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1
  - @atrib/verify@0.15.2

## 0.3.0

### Minor Changes

- 5280751: Add a local signer socket key source ([D190](../DECISIONS.md#d190-a-local-signer-socket-is-a-final-key-source)). `@atrib/mcp` exports `createSignerSocket` and `signerSocketFromEnv`. A producer sends each unsigned record over a Unix socket to a host signer and accepts the signature only if it verifies under the pinned `ATRIB_SIGNER_PUBKEY`. The `atrib()` middleware and `createInProcessLocalSubstrateCoordinator()` take the client as a `signer` option, so the seed never enters those processes. `@atrib/attest`, `@atrib/mcp-wrap`, the local substrate host, `@atrib/memory-tool` and `@atrib/action-gate` treat a set `ATRIB_SIGNER_SOCK` as their only environment key source, with no seed fallback; `@atrib/memory-tool` and `@atrib/action-gate` also accept an explicit `signer`. `ResolvedKey` from `@atrib/attest` and `@atrib/mcp-wrap` is now a union; callers reading the seed must check `source !== 'signer-socket'` first. `CreateInProcessLocalSubstrateCoordinatorOptions.creatorKey` is now optional, `signActionGateDecision()` and `signActionGateOutcome()` take `privateKey` or `signer`, and `resolveActionGatePrivateKey()` throws instead of reading `ATRIB_PRIVATE_KEY` while `ATRIB_SIGNER_SOCK` is set.

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0
  - @atrib/verify@0.15.1

## 0.2.0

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
  - @atrib/verify@0.15.0

## 0.1.10

### Patch Changes

- Updated dependencies [27f9b95]
- Updated dependencies [ea023f3]
- Updated dependencies [5d51ea6]
- Updated dependencies [bd922cc]
  - @atrib/mcp@0.25.2
  - @atrib/verify@0.14.1

## 0.1.9

### Patch Changes

- Updated dependencies [8811d2c]
- Updated dependencies [8a616d9]
  - @atrib/verify@0.14.0
  - @atrib/mcp@0.25.1

## 0.1.8

### Patch Changes

- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0
  - @atrib/verify@0.13.2

## 0.1.7

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0
  - @atrib/verify@0.13.1

## 0.1.6

### Patch Changes

- Updated dependencies [ffa7378]
  - @atrib/verify@0.13.0

## 0.1.5

### Patch Changes

- Updated dependencies [f98f932]
  - @atrib/verify@0.12.4

## 0.1.4

### Patch Changes

- Updated dependencies [f16d2dc]
  - @atrib/mcp@0.23.0
  - @atrib/verify@0.12.3

## 0.1.3

### Patch Changes

- Updated dependencies [71b756d]
  - @atrib/verify@0.12.2

## 0.1.2

### Patch Changes

- Updated dependencies [0678e07]
  - @atrib/verify@0.12.1

## 0.1.1

### Patch Changes

- Updated dependencies [d3dfaf7]
  - @atrib/verify@0.12.0

## 0.1.0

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
  - @atrib/verify@0.11.0

## 0.0.9

### Patch Changes

- 2a58186: Reject contradictory action-gate entries during signing and verification. Add
  precomputed digests and truthful not-executed outcomes for split-phase hosts.

## 0.0.8

### Patch Changes

- Updated dependencies [4c2510d]
  - @atrib/verify@0.10.0

## 0.0.7

### Patch Changes

- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
  - @atrib/verify@0.9.0
  - @atrib/mcp@0.21.0

## 0.0.6

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0
  - @atrib/verify@0.8.3

## 0.0.5

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1

## 0.0.4

### Patch Changes

- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0

## 0.0.3

### Patch Changes

- 236d65f: Tighten the public README copy around action-gate continuity and follow-up workflows.

## 0.0.2

### Patch Changes

- Fix npm README and package metadata after the first publish.

## 0.0.1

### Patch Changes

- Add host-owned action gate helpers for signing policy decisions and outcomes
  before high-impact agent actions run.
