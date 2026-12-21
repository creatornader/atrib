---
name: atrib
version: 0.8.0
description: |
  Use when working with atrib's `attest` and `recall` verbs or the atribd
  daemon: when to sign an observation, mark or revise a past record, read
  prior records before a consequential decision, and verify another
  signer's records before building on them.
allowed-tools:
  - mcp__atribd__attest
  - mcp__atribd__emit
  - mcp__atribd__atrib-annotate
  - mcp__atribd__atrib-revise
  - mcp__atribd__recall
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
  - Bash
  - Read
---

# atrib: use the protocol from the inside out

This skill is for developers who run the `atribd` daemon, or a host that serves the same tools. It says when to use atrib's two verbs. The tool schemas say how: read them for arguments, shapes and filters.

If your host serves these tools and you do not use them during consequential work, the substrate is fine but the practice is broken. Before relying on them, run `atrib-attest-cli doctor --json` (exits 0 when the key, log and local mirror are all usable). See [STATUS.md](../../STATUS.md) for what is implemented.

## The two verbs

| Verb     | Use it when                                                                                                                                                                                                                              |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attest` | You notice or conclude something (no `ref`), a past record matters more than it looked (`ref.kind: "annotates"`), or you now hold a position incompatible with a past claim (`ref.kind: "revises"`).                                     |
| `recall` | You want prior records (`shape`), their declared lineage (`shape: "walk"` with a `direction`), where a revised position stands now (`shape: "state"`), or to check handoff evidence before linking to it (the `verification` parameter). |

The legacy tool names (`emit`, `atrib-annotate`, `atrib-revise`, the `recall_*` family, `trace`, `trace_forward`, `atrib-verify`) are permanent aliases that sign byte-identical records ([D164](../../DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)). `summarize` has no `recall` shape: read the records and synthesize yourself.

## When to reach for each verb

**`attest`, no `ref` (record):**

- Making a consequential decision: an architecture choice, a plan revision, an action that matters across time.
- Making a claim you will be expected to defend, cite or revise later.
- Noticing something a future session would want to find again.
- Beginning work that builds on prior sessions. In a fresh context that continues earlier work, pass `provenance_token`, derived from the upstream record with `deriveProvenanceToken(record)` in `@atrib/sdk`.
- Stating confidence or uncertainty that should be findable later.

**`attest`, `ref.kind: "annotates"` (mark):**

- A past record directly affects the session you are in. Annotate it with `importance: high` or `critical` so recall surfaces it ahead of flat scans.
- You want to tag a record with the topics a later search will use, or its summary undersold what it means in retrospect.

**`attest`, `ref.kind: "revises"` (change your mind):**

- Current evidence invalidates a prior conclusion. Revise the prior record with a stated `reason`.
- The substrate stays honest only if the contradiction is a first-class record, not a silent overwrite. When you catch up on earlier records and disagree with one, revise it; don't ignore it.

**`recall` with a `shape` (look up):**

- Before any consequential decision: have I done this before, and what shaped it?
- Planning between tool calls, resuming a long context, or asking what earlier sessions thought about a topic. A host that surfaces records before a tool call only shows what overlaps that one call; everything else is yours to pull.
- A critical-path audit where missing evidence would change the answer: use shape `content` with `evidence_mode: "require_complete"`. If the result says `evidence_status: "incomplete"` or `fallback_required: true`, do not use it. Sign an observation naming the gap, then rerun without `max_records`.

**`recall`, `shape: "walk"` with a `direction` (lineage):** "how did we get here?" walks `informed_by` backward; "what built on this?" walks forward. Use it to debug a wrong conclusion across sessions, or to show the reasoning behind a claim.

**`recall`, `shape: "state"` (where it stands now):** two or more heads in a lineage are a `conflict`, and the projector never picks a winner. Report the conflict and leave both heads visible; choosing is the caller's policy ([D174](../../DECISIONS.md#d174-current-state-is-a-policy-bound-revision-projection)). If one head is your own position and you have changed it, revise that head and give the reason.

If a host surfaces prior records before a tool call, read them: revise, annotate, or proceed if they are only a lexical match.

### When not to invoke either verb

- Reading docs or searching for known strings.
- Running mechanical operations: tests, type checks, formatters.
- Trivial edits: typos, formatting, style sweeps.
- Pure computation: rendering, parsing, applying a known rule across many files.

`attest` is for the why: your reasoning, conclusions and importance marks. Auto-signing layers, such as a wrapped MCP server, record the what. If only MCP tools are wrapped on your host, your built-in tool work (shell, file edits, reads) leaves no record, so attest explicitly at decision points.

## Pre-write checklist

Before calling `attest`:

1. **Why am I signing this?** One line. If you can't answer it in one line, you don't need to sign yet.
2. **Which relationship fits?** No `ref` for a present-moment note or conclusion; `annotates` to mark a past record's importance, topics or summary; `revises` to supersede a prior position, with a `reason` and the prior and new positions in content.
3. **Did anything I already signed inform this?** Recall if unsure. `informed_by` is the subset of records that actually shaped this action, not everything you happened to read.
4. **Does a later session need this surfaced?** Follow it with an annotation of the new record's hash at `importance: high` or `critical`.

After a write fails and you cannot tell whether it signed, recall before retrying. Only `atribd` honors an idempotency key, and an agent calling the tool through a harness usually cannot set one, so a blind retry can sign twice ([D184](../../DECISIONS.md#d184-stateless-mcp-writes-use-action-bound-idempotency-keys)).

## Examples

The examples use bare tool names; your host may qualify them (for example `mcp__atribd__attest`).

### Observation, then a high-importance annotation

```typescript
const obs = await attest({
  content: {
    what: "Decided the §8.2 verifier surface reports 'hashed' | 'plain' | null, not verbatim or opaque: the two are indistinguishable.",
    why_noted: "A later 'why not report verbatim separately?' should find the rationale.",
    topics: ['D061', '§8.2', 'spec_decision'],
  },
})

