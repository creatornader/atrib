# Orchestration cost policy

Binding for any agent working in this repo. [`CLAUDE.md`](../CLAUDE.md#orchestration-cost-policy-binding-for-any-agent-working-in-this-repo)
carries the five rules in short form; this file keeps the full text. Edit both
together.

Multi-agent orchestration (workflows, subagent fleets) must compose with model
routing; "token cost is not a constraint" directives change scope, never tier
policy. Rules, learned from the 2026-07-06 redesign session (a multi-million-token
single-day subagent spend on the top tier; see [D165](../DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting), promoted from P051):

1. **Tier by task class, not by inheritance.** Mechanical agents (corpus
   generation/regeneration, linkification, doc placement, test refactors,
   catalog sweeps, format migrations) run the cheapest capable tier at low
   effort — set `model`/`effort` explicitly on every spawn; never let them
   inherit a premium session model. Prefer the pinned agent types in `.claude/agents/` (`mechanical-builder`: sonnet/low; `mechanical-sweeper`: haiku/low) via `agentType`/`subagent_type` — they enforce the tier by definition, independent of the orchestrator remembering per-spawn overrides. Judgment agents (adversarial judges,
   design drafters, cross-consistency reviewers) may inherit or upshift, and
   are the ONLY agents that may. Floor: edits under ~20 lines
   with obvious verification are exempt from all delegation ceremony —
   do them in the warm context; packaging overhead exceeds the work.
2. **Cross-harness offload is a first-class routing tier, above subagents.**
   Subagent fleets cannot cross the harness boundary, so offload to the
   operator's designated external harness (a separate budget pool) happens
   at task-decomposition level via the baton
   pattern: a self-contained charter committed in-repo (executable acceptance
   gates: corpora, tests, doc-sync), a dedicated branch, and review-on-push
   by a Claude session — the [D142](../DECISIONS.md#d142-orchestration-topology-baton-pass-and-join-records-as-attest-conventions)/[P036](../DECISIONS.md#p036-cross-harness-continuation-packet-for-supportrca-investigations)
   relay. Before spawning ANY fleet for mechanical, self-contained work,
   first ask whether it should be an executor work-package instead; when the
   acceptance gates are executable, prefer the offload. Executor boundary:
   executor legs never receive MCP tool access, credentials/secrets, or
   GitHub mutation rights — those stay with the orchestrating session, which
   also reviews every diff (gates catch what they encode; intent review is
   never delegated). Dispatch ergonomics: right-size ceremony to package
   size — committed charter files for multi-file packages, a single-shot
   self-contained prompt with a written output artifact and a resume path
   for small ones.
3. **Every fleet gets a budget.** Workflows guard loops and fan-outs on the
   harness budget mechanism when one is provided; when none is provided and
   the fleet would plausibly exceed ~500k tokens, state the estimate to the
   operator in the launch message.
4. **Prefer the relay to the fan-out when a warm context exists.** A single
   session that already holds the corpus is cheaper than N cold agents each
   re-reading it; fan out only for genuinely parallel, verification-heavy, or
   scale-bound work. Batch shared context into the prompt rather than having
   each agent rediscover it.
5. **Account for spend.** Report per-fleet token totals and tier choices in
   the integration summary so the operator never needs transcript archaeology
   to answer "where did the budget go." ([D165](../DECISIONS.md#d165-orchestration-wiring-with-routing-and-cost-accounting) wires this
   as signed baton/join routing facts, including harness identity for
   cross-harness legs.)

Files in this repo describe orchestration infrastructure in role terms
(orchestrator, relay, executor harness, loop layer) rather than naming local
tools, spend figures, or plan details. `pnpm doc-sync` enforces the
vocabulary through an optional wordlist check whose pattern file lives
outside the repo; CI skips it silently when no wordlist is present.
