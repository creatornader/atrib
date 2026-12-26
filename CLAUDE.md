# atrib: the protocol for verifiable agent actions

## What this is

atrib makes the actions an AI agent takes provable. Every agent action becomes a signed, chain-linked record committed to a public Merkle log. Downstream consumers (the agent itself, merchants, auditors, other agents) can independently verify what happened without trusting any operator.

Product teams can put that record in the action path. A host can check an action before it runs, and later work can carry the signed context forward. atrib records tool calls (MCP via `@atrib/mcp-wrap`, framework-native via `@atrib/agent` or `@atrib/openinference`), transactions (six payment-related completion cases per the [payments profile](docs/payments-profile.md): ACP, UCP, x402, MPP, AP2, a2a-x402), and the agent's own intentional records and reads through the two cognitive verbs: `attest` (write: observation by default, annotation via `ref.kind: "annotates"`, revision via `ref.kind: "revises"`) and `recall` (read: shape-dispatched lookups, lineage walks, and handoff verification). The legacy primitive names stay mounted as permanent aliases (see [Key technical decisions](#key-technical-decisions-preserve-exactly)).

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
- **Sub-line:** An open protocol that lets people and agents verify each other's work.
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

[`docs/repository-map.md`](docs/repository-map.md) is the annotated tree of every directory and file, with the workspace package groups; read it to find where something lives, and update it when a directory is added, moved or removed. [`DECISIONS.md`](DECISIONS.md) keeps the decision entries; this file keeps no index of them.

## Hub doc

CLAUDE.md is the navigational center. The spec (`atrib-spec.md`) is the authoritative technical reference.

