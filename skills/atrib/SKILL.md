---
name: atrib
version: 0.7.0
description: |
  Use atrib as the verifiable substrate for memory, reasoning, and getting
  sharper over time, not as instrumentation that observes you from the
  outside. atrib gives the agent two cognitive verbs: `attest` (write:
  sign an observation, mark a past record's importance, or supersede a
  prior position) and `recall` (read: look up prior records by shape,
  walk lineage, project where revised positions stand now, verify handoff
  evidence). The seven legacy primitive
  names (emit, atrib-annotate, atrib-revise, the recall_* family, trace,
  summarize, atrib-verify) stay mounted as permanent aliases over the
  same handlers; records are byte-identical either way. Use them like
  commands in a shell.

  Activate at every session start, before consequential decisions, when
  claims need to be defendable later, when current reasoning contradicts
  past records, when starting work that builds on prior sessions, or when
  expressing confidence / uncertainty that should be findable. Provides
  session-start ritual, the two-verb reference with the legacy alias map,
  code-shape examples, informed_by discipline, diagnostic patterns, and
  the multi-producer composition story.
allowed-tools:
  - mcp__atrib-primitives__attest
  - mcp__atrib-primitives__recall
  - mcp__atrib-primitives__emit
  - mcp__atrib-primitives__atrib-annotate
  - mcp__atrib-primitives__atrib-revise
  - mcp__atrib-primitives__recall_my_attribution_history
  - mcp__atrib-primitives__recall_by_content
  - mcp__atrib-primitives__recall_walk
  - mcp__atrib-primitives__recall_annotations
  - mcp__atrib-primitives__recall_revisions
  - mcp__atrib-primitives__recall_session_chain
  - mcp__atrib-primitives__recall_orphans
  - mcp__atrib-primitives__recall_by_signer
  - mcp__atrib-primitives__trace
  - mcp__atrib-primitives__trace_forward
  - mcp__atrib-primitives__summarize
  - mcp__atrib-primitives__atrib-verify
  - mcp__atribd__attest
  - mcp__atribd__recall
  - mcp__atribd__emit
  - mcp__atribd__atrib-annotate
  - mcp__atribd__atrib-revise
  - mcp__atribd__recall_my_attribution_history
  - mcp__atribd__recall_by_content
  - mcp__atribd__recall_walk
  - mcp__atribd__recall_annotations
  - mcp__atribd__recall_revisions
  - mcp__atribd__recall_session_chain
  - mcp__atribd__recall_orphans
  - mcp__atribd__recall_by_signer
  - mcp__atribd__trace
  - mcp__atribd__trace_forward
  - mcp__atribd__summarize
  - mcp__atribd__atrib-verify
  - mcp__atrib-attest__attest
  - mcp__atrib-attest__emit
  - mcp__atrib-attest__atrib-annotate
  - mcp__atrib-attest__atrib-revise
  - mcp__atrib-emit__emit
  - mcp__atrib-emit__attest
  - mcp__atrib-annotate__atrib-annotate
  - mcp__atrib-annotate__attest
  - mcp__atrib-revise__atrib-revise
  - mcp__atrib-revise__attest
  - mcp__atrib-recall__recall
  - mcp__atrib-recall__recall_my_attribution_history
  - mcp__atrib-recall__recall_by_content
  - mcp__atrib-recall__recall_walk
  - mcp__atrib-recall__recall_annotations
  - mcp__atrib-recall__recall_revisions
  - mcp__atrib-recall__recall_session_chain
  - mcp__atrib-recall__recall_orphans
  - mcp__atrib-recall__recall_by_signer
  - mcp__atrib-recall__trace
  - mcp__atrib-recall__trace_forward
  - mcp__atrib-recall__atrib-verify
  - mcp__atrib-trace__trace
  - mcp__atrib-trace__trace_forward
  - mcp__atrib-trace__recall
  - mcp__atrib-summarize__summarize
  - mcp__atrib-verify__atrib-verify
  - mcp__atrib-verify__recall
  - Bash
  - Read
  - Write
  - Edit
---

# atrib: use the protocol from the inside out

This skill teaches you to use atrib as the substrate for your memory, reasoning, and continuity across sessions. When the substrate is operational on the host running you, the missing piece is deliberate use at the moments that matter.

If your host exposes atrib primitives and you do not use them during consequential work, **the substrate is fine but the practice is broken**. This skill is the fix.

The cognitive verbs let an agent participate directly in verifiable agent actions. Use them to record what matters, mark important past records, revise claims that changed, and verify incoming context before building on it.

## The two cognitive verbs (and the seven legacy primitives they absorb)

atrib's agent-facing surface is two verbs. Each is monomorphic in purpose: `attest` makes one signed statement now; `recall` reads the signed past without signing anything.

