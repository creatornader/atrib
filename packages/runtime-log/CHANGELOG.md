# @atrib/runtime-log

## 0.7.7

### Patch Changes

- @atrib/verify@0.20.1

## 0.7.6

### Patch Changes

- Updated dependencies [07ef734]
  - @atrib/verify@0.20.0

## 0.7.5

### Patch Changes

- Updated dependencies [c50cc20]
- Updated dependencies [de060f4]
  - @atrib/verify@0.19.0

## 0.7.4

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/verify@0.18.0

## 0.7.3

### Patch Changes

- @atrib/verify@0.17.1

## 0.7.2

### Patch Changes

- Updated dependencies [142343d]
- Updated dependencies [74f2528]
- Updated dependencies [f7bc42c]
  - @atrib/verify@0.17.0

## 0.7.1

### Patch Changes

- Updated dependencies [38a9435]
- Updated dependencies [2509ffc]
  - @atrib/verify@0.16.0

## 0.7.0

### Minor Changes

- 859cc54: The Buzz observer source no longer returns decrypted payloads by default. `telemetry.payload` is now optional and present only with `include_payloads: true`, with `nsec1...` values redacted. `plaintext_hash` still covers the original decrypted object.

### Patch Changes

- @atrib/verify@0.15.2

## 0.6.1

### Patch Changes

- @atrib/verify@0.15.1

## 0.6.0

### Minor Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.

### Patch Changes

- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
  - @atrib/verify@0.15.0

## 0.5.4

### Patch Changes

- Updated dependencies [ea023f3]
- Updated dependencies [bd922cc]
  - @atrib/verify@0.14.1

## 0.5.3

### Patch Changes

- Updated dependencies [8811d2c]
  - @atrib/verify@0.14.0

## 0.5.2

### Patch Changes

- @atrib/verify@0.13.2

## 0.5.1

### Patch Changes

- @atrib/verify@0.13.1

## 0.5.0

### Minor Changes

- e55f99a: Add a source-neutral cursor-bound observation adapter contract and a Codex
  rollout JSONL profile with exact-byte commitments, explicit coverage and gaps,
  and no automatic execution or semantic-state claims.

## 0.4.2

### Patch Changes

- Updated dependencies [ffa7378]
  - @atrib/verify@0.13.0

## 0.4.1

### Patch Changes

- Updated dependencies [f98f932]
  - @atrib/verify@0.12.4

## 0.4.0

### Minor Changes

- f16d2dc: Add a public Buzz NIP-AO observer runtime-log source with live capture loading, complete decrypted-object commitments, and explicit process-sequence gap policy.

### Patch Changes

- @atrib/verify@0.12.3

## 0.3.0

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

## 0.2.2

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.

## 0.2.1

### Patch Changes

- 09448bd: Update npm keywords so package metadata favors ecosystem discovery terms and keeps atrib-specific terms for family grouping.

## 0.2.0

### Minor Changes

- 9c2e567: Add runtime-log proof manifest helpers for host-owned agent run windows.