The [source-bound evidence contract](docs/source-bound-evidence.md) defines the
statement bodies, receiver obligations and [offline corpus](spec/conformance/1.12/README.md).
The README lists [what is not built yet](README.md#not-built-yet).
[D189](DECISIONS.md#d189-source-bound-evidence-separates-signed-accounts-from-receiver-reliance)
records its core field, compatibility and degradation decisions.

## Authoritative docs

- `atrib-spec.md`: Complete protocol specification: record format, Merkle log, graph model, policy format, SDK contract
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

The full event-to-doc mapping lives at [`DOC-SYNC-TRIGGERS.md`](DOC-SYNC-TRIGGERS.md) (72 rows; the `doc-sync-triggers-row-count` check keeps this claim honest). It was extracted from this file to keep the hub doc small; the `claude-md-size` check holds this file under 26,000 characters, so it cannot grow back unnoticed. Claude Code itself warns at 40,000 characters that a large CLAUDE.md slows sessions. The linked file is the canonical source.
A subset of triggers is mechanically enforced by `scripts/check-doc-sync.mjs` (run via `pnpm doc-sync` and integrated into CI). It detects number-word drift between canonical sources and the docs that count them (edge types, packages, profiles, detection cases, trigger rows and others), checks that the adapter tables and CLI README sections name what the code exports, and holds this file's size. When adding a new "<word> <thing>" claim that should remain synchronized with an enumeration, extend the script with a new check to avoid reliance on manual review.

### Docs map

[`docs/docs-map.json`](docs/docs-map.json) binds each doc, or a section of one, to the code it describes, and [`scripts/docs-map.mjs`](scripts/docs-map.mjs) checks it in `pnpm doc-sync` and on pull requests. It fails when a mapped doc, heading or path is gone or a doc is in no entry, and on a pull request flags each section whose code changed while the section did not, and warns about thin edits.

Before asking for review, run `node scripts/docs-map.mjs --base origin/main`. Edit each flagged section in the same PR, or say why it needs no edit in a commit message or the PR description (a release bot's PR can only use the description, and Dependabot's own pushes are not flagged):

```
docs-map: packages/mcp/README.md: internal refactor, public API unchanged
```

A section is named by its heading's anchor (`README.md#packages`). Flags on `fail` entries block CI until edited or acknowledged; `warn` entries only report. Add a new doc to the map in the PR that adds it. DOC-SYNC-TRIGGERS rows that name code paths belong in the map.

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

The spec defines the formats (key, JCS canonical form, token, genesis `chain_root`, log entry bytes, event_type bytes, the nine edge types and their derivation); conformance corpora and tests pin them, and `pnpm doc-sync` pins the edge-type count. Read the cited section before touching one. These are the rules the formats alone do not show:

- **Keys are 32-byte Ed25519 seeds**, never 64-byte NaCl keys or DIDs ([§1.4.1](atrib-spec.md#141-key-format)). The log is C2SP tlog-tiles, never a custom format ([§2](atrib-spec.md#2-merkle-log-protocol)).
- **An absent optional field is omitted, never null.** Presence changes the JCS bytes and the signature ([§1.3](atrib-spec.md#13-canonical-serialization)).
- **Never reimplement chain selection in a new producer.** Use [`resolveChainRoot`](packages/mcp/src/chain-root.ts) and [`inheritChainContext`](packages/mcp/src/mirror.ts) from `@atrib/mcp`, or replicate both against the [conformance corpus](spec/conformance/1.2.3/multi-producer/) ([D067](DECISIONS.md#d067-multi-producer-chain-composition-precedence-contract), [§1.2.3.1](atrib-spec.md#1231-multi-producer-chain-composition)).
- **Use `informed_by` for record references.** `provenance_token` is the genesis-record-only, single-valued subset ([D044](DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring), [§1.2.6](atrib-spec.md#126-provenance_token)).
- **Transaction records need two distinct verified signer keys.** Duplicate signer entries do not count, and AP2 receipt signatures stay external evidence ([D052](DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records), [D107](DECISIONS.md#d107-ap2-counterparty-attestation-signs-atrib-transaction-bytes), [D098](DECISIONS.md#d098-ap2-receipts-stay-external-evidence-for-cross-attestation), [§1.7.6](atrib-spec.md#176-cross-attestation-requirement-for-transaction-records)).
- **Proof bundles are cached by `record_hash`**, not `context_id` ([§5.3.5](atrib-spec.md#535-log-submission)).
- **Cross-log replication is optional.** Single-log bundles stay valid ([D050](DECISIONS.md#d050-cross-log-replication-for-equivocation-defense), [§2.11](atrib-spec.md#211-cross-log-replication)).
- **Never collapse the record body archive into the log operator's surface.** That would erode the salted-commitment privacy posture ([D070](DECISIONS.md#d070-record-body-archive-layer), [§2.12](atrib-spec.md#212-record-body-archive-layer), [§8.3](atrib-spec.md#83-salted-commitment-posture)).
- **Capability mismatches are a signal, not a block.** Verifiers flag out-of-envelope records with `in_envelope: false` and do not invalidate them ([D051](DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes), [§6.7](atrib-spec.md#67-capability-declarations)).
- **atrib certifies signing, not truth** ([§8.7](atrib-spec.md#87-adversarial-threat-model)).
- **Edge weight uses max(), not sum().** Every node has CONVERGES_ON plus its primary edge, so a sum would inflate all structural contributors equally ([payments profile §4.2](docs/payments-profile.md#42-edge-weights)).
- **Two cognitive verbs; the legacy primitive names stay mounted as permanent aliases** that produce byte-identical records (`summarize` has no successor shape) ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)). `attest` never switches on an event_type enum; a new write primitive needs a new event_type promoted per [D036](DECISIONS.md#d036-bar-for-promoting-an-extension-uri-to-atribs-normative-event_type-vocabulary), and a new read primitive passes the [D080](DECISIONS.md#d080-primitive-lifecycle--extensions-first-dedicated-mcps-upon-promotion) extension-first gate.
- **On atribd's HTTP surface, context comes from each request** (explicit `context_id`, then the `dev.atrib/attribution` block, then `traceparent`). The env and harness session-id ladder applies there only through the stdio proxy (environment rungs only) or the opt-in `--ambient-context` flag; standalone stdio servers, atribd's default `--transport stdio` included, use the full ladder. Adding a harness is one entry in `KNOWN_HARNESS_DISCOVERIES` ([D083](DECISIONS.md#d083-harness-session-id-discovery-extends-d078-for-cognitive-primitive-mcp-servers), [D148](DECISIONS.md#d148-atribd-is-the-public-stateless-native-local-daemon-for-the-primitive-runtime)).
- **Producer labels in `_local.producer` are opaque pass-through forever.** No consumer filters or joins on hardcoded producer equality ([D164](DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse) rule L1).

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

pnpm workspaces and turborepo build the TypeScript packages; [`docs/repository-map.md`](docs/repository-map.md#workspace-packages) lists the package groups. Private packages carry `private: true` so they cannot be published by accident. The `atrib-directory-bridge` Rust crate is source-only: build it once with `wasm-pack` and check the WASM into `packages/directory/wasm/` ([build steps](packages/directory-bridge/README.md)). The `atrib` Python distribution in `python/` is not a pnpm workspace member ([D136](DECISIONS.md#d136-consolidated-client-sdks-atribsdk--python-atrib-in-repo-byte-identical-corpus-tested)). Of the five deployable services, witness-node is reference software until an independent operator deploys it.

### Package structure

Examples in `packages/integration/examples/` stay out of the integration package's `tsconfig`, so they typecheck against user-installed dependency versions, not the workspace build; the four Cloudflare example workspace packages are the exception and build against the workspace. New framework support always ships with both a unit test in `packages/agent/test/` and a runnable example in `packages/integration/examples/`.

### Framework adapter pattern

Established by [D018](DECISIONS.md#d018-w3c-trace-context-and-baggage-conformance-leftmost-atrib-lenient-parse-evict-from-end-on-overflow), [D021](DECISIONS.md#d021-claude-agent-sdk-case-a-is-zero-new-code-case-b-uses-createatribproxy-in-process-forwarder), [D022](DECISIONS.md#d022-cloudflare-agents-adapter-mcpagent-server-side-is-zero-code-agent-client-side-uses-attributecloudflareagentmcp-not-createatribproxy), [D023](DECISIONS.md#d023-vercel-ai-sdk-mcp-adapter-monkey-patch-mcpclientrequest-not-wrapmcpclient-and-not-the-tools-execute-callbacks) and [D024](DECISIONS.md#d024-langchain-js-mcp-adapter-not-docs-only-multiservermcpclient-needs-a-proper-helper-because-its-internal-client-references-are-private). When adding support for a new MCP framework, the integration shape is determined by **source-reading the host framework first**, not by guessing from the dependency graph. Five integrations have shipped (`@modelcontextprotocol/sdk` raw client, Claude Agent SDK Cases A and B, Cloudflare Agents, Vercel AI SDK, LangChain JS) and every one had a different correct integration point that the source revealed. The general approach holds: one `atrib()` interceptor + one adapter helper per framework + identical observable behavior. The adapter helper signature varies because the host framework's surface varies; that variation is forced, not invented.

Each adapter ships with:

1. Source file at `packages/agent/src/adapters/<framework>.ts`
2. Test file at `packages/agent/test/<framework>.test.ts` covering at minimum: passthrough, `_meta` injection, no caller mutation, response flow, idempotency, and [§5.8](atrib-spec.md#58-degradation-contract) degradation
3. Runnable example at `packages/integration/examples/<framework>/` with both `README.md` and `integration.ts`
4. Entry in the unified adapter table in `packages/agent/README.md`
5. A `Dxxx` entry in `DECISIONS.md` documenting the integration-shape choice and the alternatives rejected
6. Adapter export from `packages/agent/src/index.ts`

### Protocol adapter pattern

Established by [D027](DECISIONS.md#d027-protocol-adapters-as-a-parallel-integration-surface-to-framework-adapters). Protocol adapters are orthogonal to framework adapters: they observe one payment protocol's ecosystem (registry, scanner, attribution) rather than hooking into an agent framework. None lives in this repo yet. [ARCHITECTURE.md "Protocol adapters"](ARCHITECTURE.md#protocol-adapters) holds the three-layer template, the two observation surfaces and the Path A / Path B artifact every adapter ships.

### Dependencies

- **Ed25519, JCS and SHA-256:** sign records with `@noble/ed25519` (pure JS, audited), canonicalize with `canonicalize` (RFC 8785), and hash record bytes with `@noble/hashes/sha2.js`. `pnpm lint` fails on the known alternatives listed in `scripts/check-code-conventions.mjs`.
- **MCP SDK:** `@modelcontextprotocol/sdk`, the official MCP TypeScript SDK. Note that `@ai-sdk/mcp` (Vercel) and the LangChain `MultiServerMCPClient` ship their own JSON-RPC implementations and are NOT structurally compatible with this SDK at the Client level; see [D023](DECISIONS.md#d023-vercel-ai-sdk-mcp-adapter-monkey-patch-mcpclientrequest-not-wrapmcpclient-and-not-the-tools-execute-callbacks) and [D024](DECISIONS.md#d024-langchain-js-mcp-adapter-not-docs-only-multiservermcpclient-needs-a-proper-helper-because-its-internal-client-references-are-private) for the integration implications.
- **Framework dependencies:** adapters declare structural types that mirror the host framework's API instead of importing it, so users install only the frameworks they use. `pnpm lint` fails if `@atrib/agent` depends on, or imports at runtime, a framework listed in `scripts/check-code-conventions.mjs`; add a new framework there.

### Testing

Every normative MUST in the spec must have a corresponding test. The spec's test vectors ([§1.4.4](atrib-spec.md#144-test-vector-validation) Wycheproof) are mandatory. The calculation algorithm ([payments profile §8](docs/payments-profile.md#8-the-calculation-algorithm)) must have determinism tests: two runs on identical input must produce identical output.

Test commands are in [`CONTRIBUTING.md`](CONTRIBUTING.md#development-setup). To check a signing, log or daemon change end to end, follow [`.claude/skills/verify/SKILL.md`](.claude/skills/verify/SKILL.md); never try a change on the public log.

### Orchestration cost policy (binding for any agent working in this repo)

The full policy, with its rationale, is [`docs/orchestration-cost-policy.md`](docs/orchestration-cost-policy.md) ([D165](DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting)). Multi-agent orchestration must compose with model routing; "token cost is not a constraint" directives change scope, never tier policy. The five rules:

1. **Tier by task class, not by inheritance.** Mechanical agents (corpus regeneration, linkification, doc placement, test refactors, catalog sweeps, format migrations) run the cheapest capable tier at low effort, set explicitly on every spawn; prefer the pinned `mechanical-builder` and `mechanical-sweeper` agent types in `.claude/agents/`. Only judgment agents (adversarial judges, design drafters, cross-consistency reviewers) may inherit or upshift. Edits under about 20 lines with obvious verification skip delegation.
2. **Cross-harness offload is a routing tier above subagents.** Before spawning any fleet for mechanical, self-contained work, ask whether it should be an executor work-package instead (a committed charter, a dedicated branch, review on push); when the acceptance gates are executable, prefer the offload. Executor legs never get MCP tools, credentials or GitHub mutation rights, and the orchestrator reviews every diff.
3. **Every fleet gets a budget.** Use the harness budget mechanism; without one, state the estimate to the operator in the launch message when a fleet would plausibly exceed about 500k tokens.
4. **Prefer the relay to the fan-out when a warm context exists.** Fan out only for genuinely parallel, verification-heavy, or scale-bound work.
5. **Account for spend.** Report per-fleet token totals and tier choices in the integration summary.

Files in this repo describe orchestration infrastructure in role terms (orchestrator, relay, executor harness, loop layer) rather than naming local tools, spend figures, or plan details. `pnpm doc-sync` enforces the vocabulary through an optional wordlist check whose pattern file lives outside the repo; CI skips it silently when no wordlist is present.

### Code style

- Strict TypeScript and no `any`: the spec defines exact shapes, so use them. `pnpm lint` fails on a non-strict workspace tsconfig and on `any` in workspace `src` files.
- Observational attribution follows the degradation contract ([§5.8](atrib-spec.md#58-degradation-contract)): catch exceptions, log with `atrib:` prefix, and preserve the primary response. Explicit host execution policies may require durable evidence before protected actions.