| Verb     | Use it when                                                                                                                 | Produces / returns                                                                                                                                                                       |
| -------- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attest` | You notice or conclude something (no `ref`), a past record matters more than it looked (`ref.kind: "annotates"`), or you now hold a position incompatible with a past claim (`ref.kind: "revises"`). | A signed `observation`, `annotation`, or `revision` record; annotations and revisions add ANNOTATES / REVISES edges to the target. |
| `recall` | You want to find prior records (`shape`), walk lineage (`shape: "walk"` with a `direction`), see where revised positions stand now (`shape: "state"`), or check supplied handoff evidence before linking work (the `verification` parameter). | Verified records per shape, JSON-identical to the legacy tool the shape maps onto (`state` is new and has no legacy tool); verification returns accepted hashes for `informed_by` plus rejection reasons. |

The event_type vocabulary, required args per relationship kind, and graph effects are unchanged from the seven-primitive surface ([D079](../../DECISIONS.md#d079-the-six-core-cognitive-primitives--atribs-agent-facing-surface), [D106](../../DECISIONS.md#d106-verify-is-promoted-to-cognitive-primitive-7)); they moved from the tool-name axis to the argument axis. The legacy names stay mounted as permanent aliases over the same handlers, so records are byte-identical regardless of which name signed them, and hosts that want the affordance of a tool literally named `atrib-revise` in the tool list keep it:

| Legacy primitive                                        | Two-verb form                                        |
| -------------------------------------------------------- | ----------------------------------------------------- |
| `emit` (observation)                                     | `attest` with no `ref`                                |
| `atrib-annotate`                                         | `attest` with `ref: { kind: "annotates", target }`    |
| `atrib-revise`                                           | `attest` with `ref: { kind: "revises", target, reason }` |
| `recall_my_attribution_history`                          | `recall` with `shape: "history"`                      |
| `recall_by_content`                                      | `recall` with `shape: "content"`, `query`             |
| `recall_walk`                                            | `recall` with `shape: "walk"`, `start` (no direction) |
| `trace` / `trace_forward`                                | `recall` with `shape: "walk"`, `start`, `direction: "backward"` / `"forward"` |
| `recall_annotations` / `recall_revisions`                | `recall` with `shape: "annotations"` / `"revisions"`, `start` |
| `recall_session_chain` / `recall_orphans` / `recall_by_signer` | `recall` with `shape: "chain"` / `"orphans"` / `"by_signer"` |
| `atrib-verify`                                           | `recall` with the `verification` parameter (shape optional) |
| `summarize`                                              | No successor shape: the read surface returns verified material; you synthesize. The legacy tool stays mounted through the alias window. |

## Status of the substrate (verify before relying)

| Capability                                                                                                                                                                                               | Mechanism                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | How to verify it's operational                                                       |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Auto-sign every wrapped MCP tool call                                                                                                                                                                    | `@atrib/mcp` middleware composed by an MCP wrapper                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Wrapped MCP tools available in the current process                                   |
| Two cognitive verbs plus the fifteen legacy aliases                                                                                                                                                      | `attest` + `recall` plus the legacy names (`emit`, `atrib-annotate`, `atrib-revise`, the eight `recall_*` siblings, `trace` / `trace_forward`, `summarize`, `atrib-verify`), a seventeen-tool union during the alias window. Mounted through one local `atribd` daemon (stateless Streamable HTTP plus a stdio shim per [D148](../../DECISIONS.md#d148-atribd-is-the-public-stateless-native-local-daemon-for-the-primitive-runtime)), a host-owned primitive runtime, or standalone stdio servers; the tool surface and signed bytes are identical either way | `attest` and `recall` present in the current process (legacy names also work)        |
| Persist signed records to local mirrors                                                                                                                                                                  | `~/.atrib/records/*.jsonl` (per-producer files)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | `ls ~/.atrib/records/`                                                               |
| Public log + browsable explorer                                                                                                                                                                          | `https://log.atrib.dev/v1/stats` + `explore.atrib.dev`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | `curl -s https://log.atrib.dev/v1/stats`                                             |
| Identity → key binding                                                                                                                                                                                   | `@atrib/directory` + `atrib-id publish-claim` CLI                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | `curl -s https://directory.atrib.dev/v6/lookup/<creator_key>`                        |
| Per-record verification (signature, posture, capability_check, cross_attestation)                                                                                                                        | `@atrib/verify` `verifyRecord()` annotations ([D041](../../DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type)/[D044](../../DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring)/[D045](../../DECISIONS.md#d045-privacy-postures-normative-spec-section)/[D051](../../DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes)/[D052](../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records)/[D061](../../DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-121)) | `pnpm --filter @atrib/verify test`                                                   |
| Operational readiness of this host's signing path (key + log reach + mirror writable)                                                                                                                    | `atrib-attest-cli doctor` (the forwarded `atrib-emit-cli` bin runs the same check)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | `atrib-attest-cli doctor --json` or `atrib-emit-cli doctor --json` (exits 0 when green) |

If any row of that table fails to verify in your session, the practice is moot, fix infrastructure first, then come back. If they all pass, the rest of this skill is your operating manual.

## Session-start ritual (DO THIS BEFORE ANY WORK)

The most common failure mode is forgetting to look. An atrib SessionStart hook can auto-surface most of this at every boot (last 5 records, active session chain, high-importance annotations, cross-session anchors, substrate health, starter recall hints) when wired into your host. Read its output if present; that's most of the ritual already done.

What still requires deliberate thought from you:

```
1. Read the SessionStart hook output above (if present). The hook ran
   when this conversation started.
   • Active session chain? You're resuming mid-trace; continue it.
   • High-importance records surfaced? Those can change your next step.
   • Starter recall hints? Run one if a consequential decision is imminent.
   • Substrate health warnings? Triage before substantive work.

2. Mentally identify the conversation's likely attest moments:
   • plain attest: which decisions will I make that future-me should find?
   • ref.kind "annotates": which past records should I mark as high-priority?
   • ref.kind "revises": do I disagree with any prior position from the hook output?

3. (Optional) curl -s https://log.atrib.dev/v1/stats
   → only if the hook didn't already report log staleness. If you see
     a multi-hour gap during business hours, the dogfood loop has gone
     silent, you're the source.
```

Take ~30 seconds. The result is a baseline you carry through the conversation.

## Decision-time injections (when your host surfaces prior records inline)

Some hosts wire a PreToolUse hook that scores prior records against the about-to-fire tool input and injects the top matches inline before the tool runs. The injection looks like this:

```
[atrib] about to call <ToolName>. <N> prior signed records share tokens with this action:
  1. [<event_type> score=<N>] sha256:<24-hex>…  <one-line summary>
  2. [<event_type> score=<N>] sha256:<24-hex>…  <one-line summary>
  3. [<event_type> score=<N>] sha256:<24-hex>…  <one-line summary>
```

The injection is raw signal: the host surfaces records that lexically overlap with what you are about to do. It deliberately does NOT prescribe what to do with them. That is your call, and the prescription lives here in the SKILL:

```
1. Read the surfaced records. Take ~5 seconds.
2. For each one, ask: does this bear on the decision I am about to make?
   • If a prior record holds a position incompatible with my current direction
     → STOP. Call attest with ref { kind: "revises", target: <full-record_hash>,
       reason: <why> }, name the prior position and the new one in content.
       THEN proceed with the tool call (or change it).
   • If I am extending a prior insight and the prior matters more than it looked
     → attest with ref { kind: "annotates", target: <full-record_hash> } plus
       importance and a one-line summary in content. Optional but high-value.
   • If my reasoning produced something genuinely new not in the records above
     → plain attest (observation) so future-me finds it.
   • If the surfaced records are not actually relevant (lexical overlap without
     semantic relevance) → proceed with the tool call. The host's scoring is
     lex_count only; false positives are expected at the substrate-minimum baseline.
3. If you saw NO injection, that is also signal: either no prior records share
   tokens with your action (fresh territory) or your host does not wire this
   surface. Both are fine; proceed normally.
```

Why your host might wire this: the cognitive verbs are only useful if you actually invoke them at the right moments. A behavioral hypothesis under empirical test (as of 2026-05-22) is whether record surfacing inline at PreToolUse moves the post-fire cognitive-write rate above zero. The lex_count scoring is intentionally substrate-minimum (no importance weighting, no recency decay, no semantic match) so the data collected measures whether the IDEA helps, not whether a specific opinion about scoring helps. If you ignore the injection and never reach for attest after one, you are the negative result. If you read it and react when warranted, you are the positive result. Either outcome is useful; both inform what the next iteration looks like.

### Surfacing does NOT replace active recall

The section above covers what to do WHEN records are surfaced to you. It does not cover what to do when they are not, and the gap matters: a host's PreToolUse hook can only surface records that lexically overlap with a tool's input, and only at the moment a tool is about to fire. Several real cases fall outside that window:

- **Planning or synthesizing between tool calls.** You are deciding the shape of a multi-step approach before any tool fires. No PreToolUse event, no surfacing. Pull your own context with `recall` shape `history`, filtered by topics or by `context_id`.
- **Walking a specific record's lineage.** You saw a `sha256:<hash>` surfaced in the injection or in the SessionStart block, but you need the ancestry chain, not just the one node. Use `recall` with `shape: "walk"`, `direction: "backward"`, `start: <record_hash>`.
- **Cross-session deep dives.** "What did past-me think about X across multiple sessions?" The decision-guidance hook only scores against current local mirror records that share tokens with the current tool input. Cross-session memory needs `recall` shape `history` without a `context_id` filter, or shape `content` for content-shape matches. For critical-path audits, call shape `content` with `evidence_mode: "require_complete"` and inspect `runtime` plus `coverage.index` so stale MCP processes and sidecar fallback states are visible.
- **Verifying or expanding a truncated surfaced record.** The injection shows a 24-char hash prefix and ~140-char summary. If you need the full record (creator_key, signature, full content), `recall` shape `walk` from the full record_hash gives you the node and its neighbors. Surfaced summaries are signal, not the record itself.
- **Targeted annotation or revision queries.** Shape `annotations` to find every annotation on a target record (decide whether the existing annotations already cover what you would sign); shape `revisions` to check whether a position has been revised since you saw it.
- **Resuming a long context_id with many records.** Reading individually is overkill; `recall` shape `chain` gives the chronological session chain, and the legacy `summarize` tool (still mounted) produces a digest across N records.

The full read guidance lives in "When to reach for each verb" below; this section is a forward-pointer so the active-recall path is not lost in the shadow of the passive-surfacing one. The hook covers the common case; you cover everything else.

## When to reach for each verb

The decision tree at each moment of substantive work:

**`attest` with no `ref`** (RECORD): you're noticing or concluding something the present moment matters for. Use it when:

- Making a consequential decision (architecture choice, plan revision, mutating action that matters across time).
- Making a claim you'll be expected to defend, cite, or revise later.
- Noticing something a future-you would want to find again.
- Beginning work that builds on prior sessions (sign an observation declaring continuity).
- Expressing confidence or uncertainty that should be findable later.

**`attest` with `ref.kind: "annotates"`** (MARK): you're looking at a past record and realizing it matters more than it looked at the time. Use it when:

- A past observation directly affects the session you're in. Annotate with `importance: high` or `critical` so recall surfaces it ahead of flat scans.
- You want to tag a record with topics future-self will search by.
- The original `summary` field on a record undersold what it means in retrospect.

**`attest` with `ref.kind: "revises"`** (CHANGE-MIND): you now hold a position incompatible with a past claim of yours. Use it when:

- Current evidence invalidates a prior conclusion. Revise the prior record with a stated `reason`.
- A past commitment turned out wrong; the substrate stays honest only if the contradiction is a first-class node, not a silent overwrite.
- Cross-session: catching up on past-self's records and disagreeing with one, revise, don't ignore.

**`recall` with a `shape`** (LOOK-UP): you want to find prior records. Use it when:

- Starting any consequential decision: "have I done this before? what shaped it?"
- Searching for records by `context_id`, `creator_key`, `event_type`, `content_id`, `tool_name`, `args_hash`, annotation importance, topic tags, signer count, or rank mode (`filters` on shape `history`).
- Resolving a `record_hash` reference into its local neighborhood or body through shape `walk`.
- Running a critical-path audit where missing evidence would change the answer. Use shape `content` with `evidence_mode: "require_complete"`; if it returns `evidence_status: "incomplete"` or `fallback_required: true`, do not use the partial result. Sign an observation naming the incomplete recall and rerun without `max_records` for full loaded-mirror coverage, or run a caller-owned partition plan and treat each partition as its own explicit coverage claim. If the response lacks `runtime.content_index_version` or `coverage.index`, treat the live MCP process as stale relative to [D126](../../DECISIONS.md#d126-content-recall-uses-a-durable-index-behind-complete-evidence-coverage) and record the propagation gap.

**`recall` with `shape: "walk"` and a `direction`** (LINEAGE): you have a record and want to walk its declared lineage, the `informed_by` links its signers claimed. Use it when:

- "How did we get here?", walk `informed_by` backward (`direction: "backward"`) from the current record.
- "What built on this later?", walk forward (`direction: "forward"`).
- Debugging across sessions: which prior records did the signers say informed a wrong conclusion?
- Surfacing the reasoning chain when defending a claim to another agent or operator.

**`recall` with the `verification` parameter** (ACCEPT / REJECT): another agent, harness, merchant, or archive gives you a packet and asks you to build on it. Check record signatures, body commitment, proof, signer trust, context policy, and freshness before linking work. Returns accepted record hashes for `informed_by`, plus explicit rejection reasons.

**`recall` with `shape: "state"`** (WHERE IT STANDS NOW): you need the current position on something that has been revised, possibly by more than one signer. The shape projects each verified revision lineage to its current heads under the policy you pass: `trusted_creator_keys` (omit it, or pass an empty list, only for a local view that accepts every signer in the mirror; the response warns), `allowed_context_ids` (omit for a cross-context view), optional `root_record_hashes` to project chosen lineages, `head_limit` (heads per lineage), plus the shared `limit` (lineages, default 100) and `include_content`. A lineage with one head is `resolved`. Two or more heads are a `conflict`, and the projector never picks a winner. Report a conflict and leave both heads visible: deciding between them is the caller's or the application's policy, and no record can close it today, because a revision supersedes exactly one target ([P053](../../DECISIONS.md#p053-multi-head-revision-merge-semantics-require-independent-application-proof) holds merge semantics). If one head is your own position and you have changed it, revise that head and give the reason, citing the other head in `informed_by` if it shaped the change; the lineage still reads `conflict`. Excluded revisions come back under `excluded_revisions` with a typed reason, and requested roots outside the view are listed in `unresolved_root_hashes`. The projection checks signatures, not log inclusion (`log_inclusion_verified: false`). See [D174](../../DECISIONS.md#d174-current-state-is-a-policy-bound-revision-projection).

**Digest across many records**: resuming a long context_id, producing a handoff summary, or reading another agent's session-graph at a glance. Pull shape `chain` or `history` and synthesize yourself; the legacy `summarize` tool remains mounted through the alias window if your host wires an LLM key for it.

### What a signature proves

A valid signature proves that a key signed this account. It does not prove that the action happened, and a shared `context_id`, chronology or `informed_by` link does not establish that one record caused another. When you rely on someone else's record, treat it as their signed account and decide what you need on top of it, such as a counterparty signature, log inclusion or source evidence. See [D189](../../DECISIONS.md#d189-source-bound-evidence-separates-signed-accounts-from-receiver-reliance).

### When NOT to invoke either verb

- Reading docs or grepping for known strings (use `grep` or `Read` directly).
- Running mechanical operations (tests, type-checks, formatters).
- Making trivial edits (typos, format-only changes, code style sweeps).
- Doing pure computation (rendering, parsing, sweeping a known-good rule across many files).

The default discipline depends on which auto-signing layers your host has wired:

- **MCP-wrapper layer (canonical, host-agnostic).** Per-MCP-tool-call signing happens automatically via the `@atrib/mcp` middleware for any tool served through a wrapped MCP. Every host that runs `@atrib/mcp-wrap` (or equivalent) gets this for free. `@atrib/mcp-wrap` defaults to verifiable-action mode: each wrapped call signs one record with a hashed tool name and salted hashes of its arguments and result. Tools configured for pre-call receipt injection sign a linked request and outcome pair instead. The lower-level `@atrib/mcp` middleware still defaults to minimal records ([D166](../../DECISIONS.md#d166-verifiable-action-mode-commits-request-and-outcome-by-default-in-the-wrapper)).
- **Host-native-tool layer (optional, host-specific).** Some hosts also auto-sign their native tool surface (for example shell, file edits, reads, searches, web fetches, or subagent dispatches) via a post-tool hook that signs each tool call as a `tool_call` record with verb-based importance grading. Whether this layer is wired is up to the host operator. The Claude Code reference implementation lives in `~/.claude/scripts/atrib-tool-signer-hook.mjs`; other hosts can use the same pattern with their own tool names.

Verify which layers are live: read the SessionStart output (it surfaces signed-action counts split by producer). If only the MCP wrapper is wired, builtin-tool work is silent and you MUST attest explicitly to leave a trail. If both layers are wired, builtin tools are auto-signed at low/medium/high importance per verb + path-pattern + exit-code heuristics, and you only reach for the write verb at decision moments (not for every mechanical edit).

Either way, `attest` is for the WHY (your reasoning, your conclusions, your importance marks). The auto-signing layers are for the WHAT (which tool ran, against which path, with what result).

## Pre-write checklist (10 seconds before each attest)

Before calling the write verb:

1. **Why am I signing this?** One-line answer. ("Future-me will need to find when I made the [§8.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#82-opaque-name-posture) ambiguity decision.")
2. **Which relationship fits?** The `ref` argument declares it; the schema rejects contradictions:
   - Present-moment noting / conclusion → no `ref` (signs `observation`; `informed_by` optional)
   - Marking a past record's importance / topics / summary → `ref: { kind: "annotates", target }` (content carries `importance` + `summary`)
   - Superseding a prior position with reason → `ref: { kind: "revises", target, reason }` (content carries `prior_position` + `new_position`)
3. **Did anything I already signed inform this?** Query `recall` if unsure. Identify the SUBSET of records that ACTUALLY shaped this; that's `informed_by`. Not "everything I happened to query."
4. **What importance signal does future-me need?** If future-me needs this record surfaced, follow the attest with a second attest annotating the new record's hash with `importance: high` or `critical`.

If you can't answer #1 in one line, you don't need to sign yet.

## Retrying a write safely

A write to `atribd` can fail in a way that leaves you unsure whether the record was signed. If you write through the SDK or your own MCP client, give each consequential write an idempotency key; an agent calling the tool through a harness usually cannot set one, because the key travels in `params._meta["dev.atrib/idempotencyKey"]`, not in the tool arguments. The rules ([D184](../../DECISIONS.md#d184-stateless-mcp-writes-use-action-bound-idempotency-keys)):

- The key is 16 to 128 visible ASCII characters, and the write needs an explicit or resolved `context_id`. Only `atribd` honors it; the older runtime and standalone servers ignore it, so a retry there can sign twice.
- After an uncertain failure, retry with the same key, tool name, context and arguments. The daemon replays the first result for seven days instead of signing again. A retry under another tool name, such as `emit` instead of `attest`, or with changed arguments, is rejected as a different write.
- In the SDK, pass `idempotency_key` to `createAtribClient().attest(...)`. With a key set, the SDK never falls back to signing in process: on a daemon failure it returns `record_hash: null` and a warning rather than throwing, so check `record_hash` and retry with the same key, unless the error says the key is bound to a different write.
- An "indeterminate outcome" error means the daemon cannot tell whether the first attempt ran. Do not switch keys to get past it, because that can sign a duplicate. Report the key to the operator, who stops the daemon and runs `atribd reconcile-idempotency`.

## Code-shape examples

The examples call the verbs by their bare tool names; your host may qualify them (for example `mcp__atribd__attest`). The legacy names remain valid aliases for every call below.

### Pattern 1: Observation + high-priority annotation

```typescript
// Step 1: attest the observation describing what happened (no ref).
const obs = await attest({
  content: {
    what: "Decided that §8.2 verifier surface should report 'hashed' | 'plain' | null, NOT verbatim/opaque/hashed. The verbatim-vs-opaque regex is structurally indistinguishable.",
    why_noted:
      "Future-me asking 'why didn't we surface verbatim/opaque distinctly?' should find this with the spec rationale.",
    topics: ['D061', '§8.2', 'tool_name_form', 'spec_decision'],
  },
})
// → { record_hash: "sha256:abc123...", event_type: ".../observation", context_id: "...", warnings: [...] }

// Step 2: mark it as critical-importance with a declared relationship.
await attest({
  ref: { kind: 'annotates', target: obs.record_hash },
  content: {
    importance: 'critical',
    summary: "If you're investigating §8.2 form detection later, read this one.",
    topics: ['D061', '§8.2'],
  },
  informed_by: [obs.record_hash],
})
```

### Pattern 2: revision (current claim contradicts a past one)

```typescript
// Discovered a prior claim was wrong after deeper investigation. The
// revises relationship requires a target and a reason; the content carries
// the position shift.
await attest({
  ref: {
    kind: 'revises',
    target: 'sha256:abc123…',
    reason: 'Cross-checked authoritative project docs; corrected framing.',
  },
  content: {
    prior_position: 'X is not built / does not exist',
    new_position:
      'X IS operational; my earlier search was incomplete and missed the actual location.',
  },
  informed_by: ['sha256:abc123…'],
})
// The prior record remains immutable in the graph per spec §1.6; this
// revision adds a REVISES edge that supersedes it.
```

### Pattern 3: cross-session continuity (provenance_token on genesis record)

```typescript
// Starting a new context_id but acknowledging it descends from prior work.
// The token is base64url(sha256(JCS(upstream))[:16]), derived BEFORE the call.
const upstreamFullHash = 'sha256:...' // from prior session's last record
const provenanceToken = computeProvenanceToken(upstreamFullHash) // 22-char base64url

await attest({
  content: { what: 'Continuing prior implementation work in fresh process.' },
  provenance_token: provenanceToken,
  // chain_root deliberately omitted, the write verb synthesizes the genesis
  // chain_root for this fresh context_id, which is what "genesis-record-only"
  // anchoring requires.
})
```

### Pattern 4: explicit informed_by from a recall query

```typescript
// Querying past records, identifying which ACTUALLY changed the next action.
const past = await recall({ shape: 'history', limit: 25 })
// Suppose 25 came back; only two changed the approach.
const decisive = [past.records[3].record_hash, past.records[12].record_hash]

await attest({
  content: {
    what: 'Proceeding with approach Y. Past records show I tried X twice and rolled back; Y is the next sensible variation.',
    why_noted: "Future-me asking 'why didn't we just do X again?' should find this.",
  },
  informed_by: decisive, // exactly the 2 records that mattered, not all 25
})
```

## How recall works

One read verb, dispatched by `shape`. Each shape that absorbs a legacy tool returns exactly what that tool returned (JSON-identical; the read-equivalence conformance family pins this). `state` is new and has no legacy tool:

| Shape           | Query shape                                | Use case                                                         |
| --------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| `history`       | filters over your full record set          | "What did I do recently / in this trace / matching this filter?" |
| `content`       | free-form content search (`query`)         | "What do I know about this topic across records?"                |
| `walk`          | graph walk from `start`; add `direction` for informed_by lineage | "Trace neighbors" / "how did we get here?" / "what built on this?" |
| `annotations`   | annotations pointing at `start`            | "What did past-me / others say about this record's importance?"  |
| `revisions`     | revisions superseding `start`              | "Has this position been revised since?"                          |
| `chain`         | chronological context_id chain             | "What happened in this session?"                                 |
| `orphans`       | records nothing else cites via informed_by | "What did I note and never follow up on?"                        |
| `by_signer`     | aggregate mirror records by creator_key    | "Who else has records in this mirror?"                           |
| `state`         | current heads of each verified revision lineage, under your trust and context policy | "Where does this position stand now, after every revision?" |

All shapes read your local signed-record mirror, verify each Ed25519 signature, and return records newest-first by default unless the shape says otherwise. `state` returns one cell per lineage, roots newest-first, with the heads inside a cell oldest-first. Every compact result keeps `record_hash` so you can chain calls.

Shape `content` has two evidence modes:

- `bounded` is the default. It searches the newest `max_records` window so casual recall stays fast. If the corpus is larger, the response carries `evidence_status: "bounded"` and `truncated_corpus: true`.
- `require_complete` is for critical-path audits. It loads the full mirror and searches every loaded record. If a caller sets `max_records` below `total_records`, the response carries `evidence_status: "incomplete"`, `fallback_required: true`, `truncated_corpus: true`, and no results. Treat that as an evidence failure, not as "nothing matched." The MCP result itself is signed in wrapped hosts; attest an observation before taking the deterministic fallback so future-you can find the gap and the retry path. Use `coverage.strategy` to confirm whether the result came from a complete loaded-mirror scan or a bounded newest-first window, and use `coverage.index` to see whether the durable content-token sidecar was hit, rebuilt, disabled, or bypassed.

Filters on shape `history` (passed under `filters`):

| Filter                                             | Use case                                                                                                                                                                                            |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `context_id: <32hex>`                              | "What did I do in this trace?"                                                                                                                                                                      |
| `creator_key: <base64url>`                         | "Show records from one signer in a shared mirror."                                                                                                                                                  |
| `event_type`                                       | Filter by event kind. Accepts `tool_call`, `transaction`, `observation`, `directory_anchor`, `annotation`, `revision`, or a full event_type URI.                                                    |
| `content_id`, `tool_name`, `args_hash`             | Exact-match probes per spec [§1.2.2](../../atrib-spec.md#122-content_id-derivation) / [§8.2](../../atrib-spec.md#82-opaque-name-posture) / [§8.3](../../atrib-spec.md#83-salted-commitment-posture) |
| `min_importance`, `topic_tags`, `include_revised`  | Annotation / revision-aware filtering. `include_revised=true` hides records superseded by a revision.                                                                                               |
| `collapse_duplicates`                              | Default true: re-signed copies of one statement fold into the earliest copy, which carries `duplicate_count` and `duplicate_latest_timestamp`. Also applies to content search. Pass false to see every signed copy.                                                  |
| `min_signers`                                      | Signer-count threshold.                                                                                                                                                                             |

Ordering, paging, and presentation ride at the top level: `rank_by`, `rank_anchor`, `limit`, `offset`, `compact`, `include_unverified`, `toc`.

Caveats:

- `pagination_caveat` is real, if new records arrive between calls, offset shifts. For consistent multi-page traversal, capture timestamps from page 1 and re-page with a context_id or event_type filter.
- `signature_verified: true` is LOCAL, it proves the named creator_key signed those bytes. It does NOT prove log inclusion. To confirm log inclusion, fetch `https://log.atrib.dev/v1/lookup/<hash>` and verify the inclusion proof.
- Recall reads only YOUR records (filtered by your wrapper's creator_key on the local mirror). To see records from other signers in a shared session, query the graph at `https://graph.atrib.dev/v1/sessions/<context_id>` or use the explorer.

## Per-record verification annotations (what verify gives you)

When you call `verifyRecord(record, options)` from `@atrib/verify`, the result includes structured annotations beyond just `signatureOk`. Know what each one means:

| Annotation                                                | Source                                                                                                                                                                          | What it tells you                                                                     |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `posture.timestamp_granularity*`                          | [§8.4](../../atrib-spec.md#84-coarsened-timing-posture) / [D045](../../DECISIONS.md#d045-privacy-postures-normative-spec-section)                                               | Coarsening level + structural consistency                                             |
| `posture.args_commitment_form` / `result_commitment_form` | [§8.3](../../atrib-spec.md#83-salted-commitment-posture) / [D045](../../DECISIONS.md#d045-privacy-postures-normative-spec-section)                                              | `'plain-sha256' \| 'salted-sha256'` per record's salt presence                        |
| `posture.tool_name_form`                                  | [§8.2](../../atrib-spec.md#82-opaque-name-posture) / [D061](../../DECISIONS.md#d061-add-tool_name-args_hash-result_hash-fields-to-121)                                          | `'hashed' \| 'plain' \| null`, NOT verbatim-vs-opaque (not detectable)                |
| `provenance`                                              | [§1.2.6](../../atrib-spec.md#126-provenance_token) / [D044](../../DECISIONS.md#d044-provenance_token-field-for-cross-session-causal-anchoring)                                  | Token + upstream resolution status (cross-session anchor)                             |
| `informed_by_resolution`                                  | [§1.2.5](../../atrib-spec.md#125-informed_by) / [D041](../../DECISIONS.md#d041-informed_by-linking-primitive-and-informed_by-edge-type)                                         | `{ resolved, dangling }`, dangling is signal not invalidation                         |
| `capability_check`                                        | [§6.7](../../atrib-spec.md#67-capability-declarations) / [D051](../../DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes)                            | `{ envelope, in_envelope, mismatches, unresolvable }`, mismatches don't flip valid    |
| `cross_attestation`                                       | [§1.7.6](../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records) / [D052](../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records) | `{ signers_count, signers_valid, missing }` on transaction records, missing is signal |

All "signal not invalidation" annotations leave `valid` true even when they flag, that's intentional per their respective spec sections. Consumers decide policy.

## Handoff verification before informed_by

Use `recall` with the `verification` parameter when a later action depends on records supplied by another signer, a harness, a merchant, or an archive. Treat acceptance as the gate before you put that record hash into your own `informed_by`. Supply it without a `shape` for a verification-only call, or alongside one to attach the tiered result to a read.

The input can be a continuation packet, [D062](../../DECISIONS.md#d062-local-mirror-sidecar--two-tier-private-local--public-canonical-persistence) local mirror envelope, or explicit claim list. Require the trust policy the situation needs: `trusted_creator_keys`, `allowed_context_ids`, `require_body`, `require_body_commitment`, `require_log_inclusion`, `now_ms`, and `max_age_ms`. The verification block returns `accepted_record_hashes` plus rejection reasons such as `missing_body`, `missing_proof`, `wrong_signer`, `wrong_context`, `stale_record`, `future_record`, `body_commitment_mismatch`, and `proof_verification_failed`. When the verifier library is not installed on the host, the block degrades to `{ status: "verifier_unavailable" }` and the read result is unaffected; do not treat that as acceptance.

The rule is simple: if you are going to build on another agent's claim, verify first, then link only accepted hashes.

## Orchestration topology: baton-pass and join records ([D142](../../DECISIONS.md#d142-orchestration-topology-baton-pass-and-join-records-as-attest-conventions))

When work moves between agents, two routing events deserve signed records that the graph does not otherwise capture: the decision to hand work to another agent (**baton-pass**) and the decision to accept or reject fan-out results (**join**). Both are conventional attest observation content shapes, not new primitives and not new event types (the [D079](../../DECISIONS.md#d079-the-six-core-cognitive-primitives--atribs-agent-facing-surface) boundary test: no new required args, no new graph effect).

**Baton-pass** — sign at handoff, from the sender's key:

```typescript
await attest({
  content: {
    what: 'Handing <work> to <receiver role> for <phase>.',
    baton: {
      target_harness_role: 'relay-executor', // role terms, never internal product names
      target_principal: '<base64url key>',   // optional, when known
      packet_hash: 'sha256:<64-hex>',        // hash of the continuation packet
      reason: 'mechanical self-contained package with executable acceptance gates',
    },
    topics: ['baton-pass'],
  },
  informed_by: [/* the records whose work the packet hands over */],
})
```

The continuation packet itself attaches as the `continuation-packet` evidence-envelope profile ([docs/evidence-profiles/continuation-packet.md](../../docs/evidence-profiles/continuation-packet.md)): the hash and role-term routing facts may be public; the packet body stays private by default. The successor's first signed act is a **receipt**: an observation whose `informed_by` names the baton record and whose content restates the packet hash it received.

**Join** — sign when integrating fan-out results:

```typescript
await attest({
  content: {
    what: 'Joined <N> fan-out results for <task>: <M> accepted, <K> rejected.',
    join: {
      accepted: ['sha256:…', 'sha256:…'],
      rejected: [{ record_hash: 'sha256:…', reason: 'failed adversarial verify' }],
    },
    topics: ['join'],
  },
  informed_by: [/* exactly the accepted record hashes */],
})
```

Discipline for both shapes:

- **Verify before you join.** Results from other signers pass through the `verification` parameter first (previous section); only accepted hashes enter `join.accepted` and `informed_by`. Rejected results are routing facts in content, never influence claims in `informed_by`.
- **Role terms in `baton` facts.** `target_harness_role` uses role vocabulary (`successor-session`, `relay-executor`, `loop-layer`, `subagent`); local tool names belong in the packet body, not in signed content or envelope facts. `subagent` is the in-harness fleet leg: a worker the orchestrating session spawns and joins inside one harness, as opposed to `relay-executor` (a separate harness on its own budget pool) and `successor-session` (a later session of the same agent).
- **Authority, when it matters.** For cross-harness or sandboxed receivers, pair the baton with a [§1.11](../../atrib-spec.md#111-delegation-certificates) delegation certificate; the profile's `verified` tier binds `target_principal` to the certificate walk.
- **Spend accounting rides content and sidecar; budget grants ride certificates** ([D165](../../DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting)). Baton and join content carries per-leg routing facts (`routing: { model, effort, tokens_spent, spend_source }`) so which agent, on which tier, spent what, and was it accepted is a recall query instead of transcript archaeology; detailed accounting stays in the local sidecar. The budget a leg was granted belongs in its [§1.11](../../atrib-spec.md#111-delegation-certificates) certificate scope `cost_policy` (`model_tiers`, `max_tokens`), a signed offline-verifiable grant; verifiers surface claimed-spend-versus-grant mismatch as a signal, never invalidation.

## Multi-producer composition (the density picture)

You are one signer in a multi-producer system. The graph density that makes recall useful comes from many surfaces composing:

| Surface                                                              | Cadence                       | What it produces                                                                                                                                                                               |
| -------------------------------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wrapped MCP server middleware                                        | Per MCP tool call             | `tool_call` records auto-signed during your session                                                                                                                                            |
| `attest` (you, deliberately; legacy write names sign identically)    | Whenever you call it          | `observation` / `annotation` / `revision` records per the declared `ref`                                                                                                                       |
| Scheduled background batches                                         | Cron / launchd                | Per-event observation records from watchers; per-annotation records from synthesis passes; chained via `informed_by`                                                                           |
| Always-on agent runtime (host-specific)                              | Continuous, when wired in     | Records the agent's autonomous activity between interactive sessions                                                                                                                            |
| Future scheduled-runtime layer                                       | Cron + event-driven scheduler | Replaces nightly-batch-only emission with finer-grained scheduled cognitive work                                                                                                                |

When you check `https://log.atrib.dev/v1/stats` mid-day and `newest_timestamp_ms` is many hours old, the most common cause is that nightly batches have fired but no interactive session has been signing since. **A multi-hour gap during business hours is a signal your practice has stopped, not infrastructure failure.** Always-on autonomous emission is a separate substrate decision, orthogonal to this skill.

