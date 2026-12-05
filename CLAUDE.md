# atrib: the protocol for verifiable agent actions

## What this is

atrib makes the actions an AI agent takes provable. Every agent action becomes a signed, chain-linked record committed to a public Merkle log. Downstream consumers (the agent itself, merchants, auditors, other agents) can independently verify what happened without trusting any operator.

Product teams can put that record in the action path. A host can check an action before it runs, and later work can carry the signed context forward. atrib records tool calls (MCP via `@atrib/mcp-wrap`, framework-native via `@atrib/agent` or `@atrib/openinference`), transactions (six payment-related completion cases per the [payments profile](docs/payments-profile.md): ACP, UCP, x402, MPP, AP2, a2a-x402), and the agent's own intentional records and reads through the two cognitive verbs: `attest` (write: observation by default, annotation via `ref.kind: "annotates"`, revision via `ref.kind: "revises"`) and `recall` (read: shape-dispatched lookups, lineage walks, and handoff verification). The seven legacy primitive names (`emit`, `atrib-annotate`, `atrib-revise`, the `recall_*` family, `trace`, `summarize`, `atrib-verify`) stay mounted as permanent aliases over the same handlers per [D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse); records are byte-identical either way.

The same substrate supports agent recall, third-party audit, commerce settlement, handoffs, and controlled high-impact actions when a harness or runtime puts atrib records in the action path. atrib sits between identity (DIF/W3C) and payment or commerce surfaces (ACP/UCP/x402/MPP/AP2). It also makes post-hoc claims about agent activity provable.

