# @atrib/annotate

## 2.0.9

### Patch Changes

- @atrib/attest@0.8.5

## 2.0.8

### Patch Changes

- @atrib/attest@0.8.4

## 2.0.7

### Patch Changes

- @atrib/attest@0.8.3

## 2.0.6

### Patch Changes

- @atrib/attest@0.8.2

## 2.0.5

### Patch Changes

- @atrib/attest@0.8.1

## 2.0.4

### Patch Changes

- Updated dependencies [f5b3d98]
  - @atrib/attest@0.8.0

## 2.0.3

### Patch Changes

- Updated dependencies [f30631d]
  - @atrib/attest@0.7.0

## 2.0.2

### Patch Changes

- @atrib/attest@0.6.1

## 2.0.1

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/attest@0.6.0

## 2.0.0

### Major Changes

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
  - @atrib/attest@0.5.0

## 1.1.5

### Patch Changes

- Updated dependencies [5d51ea6]
  - @atrib/attest@0.4.5

## 1.1.4

### Patch Changes

- 8a616d9: Align MCP client/server 2.3.1, Node transport 2.1.1, legacy SDK 1.32.1 and Zod 4.6.6 dependencies. Declare Zod 4 explicitly for the wrapper so fresh consumers match workspace validation.
- Updated dependencies [8a616d9]
  - @atrib/attest@0.4.4

## 1.1.3

### Patch Changes

- Updated dependencies [c4b6d5a]
  - @atrib/attest@0.4.3

## 1.1.2

### Patch Changes

- @atrib/attest@0.4.2

## 1.1.1

### Patch Changes

- 33c9e34: Negotiate the 2026-07-28 MCP protocol on every standalone stdio executable.
- Updated dependencies [33c9e34]
  - @atrib/attest@0.4.1

## 1.1.0

### Minor Changes

- fc4f351: Migrate maintained MCP servers, clients, and the primitive runtime to the v2 SDK split. atribd now negotiates dev.atrib/attribution receipts on stateless v2 tool calls. The retired primitives HTTP entry point delegates to atribd's stateless host.

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/attest@0.4.0

## 1.0.3

### Patch Changes

- Updated dependencies [22ec7eb]
  - @atrib/attest@0.3.1

## 1.0.2

### Patch Changes

- Updated dependencies [f16d2dc]
- Updated dependencies [f16d2dc]
  - @atrib/attest@0.3.0

## 1.0.1

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/attest@0.2.0

## 1.0.0

### Major Changes

- b40f207: The attest/recall rename ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)). `@atrib/attest` is the new write-verb home: one `attest` tool signs observations, annotations (`ref.kind: "annotates"`), and revisions (`ref.kind: "revises"`), with the legacy `emit` / `atrib-annotate` / `atrib-revise` tool names mounted as permanent aliases over the same handler; records are byte-identical in canonical form. `@atrib/recall` absorbs the trace and handoff-verification implementations and adds the `recall` read verb (shape dispatch, walk directions, and a `verification` parameter with a typed `verifier_unavailable` degradation; `@atrib/verify` becomes an optional peer). `@atrib/emit`, `@atrib/annotate`, `@atrib/revise`, `@atrib/trace`, and `@atrib/verify-mcp` become re-export shims over the new homes; every legacy binary forwards and every legacy import keeps working. The primitives runtime mounts the seventeen-tool alias-window union. Zero signed bytes change; existing mirrors and records stay valid.

### Patch Changes

- Updated dependencies [b40f207]
  - @atrib/attest@0.1.0

## 0.2.41

### Patch Changes

- 72d0f05: Make write-primitive refusals return `signed: false` and surface as MCP tool errors while signed degradations stay successful with warnings.
- Updated dependencies [c8f2fb2]
- Updated dependencies [72d0f05]
  - @atrib/mcp@0.21.0
  - @atrib/emit@0.17.3

## 0.2.40

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0
  - @atrib/emit@0.17.2

## 0.2.39

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1
  - @atrib/emit@0.17.1

## 0.2.38

### Patch Changes

- Updated dependencies [3c8e63d]
- Updated dependencies [3c8e63d]
  - @atrib/emit@0.17.0
  - @atrib/mcp@0.19.0