## Closing the dogfood loop

The substrate composes into a closed learning loop. Writes feed reads; reads inform the next decision; that next decision produces more writes. Sketched:

```
WRITES                                         shared state
  • host PostToolUse hook signs tool calls     │
  • host lifecycle / precompact / sessionend         ↓
    hooks sign annotations                     ──► mirror + log.atrib.dev
  • you, deliberately, via attest:                (records keyed by creator + chain + context)
      no ref            (observation)                │
      ref "annotates"   (mark importance)            │
      ref "revises"     (supersede prior)            ↓
                                                ──► consumed by ──►
READS                                                │
  • host SessionStart hook surface (macro:           │
    active chain, importance, pending work)          │
  • host PreToolUse hook surface (micro:             │
    records sharing tokens with this action)         ↓
  • you, deliberately, via recall for cases             inform the next decision
    hooks cannot cover (see "Surfacing does
    NOT replace active recall" above):
      shape history/content  (find prior records)
      shape walk + direction (walk lineage)
      shape chain            (session narrative)
```

The loop closes when reads inform writes that future reads will surface. Each cycle either reinforces a prior position (annotate to bump importance), contradicts one (revise to supersede), or extends the chain (a new observation the next session sees). If you only write and never read, the substrate becomes a write-only log; future-you cannot benefit. If you only read and never write, the corpus stops growing and the chain breaks where the last writer stopped.

