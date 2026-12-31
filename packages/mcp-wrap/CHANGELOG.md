# @atrib/mcp-wrap

## 0.14.7

### Patch Changes

- 3575c9a: A wrapped transaction tool whose upstream server returns an unfinished result, such as `resultType: "input_required"`, under an MCP protocol version before 2026-07-28 is now recorded as a `tool_call`. The MCP client removes `resultType` from the response under those versions, so `createAtribProxy` and `atrib-wrap` signed a `transaction`. The proxy now reads the field from the upstream's raw response. The result returned to the caller is unchanged. See [D200](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d200-only-a-completed-payment-is-emitted-as-a-transaction).
- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3

## 0.14.6

### Patch Changes

- Updated dependencies [3b4f04d]
  - @atrib/mcp@0.30.2

## 0.14.5

### Patch Changes

- 1d45dd5: The missing-key message now says `atrib-id keygen`, the protocol key tool's new command name in `@atrib/cli` 0.5.0.
- Updated dependencies [de060f4]
  - @atrib/mcp@0.30.1

## 0.14.4

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/mcp@0.30.0

## 0.14.3

### Patch Changes

- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0

## 0.14.2

### Patch Changes

- Updated dependencies [f30631d]
  - @atrib/mcp@0.28.0

## 0.14.1

### Patch Changes

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1

## 0.14.0

### Minor Changes