## 0.2.37

### Patch Changes

- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1
  - @atrib/emit@0.16.2

## 0.2.36

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0
  - @atrib/emit@0.16.1

## 0.2.35

### Patch Changes

- Updated dependencies [3a4af87]
  - @atrib/emit@0.16.0

## 0.2.34

### Patch Changes

- Updated dependencies [444a0d7]
  - @atrib/emit@0.15.3

## 0.2.33

### Patch Changes

- Updated dependencies [07b0649]
  - @atrib/emit@0.15.2

## 0.2.32

### Patch Changes

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6
  - @atrib/emit@0.15.1

## 0.2.31

### Patch Changes

- Updated dependencies [10cc623]
  - @atrib/emit@0.15.0

## 0.2.30

### Patch Changes

- 466a55c: Resolve write-primitive signing keys lazily on tool calls instead of during MCP server startup, and let recall be embedded without taking over stdio on import. This keeps standalone binaries compatible while allowing a private combined primitives runtime to start and list tools without waiting on keychain access.
- Updated dependencies [466a55c]
- Updated dependencies [466a55c]
  - @atrib/emit@0.14.21

## 0.2.29

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5
  - @atrib/emit@0.14.20

## 0.2.28

### Patch Changes

- 3a83ab3: Add opt-in local-substrate shadow probes to the emit signing path. The direct emit path remains authoritative while `handleEmit`, `emitInProcess`, `atrib-emit-cli`, annotate, and revise can send the exact unsigned record body to a P042 coordinator for non-blocking hash comparison.
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [3a83ab3]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4
  - @atrib/emit@0.14.19

## 0.2.27

### Patch Changes

- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3
  - @atrib/emit@0.14.18

## 0.2.26

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2
  - @atrib/emit@0.14.17

## 0.2.25

### Patch Changes

- Updated dependencies [5ee04c5]
- Updated dependencies [5ee04c5]
  - @atrib/emit@0.14.16
  - @atrib/mcp@0.17.1

## 0.2.24

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0
  - @atrib/emit@0.14.15

## 0.2.23

### Patch Changes

- Updated dependencies [64490ba]
  - @atrib/emit@0.14.14

## 0.2.22

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1
  - @atrib/emit@0.14.13

## 0.2.21

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0
  - @atrib/emit@0.14.12

## 0.2.20

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1
  - @atrib/emit@0.14.11

## 0.2.19

### Patch Changes

- 92352be: Add explicit npm author, homepage, and keyword metadata to the cognitive MCP packages.
- Updated dependencies [92352be]
  - @atrib/emit@0.14.10

## 0.2.18

### Patch Changes

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0
  - @atrib/emit@0.14.9

## 0.2.17

### Patch Changes

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
  - @atrib/mcp@0.14.0
  - @atrib/emit@0.14.8

## 0.2.16

### Patch Changes

- Updated dependencies [24c4331]
  - @atrib/mcp@0.13.0
  - @atrib/emit@0.14.7

## 0.2.15

### Patch Changes

- Updated dependencies [ee37209]
  - @atrib/mcp@0.12.0
  - @atrib/emit@0.14.6

## 0.2.14

### Patch Changes

- Updated dependencies [7658b17]
  - @atrib/mcp@0.11.1
  - @atrib/emit@0.14.5

## 0.2.13

### Patch Changes

- Updated dependencies [b263d91]
  - @atrib/mcp@0.11.0
  - @atrib/emit@0.14.4

## 0.2.12

### Patch Changes

- Updated dependencies [847852f]
  - @atrib/mcp@0.10.0
  - @atrib/emit@0.14.3

## 0.2.11

### Patch Changes

- Updated dependencies [64f3c86]
  - @atrib/mcp@0.9.1
  - @atrib/emit@0.14.2

## 0.2.10

### Patch Changes

- Updated dependencies [df7b3d3]
  - @atrib/mcp@0.9.0
  - @atrib/emit@0.14.1

## 0.2.9

### Patch Changes