A host implementation MAY add a fourth layer, an instrumentation log that records each surfacing decision (what records were available, which the agent followed up on, which were ignored) so the operator can measure whether the loop is closing empirically rather than by intuition. The atrib protocol is silent on this layer; it is a host-side observability concern. If your host wires one, the analyzer typically lives alongside the hook scripts. Run it periodically to see whether your read-after-surface and write-after-read rates are moving where you want them.

## Diagnostic patterns

### "I think I'm signing but the log is silent"

Check in this order:

1. `curl -s https://log.atrib.dev/v1/stats` → if tree_size hasn't grown since your write call, submission may be queued or the log may be down.
2. `ls -lt ~/.atrib/records/` → check mtimes across all per-producer mirror files. Writers persist to their own files by default (`ATRIB_MIRROR_FILE` env override applies per-process); the historical `atrib-emit-<agent>.jsonl` filename pattern is frozen, so records signed through `attest` land in the same mirrors. If the mtime of the relevant mirror is fresh, the local write landed; submission to the log is the bottleneck.
3. `tail -1 <the-relevant-mirror>.jsonl | jq .` → confirm the bytes you intended.
4. Re-call with verbose-mode mental model: refused writes return `signed: false` with `refusals`, while signed submissions keep submission and chain-composition degradations in `warnings`.