await attest({
  ref: { kind: 'annotates', target: obs.record_hash },
  content: { importance: 'critical', summary: 'Read this before changing §8.2 form detection.' },
  informed_by: [obs.record_hash],
})
```

### A revision, when a current claim contradicts a past one

```typescript
await attest({
  ref: {
    kind: 'revises',
    target: 'sha256:abc123…',
    reason: 'Cross-checked the authoritative docs; my earlier search missed the location.',
  },
  content: {
    prior_position: 'X is not built',
    new_position: 'X is operational',
  },
  informed_by: ['sha256:abc123…'],
})
```

The prior record stays immutable; the revision adds a REVISES edge that supersedes it.

### Precise `informed_by` from a recall

```typescript
const past = await recall({ shape: 'history', limit: 25 })
// 25 came back; only two changed the approach.
const decisive = [past.records[3].record_hash, past.records[12].record_hash]

await attest({
  content: {
    what: 'Proceeding with approach Y. I tried X twice and rolled back.',
    why_noted: "A later 'why not X again?' should find this.",
  },
  informed_by: decisive, // the 2 that mattered, not all 25
})
```

## Reading what recall returns

- **Recall returns every signer in the local mirror.** Pass `filters.creator_key`, or check `creator_key` on each record, before you call a record yours.
- **`signature_verified: true` is local.** It proves the named key signed those bytes, not that the record is in the log. To confirm inclusion, fetch `https://log.atrib.dev/v1/lookup/<hash>` and verify the proof.
- **A `bounded` content search that finds nothing has not shown the record is absent.** It searched only the newest window; check `evidence_status` and `truncated_corpus`.
- **`include_revised: true` hides superseded records**, despite its name.

### What a signature proves

A valid signature proves that a key signed this account. It does not prove that the action happened or that the content is true, and a shared `context_id`, chronology or `informed_by` link does not establish that one record caused another. When you rely on someone else's record, treat it as their signed account and decide what you need on top of it, such as a counterparty signature, log inclusion or source evidence ([D189](../../DECISIONS.md#d189-source-bound-evidence-separates-signed-accounts-from-receiver-reliance)). When you cite your own records, lead with the verifiable facts and qualify the interpretation.

## Building on another agent's work

**Verify first, then link only accepted hashes.** When a later action depends on records from another signer, a harness, a merchant or an archive, call `recall` with the `verification` parameter and the trust policy the situation needs. Only hashes in `accepted_record_hashes` go into your `informed_by`. `{ status: "verifier_unavailable" }` is not acceptance.

When work moves between agents ([D142](../../DECISIONS.md#d142-orchestration-topology-baton-pass-and-join-records-as-attest-conventions) holds the content shapes and role terms):

- **Sign the baton at handoff**, from the sender's key, with the continuation packet's hash. The receiver's first signed act names the baton record in `informed_by`.
- **A join's `informed_by` lists exactly the accepted hashes.** Rejected results are routing facts in content, never influence claims.

## Diagnostics

- **Repairing from a diagnostic record.** Start from the diagnostic or outcome record, not a broad session dump: `recall` with `shape: "walk"`, `direction: "backward"`, `start: <its hash>` and a bounded `depth`. Its failed cases are the repair target; the traced ancestor is the behavior being corrected. Cite only the hashes that informed the fix.
- **A past record contradicts what you are about to claim.** Revise it, with the past hash in `informed_by`. Don't silently override.
- **Recall returned 25 records.** Find the one to three that changed your next action and declare only those. `informed_by` is only useful if it is precise.

Read before you write, and write what the next read will need.

## Quick decision tree

About to take an action? Ask:

1. Will a later session, or another agent, want to find this with full context?
   → Attest. Annotate it if it will matter later.
2. Did anything in my past directly shape this action?
   → Set `informed_by` precisely, not exhaustively.
3. Does this contradict a past claim of mine?
   → Revise (`ref.kind: "revises"`). Don't silently override.
4. Is this trivial, mechanical or read-only?
   → Skip signing.
5. Am I about to make an external claim (a commit, PR or briefing) that depends on prior signed context?
   → Recall first, cite the record hashes, and state your confidence in prose.