- 1d5bbf4: Per-server `producer` label in the mirror sidecar.

  `handleEmit` and `emitInProcess` now accept an optional `producer` field that
  routes to the sidecar's `_local.producer` slot. Defaults to `'atrib-emit'`
  for the bare server path, `'atrib-emit-cli'` for the CLI binary, and the
  specialized wrappers (`@atrib/annotate`, `@atrib/revise`) pass their own
  identity so mirror consumers can bucket records by emitter without
  inspecting envelopes.

  The `atrib-emit-cli` envelope gains an optional `producer` field for
  hook-class callers that want finer attribution (e.g.
  `'claude-hooks-builtin-2b'`, `'claude-hooks-mcp-2a'`); when omitted the
  CLI defaults to `'atrib-emit-cli'`.

  No wire-format change. The signed `AtribRecord` bytes are unchanged; only
  the sidecar metadata varies.

- Updated dependencies [1d5bbf4]
  - @atrib/emit@0.14.0

## 0.2.8

### Patch Changes

- ec688d0: Harness session-id discovery for cognitive-primitive MCP servers
  ([D083](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d083-harness-session-id-discovery-extends-d078-for-cognitive-primitive-mcp-servers)).

  Extends [D078](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d078-mcp-servers-honor-atrib_context_id-env-as-context_id-default)'s
  `ATRIB_CONTEXT_ID` env-var default with a second fallback layer: when
  `ATRIB_CONTEXT_ID` is unset or invalid, derive a deterministic 32-hex
  context_id from a registered harness env var (e.g. `CLAUDE_CODE_SESSION_ID`).

  `@atrib/mcp` now exports `resolveEnvContextId()` and the
  `KNOWN_HARNESS_DISCOVERIES` registry. The four cognitive-primitive MCP
  servers (`@atrib/emit`, `@atrib/recall`, `@atrib/trace`, `@atrib/summarize`)
  consume the helper as their env-default resolution point. `@atrib/annotate`
  and `@atrib/revise` inherit the behavior transparently via `handleEmit`
  delegation. No spec change; signed records are byte-identical.

  Closes the steady-state orphan-singleton-chain class for Claude Code MCP
  children. Adding a new harness is a one-entry edit to
  `KNOWN_HARNESS_DISCOVERIES`.

- Updated dependencies [ec688d0]
  - @atrib/mcp@0.8.0
  - @atrib/emit@0.13.1

## 0.2.7

### Patch Changes

- Updated dependencies [71a2344]
  - @atrib/emit@0.13.0

## 0.2.6

### Patch Changes

- Updated dependencies [197b52c]
  - @atrib/emit@0.12.0

## 0.2.5

### Patch Changes

- Updated dependencies [b34a995]
  - @atrib/emit@0.11.2

## 0.2.4

### Patch Changes

- Updated dependencies [6c6209d]
  - @atrib/emit@0.11.1

## 0.2.3

### Patch Changes

- Updated dependencies [952dbfa]
  - @atrib/emit@0.11.0

## 0.2.2

### Patch Changes

- Updated dependencies [b89d7b8]
  - @atrib/mcp@0.7.0
  - @atrib/emit@0.10.0

## 0.2.1

### Patch Changes

- Updated dependencies [15890e6]
  - @atrib/emit@0.9.0

## 0.2.0

### Minor Changes

- 29641cb: [D079](../DECISIONS.md#d079-the-six-core-cognitive-primitives--atribs-agent-facing-surface): ship `@atrib/annotate` and `@atrib/revise` as the dedicated MCP packages for atrib's cognitive primitives #2 (annotation) and #3 (revision). Each exposes one monomorphic MCP tool with a narrow Zod schema enforcing the spec's required fields per the annotation / revision event_types. Both packages depend on `@atrib/emit` for the canonical signing + chain composition + JSONL mirror pipeline; a verifier MUST NOT distinguish records signed via these tools from those signed via `@atrib/emit`'s polymorphic surface. `@atrib/emit` adds public exports for `handleEmit`, `resolveKey`, and the input/output types so downstream specialized writers can wrap the canonical pipeline cleanly.

### Patch Changes

- Updated dependencies [29641cb]
  - @atrib/emit@0.8.0