When explaining the graph, keep the
[D118](DECISIONS.md#d118-primary-trace-path-is-a-presentation-rule-over-trace-and-chain)
framing stable: atrib has one graph with two reading planes. The chronology
plane records event history and continuity. The declared-relationship plane
records signed claims about which records informed, anchored, annotated, or
revised other records. `/v1/chain` and `/v1/trace` are projections over that
graph, and the explorer primary trace path is a product presentation rule over
both projections.

The canonical protocol identity used across the README top, spec abstract, root
package metadata, and GitHub repo description:

- **Headline:** Verifiable agent actions.
- **Sub-line:** Every action becomes signed context for the next.
- **Tagline:** Agents that reason from a past they can prove.

The GitHub repo description adds the concrete proof mechanism: `Ed25519
signatures, Merkle log proofs, independently verifiable by anyone.`

Product docs and README sections can use the commercial frame when they explain
host integrations. In that context, atrib records can sit in the action path, so
a host can check actions before they run and later sessions, agents, teams,
organizations, and protocols can verify what carried forward. Do not put that
commercial framing in the spec abstract or GitHub repo description unless the
protocol identity itself changes.

When a public contribution needs to distinguish the commercial app from this
open substrate, call the app `atrib` and this substrate `atrib protocol`.
`atrib Workflows` is historical product language, not a forward-facing product
name. Keep commercial-app claims within their proved boundary.

The complete protocol specification is in `atrib-spec.md` ([§0](atrib-spec.md#0-foundations)-[§7](atrib-spec.md#7-harness-integration-patterns)). The technical architecture overview is in `ARCHITECTURE.md`. Read the spec before making any implementation decisions.

## Repository structure

```
atrib/
  .github/
    scripts/check-log-smoke.mjs # Shared public log smoke checker for deploy and scheduled workflows
  README.md # Public-facing project description (developer entry point)
  STATUS.md # Implementation status: deployed services, package census, protocol surface implemented
  CLAUDE.md # THIS FILE: hub doc, conventions, invariants
  DESIGN.md # Product design system source of truth
  atrib-spec.md # The single source of truth for the protocol
  DECISIONS.md # Architectural decision log and Pending decisions; read the entry you need there
  ARCHITECTURE.md # Technical architecture overview: trust model, protocol layers, design decisions
  PRIOR-ART.md # Prior art and standards map: every spec and protocol atrib builds on, by layer
  METRICS.md # Tiered metrics framework for the dogfood experiment
  docs/ # Guides, runsheets, research notes, ADR drafts, the MCP extension and the payments profile
  docs/evidence-profiles/ # §5.5.7 (D137) docs for the thirteen atrib-maintained evidence-envelope profiles
  scripts/
    check-doc-sync.mjs # `pnpm doc-sync` checks
    *.mjs # Other release, MCP v2, atribd and log checks, local-substrate proofs, runtime updaters
    docs-map.mjs # Docs map check, shared byte for byte with atrib's other repos
  metrics/ # Dated JSON snapshots from the log-node metrics and npm download collectors
  packages/
    mcp/ # @atrib/mcp: MCP server middleware (public)
    agent/ # @atrib/agent: Agent middleware + framework adapters (public)
    action-gate/ # @atrib/action-gate: pre-action policy gate and protected MCP execution permits (public)
    verify/ # @atrib/verify: verifier library (public)
    cli/ # @atrib/cli: keygen + Keychain key management (public)
    mcp-wrap/ # @atrib/mcp-wrap: generic config-driven MCP wrapper (public)
    directory/ # @atrib/directory: AKD-backed identity-claim directory SDK (public)
    directory-bridge/ # atrib-directory-bridge: Rust crate wrapping facebook/akd via wasm-bindgen
    openinference/ # @atrib/openinference: OpenTelemetry SpanProcessor for OpenInference spans (public)
    memory-tool/ # @atrib/memory-tool: Anthropic Memory Tool handler wrapper (public)
    runtime-log/ # @atrib/runtime-log: Runtime-log proof helpers (public)
    sdk/ # @atrib/sdk: consolidated client SDK with the attest and recall verbs (public)
    log-dev/ # @atrib/log-dev: in-memory dev Merkle log stub (PRIVATE, dev only)
    integration/ # @atrib/integration: cross-package tests + runnable framework examples (private)
      demo-record-surfaces.json # Machine-readable D117 demo record treatment manifest
      scripts/
        *.ts, *.mjs, *.py # Opt-in AP2 / VI, MCP/OAuth and x401 interop harnesses, generators and packed-install checks
      examples/
        <framework or proof>/ # One runnable example per supported framework and per proof
        cloudflare-agents/ # McpAgent + Agent examples; the four below are workspace packages, plus two x402 examples
          live-worker-proof/ # Real Cloudflare Worker + Durable Object server-side MCP signing proof
          live-client-proof/ # Real Cloudflare Agent.addMcpServer client-side wrapping proof
          approval-trace/ # Cloudflare Agents human-approval example with a signed audit trace
          oauth-evidence-infra/ # Cloudflare Worker reference for DPoP replay cache and OAuth introspection evidence
  python/ # atrib Python SDK (PyPI distribution `atrib`, published)
  proof-packets/ # External-facing proof artifacts generated from integration examples
  policies/ # Attribution policy templates and guide (6 templates + README)
  skills/
    atrib/SKILL.md # The atrib practice doc for agents; source of truth, symlinked into the agent skill folders
  apps/
    dashboard/ # Public explorer (D054 option 1), served from log-node's Docker image
    operating-graph/ # Open-source D178 application proof over verified local mirrors
  services/
    log/ # FUTURE: Tessera-backed Merkle log (Go), placeholder README
    log-node/ # Production Node.js Merkle log with real RFC 6962 proofs
    graph-node/ # Production Node.js graph query service
    directory-node/ # Production Node.js AKD-backed identity-claim directory service per §6.2
    archive-node/ # Production Record Body Archive Layer per §2.12
    witness-node/ # External-operator-ready checkpoint witness per §2.9, D167, and D170
    atrib-attest/ # @atrib/attest: the write-verb home (D164)
    atrib-emit/ # Legacy home of the `emit` write primitive (cognitive primitive #1 of D079)
    atrib-annotate/ # Legacy home of the `atrib-annotate` write primitive
    atrib-revise/ # Legacy home of the `atrib-revise` write primitive
    atrib-recall/ # @atrib/recall: the read-verb home (D164); the `recall` tool and the legacy read names
    atrib-trace/ # Legacy home of the `trace` / `trace_forward` read primitives
    atrib-summarize/ # MCP server for narrative synthesis across N records
    atrib-verify/ # Legacy home of the `atrib-verify` read primitive
    atrib-primitives/ # Private local MCP runtime, superseded by atribd (D148) and kept for compatibility
    atribd/ # atribd: public stateless-native local daemon (D148), published as @atrib/daemon
  spec/
    conformance/
      <section or feature>/ # Corpora by spec section (some nested, as 5.5.6/oauth) or by feature (atribd, attest-recall, ...)
```

Each entry above is one line, and long lists are collapsed. [`docs/repository-map.md`](docs/repository-map.md) keeps the full note for every directory and file. [`DECISIONS.md`](DECISIONS.md) keeps the decision entries; this file keeps no index of them.

Public packages are intended for npm publication. Private workspace packages and services (`log-dev`, `integration`, `cloudflare-live-proof`, `cloudflare-live-client-proof`, `cloudflare-approval-trace`, `cloudflare-oauth-evidence-infra`, `log-node`, `graph-node`, `directory-node`, `archive-node`, `witness-node`, `primitives-runtime`, `dashboard`, `operating-graph`) are fixtures, proof harnesses, deployed services, examples, local runtimes, or product surfaces with `private: true` in their `package.json` so they cannot be accidentally published. The `directory-bridge` Rust crate is source-only, its WASM build artifacts ship inside `@atrib/directory` (see [`packages/directory-bridge/README.md`](packages/directory-bridge/README.md) for the build procedure).

## Hub doc

CLAUDE.md is the navigational center. The spec (`atrib-spec.md`) is the authoritative technical reference.

The [source-bound evidence contract](docs/source-bound-evidence.md) defines the
statement bodies, receiver obligations and [offline corpus](spec/conformance/1.12/README.md).
See [STATUS.md](STATUS.md) for implementation and release evidence.
[D189](DECISIONS.md#d189-source-bound-evidence-separates-signed-accounts-from-receiver-reliance)
records its core field, compatibility and degradation decisions.

## Authoritative docs

- `atrib-spec.md`: Complete protocol specification: record format, Merkle log, graph model, policy format, SDK contract
- `STATUS.md`: Implementation status: deployed services, published and deprecated package census, protocol surface implemented vs spec-defined-only
- `CLAUDE.md`: Project conventions, invariants, implementation guidance
- `ARCHITECTURE.md`: Technical architecture overview: trust model, protocol layers, payment integration, design decisions
- `DESIGN.md`: Product design system: current surface inventory, north-star direction, tokens, components, UI writing rules, design backlog
- `DECISIONS.md`: Architectural decision log: what was decided, why, what alternatives were considered
- `PRIOR-ART.md`: Every standard and protocol atrib builds on, extends, or hooks into, organized by layer
- `METRICS.md`: Tiered metrics framework, metric lifecycle states, quarterly evolution review process, annual meta-review for the dogfood experiment
- `docs/payments-profile.md`: The atrib Payments Profile: payment-related completion detection hooks, SDK detection contract, policy format, calculation algorithm, settlement documents, settlement verification, AP2 / VI evidence checks. Versions independently of the core spec
- `docs/publishing-new-npm-package.md`: Runsheet for creating and publishing a new public npm package
- `docs/publishing-new-pypi-package.md`: Runsheet for creating and publishing a new public PyPI distribution
- `docs/stateless-mcp-v2-follow-through.md`: Active post-cutover execution program for MCP v2 correctness, operations, SDKs, interoperability, compatibility retirement, and product propagation

## Sync triggers

The full event-to-doc mapping lives at [`DOC-SYNC-TRIGGERS.md`](DOC-SYNC-TRIGGERS.md) (73 rows; the `doc-sync-triggers-row-count` check keeps this claim honest). It was extracted from this file to keep the hub doc small; the `claude-md-size` check holds this file under 40,000 characters, the size at which Claude Code warns that a CLAUDE.md slows sessions. Both files are authoritative; this section is the quick reference, the linked file is the canonical source.
A subset of triggers is mechanically enforced by `scripts/check-doc-sync.mjs` (run via `pnpm doc-sync` and integrated into CI). It detects number-word drift between canonical sources and the docs that count them (edge types, packages, profiles, detection cases, trigger rows and others), checks that the adapter tables and CLI README sections name what the code exports, and holds this file's size. When adding a new "<word> <thing>" claim that should remain synchronized with an enumeration, extend the script with a new check to avoid reliance on manual review.

### Docs map

[`docs/docs-map.json`](docs/docs-map.json) binds each doc, or a section of one, to the code it describes, and [`scripts/docs-map.mjs`](scripts/docs-map.mjs) checks it in `pnpm doc-sync` and on pull requests. It fails when a mapped doc, heading or path is gone or a doc is in no entry, flags each section whose code changed while the section did not, and warns about thin edits.

Before asking for review, run `node scripts/docs-map.mjs --base origin/main`. Edit each flagged section in the same PR, or say why it needs no edit in a commit message or the PR description (a bot PR can only use the description):

```
docs-map: packages/mcp/README.md: internal refactor, public API unchanged
```

A section is named by its heading's anchor (`README.md#packages`). `fail` entries block CI until edited or acknowledged; `warn` entries only report. Add a new doc to the map in the PR that adds it. DOC-SYNC-TRIGGERS rows that name code paths belong in the map.

### Quick reference (most-frequent triggers)

- **Architectural decision made:** `DECISIONS.md`: new entry with date, context, decision, alternatives
- **New package created:** This file (one-line repository structure entry), `docs/repository-map.md` (full note), `README.md` (packages table), and `ARCHITECTURE.md` if the public package-family summary changes; public npm packages also follow `docs/publishing-new-npm-package.md`
- **Product design surface changed:** `DESIGN.md` first, then the surface README if a view/component contract changed
- **Feature ships, service deploys, package publishes or is deprecated:** `STATUS.md` in the same change; `README.md` `Status` summary only if the one-paragraph summary is affected
- **New framework adapter shipped:** `packages/agent/README.md` (adapter table + side-by-side quick-starts) AND `README.md` (top-level adapter table) AND `DECISIONS.md` (a Dxxx entry with the integration shape decision and rejected alternatives)

## Critical invariants (never violate)

These are non-negotiable. They come from the founding conversation and are the core design decisions.

1. **Observational attribution failures must never affect the primary tool call or agent response.** Catch attribution exceptions, retry network failures silently, and pass through if no key is configured. Execution preconditions and refusal behavior belong to a separately specified host policy. See [§5.8](atrib-spec.md#58-degradation-contract).

2. **The graph records structure, not causality.** Never add edge types based on semantic interpretation of tool names or response content. Edges are derived from observable record structure only. This is [§3.1](atrib-spec.md#31-design-principles-and-rationale) of the spec.

3. **The calculation algorithm is a pure function.** Graph + policy = distribution. No network calls during calculation. No timestamps beyond those in the records. No randomness. Any party with the same inputs must get the same result. This is [payments profile §8](docs/payments-profile.md#8-the-calculation-algorithm), relocated from [§4.6](atrib-spec.md#46-the-calculation-algorithm) per [D147](DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core); the invariant travels with the profile and remains binding.

4. **Transaction records are non-blocking.** Never `await` log submission before returning a response. Priority queue yes, synchronous no. This is [§5.3.5](atrib-spec.md#535-log-submission) of the spec.

5. **session_token is optional and omitted (not null) when absent.** Its presence/absence changes the JCS canonical form and therefore the signature. This is [§1.3](atrib-spec.md#13-canonical-serialization) of the spec.

6. **Fact/policy separation is absolute.** The graph ([§3](atrib-spec.md#3-graph-query-interface)) is a pure fact layer. The policy ([§4](atrib-spec.md#4-attribution-policy-format)) is where weights and distribution decisions live. Graph endpoints must never return weighted data. This is [§3.6](atrib-spec.md#36-implementation-notes) of the spec.

7. **The protocol has no thumb on the scale.** atrib does not decide what contributions are worth. Merchants and creators publish machine-readable policy documents. Agents negotiate them. The protocol provides the schema; the parties provide the values. This is [§4.1](atrib-spec.md#41-purpose-and-position-in-the-protocol) of the spec; the policy layer it positions lives in the [payments profile](docs/payments-profile.md) per [D147](DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core) and the invariant remains binding there.

## Key technical decisions (preserve exactly)

- **Ed25519, 32-byte seed.** Not 64-byte NaCl format. Not DIDs. Simple, fast, no PKI. See [§1.4.1](atrib-spec.md#141-key-format).
- **JCS canonicalization (RFC 8785).** Lexicographic key ordering. No whitespace. New optional fields slot lexicographically: `informed_by` after `event_type` (i > e), `provenance_token` after `informed_by` (p > i) and before `session_token` (p < s). Presence/absence of any optional field affects the signature. See [§1.3](atrib-spec.md#13-canonical-serialization) + [D041](DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type) + [D044](DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring).
- **Token format:** `base64url(sha256(jcs(signed_record))) + "." + base64url(creator_key_bytes)`. 87 chars max, fits W3C tracestate limit. See [§1.5.2](atrib-spec.md#152-http-transport-tracestate).
- **Genesis chain_root:** `"sha256:" + hex(SHA-256(UTF-8(context_id)))`. Not null, not random. See [§1.2.3](atrib-spec.md#123-chain_root-for-genesis-records).
- **Multi-producer chain composition is normative ([D067](DECISIONS.md#d067-multi-producer-chain-composition-precedence-contract), [§1.2.3.1](atrib-spec.md#1231-multi-producer-chain-composition)).** Chain-root resolution precedence is fixed: inbound propagation token > within-process autoChain tail > `ATRIB_CHAIN_TAIL_<context_id>` env var > corpus-scoped mirror inheritance (every `*.jsonl` sibling, filtered by context_id) > synthetic genesis. Producers MUST use [`resolveChainRoot`](packages/mcp/src/chain-root.ts) and [`inheritChainContext`](packages/mcp/src/mirror.ts) from `@atrib/mcp` or replicate both boundaries against the [conformance corpus](spec/conformance/1.2.3/multi-producer/). Never reimplement chain selection in a new producer.
- **Log entry:** 90 bytes fixed: version(1) + record_hash(32) + creator_key(32) + context_id(16) + timestamp_ms(8) + event_type(1). See [§2.3.1](atrib-spec.md#231-entry-serialization). event_type byte mapping: 0x01 tool_call, 0x02 transaction, 0x03 observation, 0x04 directory_anchor ([D056](DECISIONS.md#d056-promote-directory_anchor-to-atrib-normative-event_type-byte-0x04)), 0x05 annotation ([D058](DECISIONS.md#d058-promote-annotation-to-atrib-normative-event_type-byte-0x05)), 0x06 revision ([D059](DECISIONS.md#d059-promote-revision-to-atrib-normative-event_type-byte-0x06)), 0x07-0xFE reserved per [D036](DECISIONS.md#d036-bar-for-promoting-an-extension-uri-to-atribs-normative-event_type-vocabulary), 0xFF extension URI.
- **Proof bundle caching:** keyed by `record_hash`, not `context_id`. See [§5.3.5](atrib-spec.md#535-log-submission).
- **C2SP tlog-tiles ecosystem.** Checkpoints, tiles, signed notes, witnessing. Not a custom log format. See [§2](atrib-spec.md#2-merkle-log-protocol).
- **Nine edge types, deterministic derivation.** CHAIN_PRECEDES, SESSION_PRECEDES, SESSION_PARALLEL, CONVERGES_ON, CROSS_SESSION, INFORMED_BY ([D041](DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type)), PROVENANCE_OF ([D044](DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring)), ANNOTATES ([D058](DECISIONS.md#d058-promote-annotation-to-atrib-normative-event_type-byte-0x05)), REVISES ([D059](DECISIONS.md#d059-promote-revision-to-atrib-normative-event_type-byte-0x06)). Two implementations on identical input must produce identical edge sets. See [§3.2.4](atrib-spec.md#324-edge-derivation-rules).
- **Provenance_token is the genesis-record-only stricter subset of informed_by.** Single-valued, scoped to session ancestry, truncated to 16 bytes for cross-session API ergonomics. Multi-valued / per-record consultation references use informed_by with full hashes. See [D044](DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring) + [§1.2.6](atrib-spec.md#126-provenance_token).
- **Transaction records require ≥2 distinct verified signer keys ([D052](DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records), [§1.7.6](atrib-spec.md#176-cross-attestation-requirement-for-transaction-records), [D107](DECISIONS.md#d107-ap2-counterparty-attestation-signs-atrib-transaction-bytes)).** The `signers` array carries both agent and counterparty signatures over the same canonical bytes. Duplicate signer entries do not satisfy the minimum. Path 2 producer fallback records carry the agent signer via `signTransactionRecord()` but still flag `cross_attestation_missing: true` until a counterparty signs the same bytes. AP2 receipt signatures remain external evidence per [D098](DECISIONS.md#d098-ap2-receipts-stay-external-evidence-for-cross-attestation).
- **Cross-log replication is OPTIONAL ([D050](DECISIONS.md#d050-cross-log-replication-for-equivocation-defense), [§2.11](atrib-spec.md#211-cross-log-replication)).** Single-log bundles remain valid; multi-log bundles use the `log_proofs` array form. Verifier threshold M ≥ 2 with a trusted set of independent logs gives equivocation-detection.
- **Record body archive is a SEPARATE service from the log ([D070](DECISIONS.md#d070-record-body-archive-layer), [§2.12](atrib-spec.md#212-record-body-archive-layer)).** The log commits to a record's hash; the body lives at the producer's mirror ([§5.9](atrib-spec.md#59-local-mirror-conventions)) and OPTIONALLY at a separate Record Body Archive Layer ([§2.12](atrib-spec.md#212-record-body-archive-layer)). Never collapse the archive into the log operator's surface - that would erode the salted-commitment privacy posture ([§8.3](atrib-spec.md#83-salted-commitment-posture)) the commitment-only design exists to support. Verifiability is tiered: Tier 1 (commitment) needs the log; Tier 2 (body retrieval) needs producer-mirror or archive; Tier 3 (signature re-verification) needs Tier 2.
- **Capability declarations are OPTIONAL ([D051](DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes), [§6.7](atrib-spec.md#67-capability-declarations)).** Identity claims gain a `capabilities` field; verifiers flag out-of-envelope records with `in_envelope: false` but do not invalidate them (signal not block).
- **Adversarial threat model lives at [§8.7](atrib-spec.md#87-adversarial-threat-model).** atrib does NOT certify truth, only signing. Trust assessment is a 10-layer stack (signature, identity, capability, revocation, cross-attestation, tool-side attestation, external evidence, witnessing, anchor plurality, structural anomaly detection). See [§8.7](atrib-spec.md#87-adversarial-threat-model) for the full enumeration.
- **Edge weight uses max(), not sum().** Because every node has CONVERGES_ON plus its primary edge. Sum would inflate all structural contributors equally. See [payments profile §4.2](docs/payments-profile.md#42-edge-weights).
- **Two cognitive verbs, seven legacy primitives as permanent aliases ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse), superseding the surface enumeration of [D079](DECISIONS.md#d079-the-six-core-cognitive-primitives--atribs-agent-facing-surface) and [D106](DECISIONS.md#d106-verify-is-promoted-to-cognitive-primitive-7)).** The agent-facing surface is `attest` (write; `ref.kind` declares annotates or revises, with per-kind required args) and `recall` (read; `shape` dispatch, `direction` for informed_by walks, a `verification` parameter for handoffs). The fifteen legacy tool names stay mounted as aliases over the same two handlers and produce byte-identical records. `summarize` has no successor shape and stays mounted through the alias window. The monomorphic bar stands: `attest` does not switch on an event_type enum, new write primitives need a new event_type promoted per [D036](DECISIONS.md#d036-bar-for-promoting-an-extension-uri-to-atribs-normative-event_type-vocabulary), and new read primitives pass the [D080](DECISIONS.md#d080-primitive-lifecycle--extensions-first-dedicated-mcps-upon-promotion) extension-first gate.
- **Harness session-id discovery extends env-default lookup ([D083](DECISIONS.md#d083-harness-session-id-discovery-extends-d078-for-cognitive-primitive-mcp-servers)).** Extends [D078](DECISIONS.md#d078-mcp-servers-honor-atrib_context_id-env-as-context_id-default). When `ATRIB_CONTEXT_ID` is unset or invalid, the cognitive-primitive MCP servers call `resolveEnvContextId` in `@atrib/mcp`, which derives `context_id` from a documented harness env var through the static registry `KNOWN_HARNESS_DISCOVERIES` in [`packages/mcp/src/harness-context.ts`](packages/mcp/src/harness-context.ts) (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`), with an optional host-written file fallback per entry, plus a file-only profile entry keyed by `ATRIB_ACTIVE_SESSION_PROFILE` or `ATRIB_AGENT`. Adding a harness is a one-line registry entry; signed records are byte-identical. On atribd's stateless HTTP surface this ladder applies only through the stdio shim per [D148](DECISIONS.md#d148-atribd-is-the-public-stateless-native-local-daemon-for-the-primitive-runtime); HTTP write calls resolve context explicitly per request. [D083](DECISIONS.md#d083-harness-session-id-discovery-extends-d078-for-cognitive-primitive-mcp-servers)'s v2 and v3 entries give the file-fallback and profile details.
- **Per-server producer label in mirror sidecar.** `handleEmit` and `emitInProcess` accept an optional `producer` field that lands in `_local.producer` (sidecar only; signed bytes unchanged). Each primitive and CLI writes its own label, and CLI envelopes may override it for finer hook attribution. Historical labels are opaque pass-through forever ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse) rule L1): no consumer filters or joins on hardcoded producer equality. The forwarded `atrib-emit-cli` keeps writing `'atrib-emit-cli'` by default. The `LocalSidecar` type in `services/atrib-attest/src/storage.ts` is the shape.
- **Explicit emit content commitment per [D099](DECISIONS.md#d099-explicit-emit-records-commit-local-content-through-default-args_hash).** `@atrib/emit` computes `args_hash = sha256(JCS(content))` when callers omit `argsHash`. Full content stays local in `_local.content`; the signed record carries the replay-checkable hash. `content_id` remains the event-kind identifier, not a body hash. Direct `atrib-emit-cli` mirrors default to `~/.atrib/records/atrib-emit-${ATRIB_AGENT:-claude-code}.jsonl` when `ATRIB_MIRROR_FILE` is unset.
- **Loop-closure instrumentation per [D084](DECISIONS.md#d084-read-primitive-instrumentation-for-empirical-loop-closure-measurement).** Read primitives (via `logReadPrimitiveCall` in `@atrib/mcp`), the host's SessionStart hook, the decision-guidance hook and the cli-spawn helper each write a jsonl pillar under `~/.atrib/state/`, which a host-side analyzer joins with the signed-record mirror. Every writer fails silently per [§5.8](atrib-spec.md#58-degradation-contract); instrumentation never blocks the primary path. `@atrib/recall`'s compact response always includes `record_hash` so callers and the analyzer can chain from any result.

## V2 deferrals (do not implement)

- Per-conversation key derivation (deferred [D038](DECISIONS.md#d038-per-conversation-key-derivation))
- Policy versioning (immutable snapshots)
- Log federation across operators
- Settlement webhook format, dispute mechanism, and multi-transaction session handling: profile-owned deferrals per [D147](DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core), see [payments profile §13](docs/payments-profile.md#13-scope-boundaries)
- Agent-published policies (empirical weighting models)
- DIF/C2PA interoperability profiles (see [§1.8](atrib-spec.md#18-scope-boundaries) Interoperability Roadmap)
- Zero-knowledge commitment schemes for args/result (Pedersen, KZG; [D045](DECISIONS.md#d045-privacy-postures-normative-spec-section) leaves the [§8.3](atrib-spec.md#83-salted-commitment-posture) extensibility shape open)

## Design system

Read `DESIGN.md` before making visual, UI writing, explorer, website, share-image, or user-facing reliability-state changes. It is the design source of truth for current surface inventory, target direction, tokens, components, and the design backlog. If a change alters a product surface, update `DESIGN.md` in the same commit or state why the contract did not change.

## Implementation conventions

### Monorepo

This is a TypeScript monorepo with **thirty-four workspace packages**:

- **Eleven public SDK and integration packages** (`@atrib/mcp`, `@atrib/agent`, `@atrib/action-gate`, `@atrib/verify`, `@atrib/cli`, `@atrib/mcp-wrap`, `@atrib/directory`, `@atrib/openinference`, `@atrib/memory-tool`, `@atrib/runtime-log`, `@atrib/sdk`)
- **Eight cognitive-primitive MCP packages** (`@atrib/attest` (write-verb home) and `@atrib/recall` (read-verb home), plus the legacy `@atrib/emit`, `@atrib/annotate`, `@atrib/revise`, `@atrib/trace`, `@atrib/summarize`, `@atrib/verify-mcp`, of which all but summarize are re-export shims per [D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)) - published to npm with binaries
- **Two private test/example packages** (`@atrib/log-dev`, `@atrib/integration`)
- **Five private deployable-service packages** (`@atrib/log-node`, `@atrib/graph-node`, `@atrib/directory-node`, `@atrib/archive-node`, `@atrib/witness-node`)
- **One public local-daemon package** (`atribd`, npm name @atrib/daemon)
- **One private local-runtime package** (`@atrib/primitives-runtime`)
- **Two private product-surface packages** (`@atrib/dashboard`, `@atrib/operating-graph`)
- **Four private Cloudflare example packages** (`@atrib/cloudflare-live-proof`, `@atrib/cloudflare-live-client-proof`, `@atrib/cloudflare-approval-trace`, `@atrib/cloudflare-oauth-evidence-infra`)

Plus a Rust crate (`atrib-directory-bridge`, source-only; built artifacts ship inside `@atrib/directory`) and the `atrib` Python distribution (`python/`, not a pnpm workspace member; see [D136](DECISIONS.md#d136-consolidated-client-sdks-atribsdk--python-atrib-in-repo-byte-identical-corpus-tested)). Uses pnpm workspaces and turborepo for the TypeScript builds; the Rust bridge is built once via `wasm-pack` and the resulting WASM artifacts are checked into `packages/directory/wasm/`. Five deployable services not on npm: `services/log-node`, `services/graph-node`, `services/directory-node`, `services/archive-node`, and `services/witness-node`. The first four are production deployments; witness-node remains reference software until an independent operator deploys it.

### Package structure

Each package under `packages/` follows:

```
packages/<name>/
  src/
    index.ts          # Public API surface
    adapters/         # Framework adapters (only in packages with multiple host integrations, e.g. @atrib/agent)
  test/
    *.test.ts         # Tests
  README.md           # Developer-facing documentation (per-package)
  package.json
  tsconfig.json
```

The `@atrib/integration` package also has an `examples/` directory containing one runnable example per supported framework (excluded from `tsconfig` so examples typecheck against user-installed dependency versions, not the workspace build). New framework support always ships with both a unit test in `packages/agent/test/` and a runnable example in `packages/integration/examples/`.

### Framework adapter pattern

Established by [D018](DECISIONS.md#d018-w3c-trace-context-and-baggage-conformance-leftmost-atrib-lenient-parse-evict-from-end-on-overflow), [D021](DECISIONS.md#d021-claude-agent-sdk-case-a-is-zero-new-code-case-b-uses-createatribproxy-in-process-forwarder), [D022](DECISIONS.md#d022-cloudflare-agents-adapter-mcpagent-server-side-is-zero-code-agent-client-side-uses-attributecloudflareagentmcp-not-createatribproxy), [D023](DECISIONS.md#d023-vercel-ai-sdk-mcp-adapter-monkey-patch-mcpclientrequest-not-wrapmcpclient-and-not-the-tools-execute-callbacks) and [D024](DECISIONS.md#d024-langchain-js-mcp-adapter-not-docs-only-multiservermcpclient-needs-a-proper-helper-because-its-internal-client-references-are-private). When adding support for a new MCP framework, the integration shape is determined by **source-reading the host framework first**, not by guessing from the dependency graph. Five integrations have shipped (`@modelcontextprotocol/sdk` raw client, Claude Agent SDK Cases A and B, Cloudflare Agents, Vercel AI SDK, LangChain JS) and every one had a different correct integration point that the source revealed. The general approach holds: one `atrib()` interceptor + one adapter helper per framework + identical observable behavior. The adapter helper signature varies because the host framework's surface varies; that variation is forced, not invented.

Each adapter ships with:

1. Source file at `packages/agent/src/adapters/<framework>.ts`
2. Test file at `packages/agent/test/<framework>.test.ts` covering at minimum: passthrough, `_meta` injection, no caller mutation, response flow, idempotency, and [§5.8](atrib-spec.md#58-degradation-contract) degradation
3. Runnable example at `packages/integration/examples/<framework>/` with both `README.md` and `integration.ts`
4. Entry in the unified adapter table in `packages/agent/README.md`
5. A `Dxxx` entry in `DECISIONS.md` documenting the integration-shape choice and the alternatives rejected
6. Adapter export from `packages/agent/src/index.ts`

### Protocol adapter pattern (established by [D027](DECISIONS.md#d027-protocol-adapters-as-a-parallel-integration-surface-to-framework-adapters))

Protocol adapters are orthogonal to framework adapters: they observe one payment protocol's ecosystem (registry, scanner, attribution) rather than hooking into an agent framework. None lives in this repo yet. [ARCHITECTURE.md "Protocol adapters"](ARCHITECTURE.md#protocol-adapters) holds the three-layer template, the two observation surfaces and the Path A / Path B artifact every adapter ships.

### Dependencies

- **Ed25519:** Use `@noble/ed25519`. Pure JS, no native deps, audited.
- **JCS:** Use `canonicalize` npm package (RFC 8785 implementation).
- **SHA-256:** Use `@noble/hashes/sha2.js` (`sha256` named export). The earlier convention of "Web Crypto API with Node fallback" was simplified; `@noble/hashes` works in both runtimes without a fallback path and is already a dep.
- **MCP SDK:** `@modelcontextprotocol/sdk`, the official MCP TypeScript SDK. Note that `@ai-sdk/mcp` (Vercel) and the LangChain `MultiServerMCPClient` ship their own JSON-RPC implementations and are NOT structurally compatible with this SDK at the Client level; see [D023](DECISIONS.md#d023-vercel-ai-sdk-mcp-adapter-monkey-patch-mcpclientrequest-not-wrapmcpclient-and-not-the-tools-execute-callbacks) and [D024](DECISIONS.md#d024-langchain-js-mcp-adapter-not-docs-only-multiservermcpclient-needs-a-proper-helper-because-its-internal-client-references-are-private) for the integration implications.
- **Framework dependencies (Vercel AI SDK, LangChain, Cloudflare Agents, Claude Agent SDK):** Never imported as hard dependencies of `@atrib/agent`. Adapters use structural typing against the host framework's public shape so users only pay the dependency cost of frameworks they actually use.

### Testing

Every normative MUST in the spec must have a corresponding test. The spec's test vectors ([§1.4.4](atrib-spec.md#144-test-vector-validation) Wycheproof) are mandatory. The calculation algorithm ([payments profile §8](docs/payments-profile.md#8-the-calculation-algorithm)) must have determinism tests: two runs on identical input must produce identical output.

### Orchestration cost policy (binding for any agent working in this repo)

The full policy, with its rationale, is [`docs/orchestration-cost-policy.md`](docs/orchestration-cost-policy.md) ([D165](DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting)). Multi-agent orchestration must compose with model routing; "token cost is not a constraint" directives change scope, never tier policy. The five rules:

1. **Tier by task class, not by inheritance.** Mechanical agents run the cheapest capable tier at low effort, set explicitly on every spawn; prefer the pinned `mechanical-builder` and `mechanical-sweeper` agent types in `.claude/agents/`. Only judgment agents may inherit or upshift. Edits under about 20 lines with obvious verification skip delegation.
2. **Cross-harness offload is a routing tier above subagents.** For mechanical, self-contained work with executable gates, prefer an executor work-package (a committed charter, a dedicated branch, review on push) to a subagent fleet. Executor legs never get MCP tools, credentials or GitHub mutation rights, and the orchestrator reviews every diff.
3. **Every fleet gets a budget.** Use the harness budget mechanism; without one, state the estimate to the operator in the launch message when a fleet would plausibly exceed about 500k tokens.
4. **Prefer the relay to the fan-out when a warm context exists.** Fan out only for genuinely parallel, verification-heavy, or scale-bound work.
5. **Account for spend.** Report per-fleet token totals and tier choices in the integration summary.

Files in this repo describe orchestration infrastructure in role terms (orchestrator, relay, executor harness, loop layer) rather than naming local tools, spend figures, or plan details. `pnpm doc-sync` enforces the vocabulary through an optional wordlist check whose pattern file lives outside the repo; CI skips it silently when no wordlist is present.

### Code style

- TypeScript strict mode.
- No `any` types. The spec defines exact shapes; use them.
- Observational attribution follows the degradation contract ([§5.8](atrib-spec.md#58-degradation-contract)): catch exceptions, log with `atrib:` prefix, and preserve the primary response. Explicit host execution policies may require durable evidence before protected actions.