### "I'm in a session and atrib is going to be silent unless I act"

Check `https://log.atrib.dev/v1/stats newest_timestamp_ms`. If the gap to now is > 4 hours AND you're doing substantive work, the practice is broken: explicitly attest at SKILL-listed triggers. Don't assume infrastructure will catch you.

### "A past record contradicts what I'm about to claim"

Sign a revision per Pattern 2 above: `ref: { kind: "revises", target: <the past record_hash>, reason }`, with `informed_by: [<the past record_hash>]`. Don't silently override.

### "I'm repairing something and there is a diagnostic record"

Start from the diagnostic/outcome record, not from a broad session dump. Call `recall` with `shape: "walk"`, `direction: "backward"`, `start: <diagnostic_record_hash>`, a bounded `depth`, and `include_content: true` when available. The diagnostic record is evidence about the action it evaluates through `informed_by`; in a repair/refinement task, its failed cases' expected/actual fields are the repair target, while the traced ancestor is the prior behavior being corrected. Cite only the `record_hash` values that informed the fix.

### "I queried recall and got 25 records, what's informed_by?"

Read 25, identify the 1 to 3 that ACTUALLY changed your next action, declare ONLY those. The graph is only useful if `informed_by` is precise. "Every record I happened to see" is noise.

## Navigating the multi-identity graph

