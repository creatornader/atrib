# @atrib/summarize

## 0.7.2

### Patch Changes

- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3

## 0.7.1

### Patch Changes

- Updated dependencies [3b4f04d]
  - @atrib/mcp@0.30.2

## 0.7.0

### Minor Changes

- 2ee694b: New setting `ATRIB_SUMMARIZE_API_KEY_COMMAND`: a shell command that prints the LLM API key, so the key can stay in a keychain or password manager instead of a file or the host config. It is used after `ATRIB_SUMMARIZE_API_KEY` and before the provider env vars and cache files. If the command fails or prints nothing, the tool returns a warning and does not fall back.

  A key from any source that holds spaces, line breaks or non-ASCII characters is now refused with a warning.

### Patch Changes

- Updated dependencies [de060f4]
  - @atrib/mcp@0.30.1

## 0.6.5

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/mcp@0.30.0

## 0.6.4

### Patch Changes

- c111db7: Walks, traces and summaries no longer reread and rehash the whole local mirror on every call. `@atrib/mcp` adds `loadMirrorRowIndex` and `clearMirrorRowIndex`, an in-memory index of each mirror row's hash, context_id, timestamp, `informed_by` and byte position that scans only appended bytes and reads full rows on demand. `@atrib/recall`'s walk tools and `@atrib/summarize` use it, so one process indexes the mirror once. On a 372 MB mirror this takes atribd's startup probes from four full loads (about 12 s with the daemon blocked) to one, and later walks and summaries from about 3 s to milliseconds (tens of milliseconds right after a new record), for about 90 MB of heap. A row that cannot be parsed is still skipped on its own.
- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0

## 0.6.3

### Patch Changes

- Updated dependencies [f30631d]
  - @atrib/mcp@0.28.0

## 0.6.2

### Patch Changes

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1

## 0.6.1

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0

## 0.6.0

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

## 0.5.5

### Patch Changes

- Updated dependencies [27f9b95]
- Updated dependencies [5d51ea6]
  - @atrib/mcp@0.25.2

## 0.5.4

### Patch Changes

- 8a616d9: Align MCP client/server 2.3.1, Node transport 2.1.1, legacy SDK 1.32.1 and Zod 4.6.6 dependencies. Declare Zod 4 explicitly for the wrapper so fresh consumers match workspace validation.
- Updated dependencies [8a616d9]
  - @atrib/mcp@0.25.1

## 0.5.3

### Patch Changes

- c4b6d5a: Install Zod v4 with the standalone MCP servers so fresh npm installs can register their tools and negotiate MCP 2026-07-28.

## 0.5.2

### Patch Changes

- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0

## 0.5.1

### Patch Changes

- 33c9e34: Negotiate the 2026-07-28 MCP protocol on every standalone stdio executable.

## 0.5.0

### Minor Changes

- fc4f351: Migrate maintained MCP servers, clients, and the primitive runtime to the v2 SDK split. atribd now negotiates dev.atrib/attribution receipts on stateless v2 tool calls. The retired primitives HTTP entry point delegates to atribd's stateless host.

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0

## 0.4.25

### Patch Changes

- Updated dependencies [f16d2dc]
  - @atrib/mcp@0.23.0

## 0.4.24

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/mcp@0.22.0

## 0.4.23

### Patch Changes

- Updated dependencies [c8f2fb2]
  - @atrib/mcp@0.21.0

## 0.4.22

### Patch Changes

- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0

## 0.4.21

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1

## 0.4.20

### Patch Changes

- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0

## 0.4.19

### Patch Changes

- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1

## 0.4.18

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0

## 0.4.17

### Patch Changes

- 7ffd086: Publish active-session profile fallback and trace wording updates.

  `@atrib/mcp` now resolves Codex thread IDs and profile-scoped active-session files for host-owned primitive runtimes. `@atrib/emit` documents and carries the same context inputs. The read primitives align package docs and output wording with chronology plus declared relationship traces.

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6

## 0.4.16

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5

## 0.4.15

### Patch Changes

- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4

## 0.4.14

### Patch Changes

- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3

## 0.4.13

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2

## 0.4.12

### Patch Changes

- Updated dependencies [5ee04c5]
  - @atrib/mcp@0.17.1

## 0.4.11

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0

## 0.4.10

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1

## 0.4.9

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0