- 5280751: Add a local signer socket key source ([D190](../DECISIONS.md#d190-a-local-signer-socket-is-a-final-key-source)). `@atrib/mcp` exports `createSignerSocket` and `signerSocketFromEnv`. A producer sends each unsigned record over a Unix socket to a host signer and accepts the signature only if it verifies under the pinned `ATRIB_SIGNER_PUBKEY`. The `atrib()` middleware and `createInProcessLocalSubstrateCoordinator()` take the client as a `signer` option, so the seed never enters those processes. `@atrib/attest`, `@atrib/mcp-wrap`, the local substrate host, `@atrib/memory-tool` and `@atrib/action-gate` treat a set `ATRIB_SIGNER_SOCK` as their only environment key source, with no seed fallback; `@atrib/memory-tool` and `@atrib/action-gate` also accept an explicit `signer`. `ResolvedKey` from `@atrib/attest` and `@atrib/mcp-wrap` is now a union; callers reading the seed must check `source !== 'signer-socket'` first. `CreateInProcessLocalSubstrateCoordinatorOptions.creatorKey` is now optional, `signActionGateDecision()` and `signActionGateOutcome()` take `privateKey` or `signer`, and `resolveActionGatePrivateKey()` throws instead of reading `ATRIB_PRIVATE_KEY` while `ATRIB_SIGNER_SOCK` is set.

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0

## 0.13.0

### Minor Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.
- ca2debb: Retain transaction records whose creator signature appears in signers when loading local mirrors. Keep signature verification on recalled records.

  Both packages expose record types through their public APIs. Callers must handle
  optional `content_id` and transactions with a creator signer but no top-level
  `signature`. The stable `@atrib/recall` API takes a major release for this source
  compatibility break. The `0.x` `@atrib/mcp-wrap` API takes a minor release.

### Patch Changes

- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
  - @atrib/mcp@0.26.0

## 0.12.4

### Patch Changes

- Updated dependencies [27f9b95]
- Updated dependencies [5d51ea6]
  - @atrib/mcp@0.25.2

## 0.12.3

### Patch Changes

- 8a616d9: Align MCP client/server 2.3.1, Node transport 2.1.1, legacy SDK 1.32.1 and Zod 4.6.6 dependencies. Declare Zod 4 explicitly for the wrapper so fresh consumers match workspace validation.
- Updated dependencies [8a616d9]
  - @atrib/mcp@0.25.1

## 0.12.2

### Patch Changes

- d5939c5: Run the filesystem smoke through the stable MCP 2026-07-28 client.
- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0

## 0.12.1

### Patch Changes

- f169af8: Negotiate the MCP protocol era on the wrapper's outer stdio boundary.

## 0.12.0

### Minor Changes

- fc4f351: Migrate maintained MCP servers, clients, and the primitive runtime to the v2 SDK split. atribd now negotiates dev.atrib/attribution receipts on stateless v2 tool calls. The retired primitives HTTP entry point delegates to atribd's stateless host.

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0

## 0.11.1

### Patch Changes

- Updated dependencies [f16d2dc]
  - @atrib/mcp@0.23.0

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

## 0.10.3

### Patch Changes

- Updated dependencies [c8f2fb2]
  - @atrib/mcp@0.21.0

## 0.10.2

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0

## 0.10.1

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1

## 0.10.0

### Minor Changes

- 3c8e63d: Add the `extensionAttribution` config flag per [D141](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d141-devatribattribution-first-class-mcp-extension-sep-2133), letting the wrapper declare the `dev.atrib/attribution` extension on behalf of any upstream server; wrapping behavior is unchanged when the flag is unset.

### Patch Changes

- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0

## 0.9.1

### Patch Changes

- 44bc84d: Raise the local-substrate coordinator default timeout to 1500 ms and reuse cached local mirror hash scans across repeated unresolved reference checks. `@atrib/mcp-wrap` now includes lookup timing fields when it drops unresolved `informed_by` candidates.
- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1

## 0.9.0

### Minor Changes

- e700e1a: Add opt-in startup-spawn local-substrate commit mode. `@atrib/mcp` can send a post-success `sign_record` commit request to a coordinator and skip its local log-submission queue after the returned `record_hash` matches. `@atrib/mcp-wrap` exposes the path through `localSubstrate.mode = "commit"` while keeping shadow mode as the default.

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0

## 0.8.1

### Patch Changes

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6

## 0.8.0

### Minor Changes

- 986c930: Add injected upstream transport support so host-owned MCP runtimes can wrap in-process servers without spawning stdio children.

## 0.7.5

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5

## 0.7.4

### Patch Changes

- c738147: Add opt-in local substrate shadow wiring for startup-spawn wrappers. `@atrib/mcp`
  now accepts a transport-backed shadow option that sends the exact unsigned record
  body to a coordinator with `mode: "shadow_probe"`, compares the returned hash to
  the local signer, and keeps local signing, mirror append, outbound context, and
  queue submission authoritative. `@atrib/mcp-wrap` exposes the first JSON config
  path through an HTTP endpoint and logs each shadow attempt for rollout checks.
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4

## 0.7.3

### Patch Changes

- 3de7d59: Shut down stdio wrappers when host stdin closes, the parent process exits, or the wrapper is reparented after a host restart. Make MCP proxy close idempotent so duplicate lifecycle events do not turn cleanup into a new error.
- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3

## 0.7.2

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2

## 0.7.1

### Patch Changes

- 5ee04c5: Bound configured `informedByPaths` validation.

  The wrapper still checks its configured mirror first, then sibling local mirrors
  and log lookup per [D116](../DECISIONS.md#d116-producer-side-informed_by-validation-is-source-aware).
  The sibling mirror scan now has a 500ms budget so a cold or large dogfood mirror
  cannot stall the wrapped tool path. Timed-out lookups are treated as unvalidated
  refs and dropped before signing.

- Updated dependencies [5ee04c5]
  - @atrib/mcp@0.17.1

## 0.7.0

### Minor Changes

- 80310e7: Add `buildSubagentProducerEnv()` for same-session agent-to-subagent handoff.

  The helper builds the canonical child producer env bundle with `ATRIB_CONTEXT_ID`,
  `ATRIB_CHAIN_TAIL_<context_id>`, and `ATRIB_PARENT_RECORD_HASH` so adapters do
  not hand-copy the parent-child threading rules.

  Add source-aware `informed_by` validation hooks and shared record-reference
  resolution through local mirrors plus log lookup. `@atrib/mcp-wrap` now uses the
  resolver for configured `informedByPaths`, and `@atrib/emit` reuses the shared
  resolver implementation.

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0

## 0.6.2

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1

## 0.6.1

### Patch Changes

- 64d97b6: Add the Anthropic Memory Tool handler wrapper and a filesystem smoke for the generic MCP wrapper.

## 0.6.0

### Minor Changes

- 114248a: Add opt-in producer archive submission after log proof, pass archive config through the generic MCP wrapper, and expose an HTTP-backed DPoP replay-cache adapter for shared deployment state.

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0

## 0.5.0

### Minor Changes

- c2ea30d: Add harness context resolution and structured informed_by controls for long-lived wrappers. `@atrib/mcp-wrap` now keeps broad hash scanning off by default, so wrappers only sign provenance links from explicit paths unless an operator opts into free-text detection.

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1

## 0.4.11

### Patch Changes

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0

## 0.4.10

### Patch Changes

- cd149be: Add [D104](../DECISIONS.md#d104-parent-child-threading-uses-atrib_parent_record_hash) parent-child `informed_by` threading through `ATRIB_PARENT_RECORD_HASH`.

  `@atrib/mcp` now validates the env value with a shared record-hash helper and applies it to the first successful wrapper-signed child record. `@atrib/emit` uses the same helper for explicit emit records, and `@atrib/mcp-wrap` documents the inherited wrapper behavior.

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
  - @atrib/mcp@0.14.0

## 0.4.9

### Patch Changes

- Updated dependencies [24c4331]
  - @atrib/mcp@0.13.0

## 0.4.8

### Patch Changes

- Updated dependencies [ee37209]
  - @atrib/mcp@0.12.0

## 0.4.7

### Patch Changes

- c0e0b4d: Expose `@atrib/mcp` disclosure controls in wrapper config so operators can opt wrapped MCP servers into signed `tool_name`, `args_hash`, and `result_hash` fields without writing a custom wrapper.

## 0.4.6

### Patch Changes

- Updated dependencies [7658b17]
  - @atrib/mcp@0.11.1

## 0.4.5

### Patch Changes

- Updated dependencies [b263d91]
  - @atrib/mcp@0.11.0

## 0.4.4

### Patch Changes

- Updated dependencies [847852f]
  - @atrib/mcp@0.10.0

## 0.4.3

### Patch Changes

- Updated dependencies [64f3c86]
  - @atrib/mcp@0.9.1

## 0.4.2

### Patch Changes

- Updated dependencies [df7b3d3]
  - @atrib/mcp@0.9.0

## 0.4.1

### Patch Changes

- Updated dependencies [ec688d0]
  - @atrib/mcp@0.8.0

## 0.4.0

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

## 0.3.4

### Patch Changes

- Updated dependencies [e1f336c]
  - @atrib/mcp@0.6.2

## 0.3.3

### Patch Changes

- Updated dependencies [b16d08b]
- Updated dependencies [b16d08b]
  - @atrib/mcp@0.6.1

## 0.3.2

### Patch Changes

- Updated dependencies [eb46d66]
  - @atrib/mcp@0.6.0

## 0.3.1

### Patch Changes

- Updated dependencies [b06c720]
  - @atrib/mcp@0.5.0

## 0.3.0

### Minor Changes

- b22913a: Annotates pipeline and auto-detect informed_by from args.

  `@atrib/mcp` adds:
  - `autoDetectInformedByFromArgs?: boolean` option on `AtribOptions` (default `false`). When `true`, the middleware scans tool-call params for `sha256:<64hex>` substrings (skipping the `chain_root` field) and merges them with the explicit `informedBy` callback result, lex-sorted per spec [§1.2.5](../../atrib-spec.md#125-informed_by). Records with auto-detected references gain INFORMED_BY graph edges automatically.
  - `SHA256_REF_PATTERN`, `SHA256_REF_GLOBAL_PATTERN`, and `extractRecordHashes(value)` exported from the package root. These are co-located so producer-side consumers (middleware, atrib-emit, out-of-tree wrappers) share one definition. Drift between them would silently produce records with inconsistent reference detection.
  - Three previously-internal `EVENT_TYPE_*_URI` constants now re-exported from the package root: `EVENT_TYPE_DIRECTORY_ANCHOR_URI`, `EVENT_TYPE_ANNOTATION_URI`, `EVENT_TYPE_REVISION_URI`. The other three were already exported.

  `atrib-emit` adds:
  - Top-level `annotates` field on the `emit` tool input schema (`sha256:<64-hex>`). REQUIRED when `event_type` is the annotation URI; FORBIDDEN on any other event_type, per spec [§1.2.7](../../atrib-spec.md#127-annotates) / [D058](../../DECISIONS.md#d058-promote-annotation-to-atrib-normative-event_type-byte-0x05). Validation surfaces as warnings-only response per [§5.8](../../atrib-spec.md#58-degradation-contract) rather than producing a malformed signed record.
  - `BuildEmitRecordInput.annotates` flows through to the signed `AtribRecord`.

  `@atrib/mcp-wrap` defaults `autoDetectInformedByFromArgs: true` so wrapper consumers (Claude Code, Cursor, generic stdio hosts) get auto-detect for free without explicit middleware configuration.

### Patch Changes

- Updated dependencies [b22913a]
  - @atrib/mcp@0.4.0

## 0.2.0

### Minor Changes

- 03fe031: Extend the local mirror with an optional pre-sign payload sidecar.

  The local jsonl mirror previously stored only the bare signed AtribRecord, so consumers (recall, atrib-trace, atrib-summarize) saw only event_type + hashes, never the semantic content (tool name, args, result, observation payload) the record's content_id / args_hash / result_hash COMMITS TO. This made the mirror impoverished relative to what an agent's own working memory needs.

  `@atrib/mcp` `AtribOptions.onRecord` now accepts an optional second argument `OnRecordSidecar` carrying `{ toolName?, args?, result? }`, the pre-sign payload context captured from the wrapped tool call. The signed record bytes are unchanged; the sidecar lives at the host's persistence layer only and is never sent to the public log (which still only sees the bare AtribRecord via the submission queue).

  `@atrib/mcp-wrap`'s `persistRecord` extends to accept the sidecar and write a new envelope shape `{ record, _local?, written_at }` per line. `loadAutoChainSeed` tolerates BOTH the new envelope shape AND legacy bare-record entries from prior wrapper versions, fully backward-compatible. Tests cover both shapes plus mixed lines in the same file.

  This lays the groundwork for richer consumer-side tools (atrib-trace, atrib-summarize) that need semantic context to be useful, and for a future spec section formalizing the two-tier "private local + public canonical" pattern (deferred until consumer evidence informs the spec).

### Patch Changes

- Updated dependencies [03fe031]
  - @atrib/mcp@0.3.0

## 0.1.2

### Patch Changes

- Updated dependencies [79199ee]
- Updated dependencies [8abcb67]
- Updated dependencies [3161e59]
- Updated dependencies [a3d24f9]
- Updated dependencies [d7c806c]
  - @atrib/mcp@0.2.0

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