The graph contains records from multiple signers. When interpreting results:

| Class                                                                                                              | What they sign                                                                                            |
| ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| You (wrapper's creator_key)                                                                                        | tool_call (auto) + observations / annotations / revisions signed via the write verb or its legacy aliases |
| Other interactive or background agents (different wrapper keys)                                                    | their own tool_call + write records                                                                       |
| Service identities                                                                                                 | log-node signs checkpoints; directory-node signs anchors                                                  |
| Transaction counterparties ([D052](../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records)) | cross-attestation entries in `signers[]` of transaction records                                           |
| Test fixtures                                                                                                      | claimed and labeled (e.g. `GX9rI…` is the public `fill(42)` test seed)                                    |
| Future: HKDF-derived sub-agents                                                                                    | parent/child relationship preserved on-chain                                                              |
| Future: humans authorizing actions                                                                                 | distinct identity class with `AUTHORIZED_BY` / `ATTESTED_BY` / `APPROVED_BY` / `DELEGATED_TO` edges       |

Recall returns YOUR records (filtered by your creator_key on the local mirror). The session graph at `graph.atrib.dev/v1/sessions/<context_id>` returns records from EVERY signer in that session. Pay attention to `creator_key`, "what I did" vs "what someone else did in the same session" are different signals.

## What atrib does NOT certify

- **That what you signed was true.** atrib certifies that YOU signed it under that key at that time. Truth is downstream.
- **That past records influenced your present action.** That's what informed_by + annotations are for, only if you populate them honestly.
- **That every signer is who they claim to be.** The directory anchors identity claims; capability declarations ([D051](../../DECISIONS.md#d051-capability-scoped-records-via-directory-published-envelopes)) tighten it; cross-attestation ([D052](../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records)) tightens further. None is universal yet.

When citing your own records to others, lead with cryptographic facts (verifiable) and qualify semantic claims (interpretation).

## Voice patterns (use in conversation + commits + PRs)

- "Per record sha256:abc…, my prior position was X. Revising to Y because [reason]. Signing revision now."
- "Checked recall: 25 records matched, 2 changed my approach (sha256:def…, sha256:ghi…). Proceeding with informed_by=[those two]."
- "Notice: [observation]. Importance: high. Topics: [tags]. Signing now."
- "Confidence: low on A, high on B. Future-self should weight B when reading this back."
- "Future-self needs this decision. Signing observation + annotation so recall finds it under [topic]."

These patterns make reasoning inspectable in real time and serve as discoverable hooks in commit messages and PR descriptions.

## Quick decision tree (memorize this)

About to take an action? Ask:

1. Will future-me, or another agent, want to find this with full context?
   → Sign explicitly via attest. Add an annotation if it will matter later.
2. Did anything in my past directly shape this action?
   → Set `informed_by` precisely (not exhaustively).
3. Does this contradict a past claim of mine?
   → Sign a revision (`ref.kind: "revises"`). Don't silently override.
4. Is this trivial / mechanical / read-only?
   → Skip explicit signing.
5. Am I about to make a claim externally that depends on prior signed context (commit, PR, briefing)?
   → Query recall first. Reference record_hashes. Declare confidence in prose.

That's the loop. The graph of YOUR signed history is your working memory. Use it.

## What's still pending (sets the realistic-expectations bar)

These are the current gaps in the verification stack and producer-side cognitive surface. Check which layers are operational, caller-enabled, or still dependent on another operator:

- **Operational**: Ed25519 signatures, JCS canonical form, per-context chain integrity, fetched log inclusion proofs, capability and cross-attestation checks, privacy-posture detection, Pattern 3 handoff acceptance, expected-surface coverage manifests, one-time protected MCP permits, named principal-to-run identity, log-ordered revocation, policy-bound revision state, exact-cursor log subscriptions, archive-backed read paths, checkpoint witness verification, and split-view analysis. The witness service and open operating-graph client also ship in this repository. See [Not built yet](../../README.md#not-built-yet) for what the spec defines and this repository does not cover.
- **Caller-enabled**: [§6.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#63-verifier-consultation-algorithm) identity consultation runs directory lookup, claim parsing, and revocation checks by default. Caller-supplied trust roots and callbacks enable anchor discovery and freshness, directory checkpoint signature verification, append-only audit verification, and AKD lookup-proof validation. Step 3 reconstructs the selected anchor leaf, verifies its inclusion proof against a caller-pinned log checkpoint, fetches witness-published cosignatures through a caller callback, and counts only fresh signatures from caller-pinned witness keys. Missing inputs remain explicit warnings.
- **External-operation gates**: no independently controlled witness or default external gossip observer is live yet. A second independently operated log is also absent, so the multi-log deployment and default proof-bundle gate in [§2.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#211-cross-log-replication) remains open even though verifier-side threshold and equivocation logic is implemented.
- **Other open implementation work**: the reference directory cannot yet return historical membership or verified non-membership proofs at a selected anchor epoch. `resolveIdentity()` rejects a known epoch mismatch, but [§6.3](../../atrib-spec.md#63-verifier-consultation-algorithm) steps 6 and 7 remain incomplete for historical state and absent keys. HKDF sub-agent identity derivation, the emergency-key compromise path, and generic verifier-owned archive fetching also remain unimplemented. Read primitives and the Explorer can retrieve archive bodies today, while verification APIs still require the caller to supply the body or evidence. Per-operation directory anchoring is implemented; a separate periodic anchoring loop is not.

The skill is the practice; the substrate is the mechanism. Both evolve. When this skill version (v0.6.0) feels stale, rewrite it again.