## 0.4.8

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1

## 0.4.7

### Patch Changes

- 92352be: Add explicit npm author, homepage, and keyword metadata to the cognitive MCP packages.

## 0.4.6

### Patch Changes

- 8ad7158: Add OpenInference sidecar content for cognitive recall.

  `@atrib/openinference` now mirrors span payloads as local-only sidecar content for recall, trace, and summarize while signed records stay canonical. `@atrib/mcp` exposes shared sidecar normalization helpers, and the read primitives consume normalized wrapper and OpenInference content. The OpenInference processors now resolve custom chain roots against the actual signed `context_id`, including spans that use `session.id`.

  OpenInference args/result commitments now hash verifier-compatible JCS material: JSON strings are parsed before hashing, while non-JSON strings are hashed as JCS string values. This lets `@atrib/verify` replay `args_hash` and `result_hash` from supplied body material. Integration coverage now includes a dual-export OTLP smoke, body-commitment replay, richer recall queries over OpenInference sidecars, and a negative guard that generic OTel parent-child nesting does not create `informed_by`.

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0

## 0.4.5

### Patch Changes

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
  - @atrib/mcp@0.14.0

## 0.4.4

### Patch Changes

- Updated dependencies [24c4331]
  - @atrib/mcp@0.13.0

## 0.4.3

### Patch Changes

- Updated dependencies [ee37209]
  - @atrib/mcp@0.12.0

## 0.4.2

### Patch Changes

- Updated dependencies [7658b17]
  - @atrib/mcp@0.11.1

## 0.4.1

### Patch Changes

- Updated dependencies [b263d91]
  - @atrib/mcp@0.11.0

## 0.4.0

### Minor Changes

