---
name: verify
description: Check a change to signing, chaining, the log-node or the atribd daemon end to end, against a throwaway log and daemon. Use after changing packages/ or services/ code on that path, before saying the change works or marking its pull request ready.
---

# Verify a protocol change

Tests check the parts. This runs the built daemon and a local log, signs records
through one into the other, and verifies the result from the log's own proofs.

Never check a change against the public log or a daemon that is already running.
Records on the public log are permanent, and several tools here default to it,
`services/log-node/scripts/verify-loop.mjs` included. The script below passes on
none of your environment, so your keys and mirrors stay out of it.

## 1. Run the tests for what changed

```bash
pnpm install --frozen-lockfile
pnpm exec turbo build typecheck test --filter=@atrib/mcp    # the packages you changed
pnpm lint && pnpm doc-sync
```

Add `...` before a package's name (`--filter=...@atrib/mcp`) to include what
depends on it. A change to a normative MUST needs its own test, and a change to a
format needs its corpus in `spec/conformance/`.

## 2. Try the change

```bash
pnpm exec turbo build --filter=@atrib/daemon... --filter=@atrib/log-node...
node .claude/skills/verify/scratch.mjs up            # prints the folder; use it as DIR below
node .claude/skills/verify/scratch.mjs call DIR attest '{"content":{"what":"first","why_noted":"check"},"context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs call DIR attest '{"content":{"what":"second","why_noted":"check"},"context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs call DIR recall '{"shape":"history","context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs check DIR     # wait a second first: submission is queued
node .claude/skills/verify/scratch.mjs down DIR      # always, also after a failure
```

- `check` should end with no `FAIL`, and `chain.integrity` should count one
  genesis and one chained record. The two `signer` gates are skipped, because no
  expected keys are given.
- Those calls only show that nothing basic broke. Do the exact thing the change
  is about, and the case that used to fail.
- `call` takes any of the daemon's tools. The records are in
  `DIR/home/.atrib/records/scratch.jsonl`, and both programs' output is in
  `DIR/log.log` and `DIR/daemon.log`. They stay after `down`, in the system's temp folder.
- The script runs what is in `dist/`. After changing code, build, then `down` and
  `up` again.

## 3. Say what you saw

Give the command, what it printed, and what you couldn't check.

This doesn't cover the framework adapters (use their examples in
`packages/integration/examples/`), the payment paths (`pnpm --filter
@atrib/integration demo`), the graph, directory, archive and witness nodes, the
Go log in `services/log`, the Python SDK, or anything deployed.