- 847852f: Surface 6 of the 4th-pillar substrate-instrumentation broadening: log every
  read-primitive invocation (recall family / trace / summarize) to
  `~/.atrib/state/read-primitives/calls.jsonl` so the unified loop-closure
  analyzer can correlate PreToolUse surfacing → read calls → cognitive writes.

  `@atrib/mcp` exports two new helpers:
  - `logReadPrimitiveCall(primitive, args, handler, extractHashes)` — wraps
    any read-primitive MCP handler. On call completion (success OR error)
    it appends one jsonl line with `{invoked_at, session_id, primitive,
query_shape, result_count, elapsed_ms, sample_result_hashes[], errored}`.
    Silent-failure contract per spec [§5.8](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#58-degradation-contract): instrumentation never affects the
    primary tool path; the handler's result (or thrown error) propagates
    unchanged. `ATRIB_READ_PRIMITIVES_LOG` overrides the default path.
  - `extractRecordHashesFromMcpResult(result)` — default extractor that
    deep-walks an MCP tool response for `sha256:<64-hex>` references and
    dedupes. Most callers can pass it directly; specialized servers can
    supply a tighter extractor when they know a stricter path.

  All three read-primitive servers (`atrib-recall` — 5 sibling tools,
  `atrib-trace`, `atrib-summarize`) wrap their handlers via these helpers.
  The signed-record bytes, response shapes, and tool schemas are unchanged.

  `@atrib/recall`'s compact-mode response now ALWAYS includes `record_hash`.
  Without it, the analyzer (and any caller that wants to chain `recall_walk`
  / `recall_annotations` / `recall_revisions` / `trace` from a result) had to
  fall back on verbose mode just to obtain the primary key. Compact response
  becomes ~70 bytes larger per record; the schema gain is worth it.

  Subsequent surfaces (7: SessionStart instrumentation; 8: structured cli-spawn
  log; 9: unified analyzer) live in the operator's hook layer (not on npm)
  and consume the same jsonl shape this surface produces.

### Patch Changes

- Updated dependencies [847852f]
  - @atrib/mcp@0.10.0

## 0.3.4

### Patch Changes

- Updated dependencies [64f3c86]
  - @atrib/mcp@0.9.1

## 0.3.3

### Patch Changes

- Updated dependencies [df7b3d3]
  - @atrib/mcp@0.9.0

## 0.3.2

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

## 0.3.1

### Patch Changes

- Updated dependencies [b89d7b8]
  - @atrib/mcp@0.7.0

## 0.3.0

### Minor Changes

- e559812: Honor `ATRIB_CONTEXT_ID` environment variable as the default `context_id` for the four MCP servers when the caller omits the argument. See [D078](../DECISIONS.md#d078-mcp-servers-honor-atrib_context_id-env-as-context_id-default) for the contract. Inspect-style harnesses ([P018](../DECISIONS.md#p018-adopt-inspect-ai-as-the-track-b-harness-baseline)) can now thread a per-run [D072](../DECISIONS.md#d072-orphan-handling--synthesize-fresh-never-inherit-from-mirror-tail) `context_id` into spawned MCP subprocesses via the env block, eliminating the silent no-op that previously broke per-arm context isolation in Pattern 1 v2. Backward-compatible: explicit caller args always win; invalid env values are ignored. Per-server: `@atrib/trace` gains a new optional `context_id` tool input that scopes the walk (out-of-scope upstream records surface as dangling).

## 0.2.5

### Patch Changes

- Updated dependencies [e1f336c]
  - @atrib/mcp@0.6.2

## 0.2.4

### Patch Changes

- Updated dependencies [b16d08b]
- Updated dependencies [b16d08b]
  - @atrib/mcp@0.6.1

## 0.2.3

### Patch Changes

- Updated dependencies [eb46d66]
  - @atrib/mcp@0.6.0

## 0.2.2

### Patch Changes

- Updated dependencies [b06c720]
  - @atrib/mcp@0.5.0

## 0.2.1

### Patch Changes

- 2204434: Documentation refresh, package READMEs now reflect the post-rename names and the spec-aligned mirror filename convention.

  `@atrib/recall` ships its first README (the package was previously internal and never had a public README).

  `@atrib/emit`, `@atrib/trace`, `@atrib/summarize` README headers + body refs updated from the prior `@atrib/atrib-*` form to the `@atrib/<noun>` namespace pattern.

  `@atrib/emit` README also genericizes a 1Password example that previously referenced a specific item title.

  CHANGELOGs gain a callout explaining the version-skew between local-only workspace bumps and the first npm publish (e.g. `@atrib/emit` 0.4.0 was the first npm publish even though 0.2.0 + 0.3.0 entries appear in the changelog from the workspace-private period).

  No code changes, purely docs + metadata for npmjs.com surface accuracy.

> **Pre-0.2.0 versions exist in this changelog but were never published to npm.**
> The package was renamed from `@atrib/atrib-summarize` to `@atrib/summarize` and flipped public on 2026-05-05; prior bumps were workspace-private. The first npm-published version is 0.2.0.

## 0.2.0

### Minor Changes

- c35127f: Publish the 4 cognitive-primitive MCP servers to npm.

  These were previously workspace-private (developers ran them from source). They now ship as installable npm packages so any agent runtime can pull them in directly.

  `@atrib/emit`, producer-side: agents sign explicit observations, annotations, and revisions beyond what middleware auto-signs.

  `@atrib/recall`, consumer-side: agents query their own provable past from the local signed-record mirror with per-record signature verification. Defaults to `~/.atrib/records/mcp-wrap-claude-code.jsonl`; override via `ATRIB_RECORD_FILE` env.

  `@atrib/trace`, consumer-side: walks `informed_by` chains backward from a record_hash to surface the reasoning chain that produced it.

  `@atrib/summarize`, consumer-side: synthesizes a narrative across N records via an OpenAI-compatible LLM so agents read context, not raw record bytes.

  Naming convention rationale: package names dropped the redundant `@atrib/atrib-` prefix in favor of `@atrib/<noun>` (per the `@atrib/<noun>` namespace pattern already used by `@atrib/mcp`, `@atrib/agent`, `@atrib/verify`, etc). Binary names retained the `atrib-<noun>` form to preserve operator hook-script compatibility, package rename only, no binary rename.

  Also adopted: the local mirror filename convention `<wrapper-name>-<agent>.jsonl` per spec [§5.9](../../atrib-spec.md#59-local-mirror-conventions) with the default wrapper name `mcp-wrap`. `@atrib/recall`'s default mirror path picks up this convention; existing wrappers using a different `name` config value should override `ATRIB_RECORD_FILE` accordingly.

## 0.1.2

### Patch Changes

- Updated dependencies [b22913a]
  - @atrib/mcp@0.4.0

## 0.1.1

### Patch Changes

- Updated dependencies [03fe031]
  - @atrib/mcp@0.3.0
