---
name: verify
description: Check a change to signing, chaining, the log-node or the atribd daemon end to end, against a throwaway log and daemon. Use after changing packages/ or services/ code on that path, before saying the change works or marking its pull request ready.
---

# Verify a protocol change

Tests check the parts. This runs the built daemon and a local log, signs records
through one into the other, and recomputes the log's tree from what it serves.

Never check a change against the public log or a daemon that is already running.
Records on the public log are permanent, and several tools here default to it,
`services/log-node/scripts/verify-loop.mjs` included. The script below passes on
none of your environment, so your keys and mirrors stay out of it.

## 1. Run the tests for what changed

```bash
pnpm install --frozen-lockfile
pnpm exec turbo build --filter=@atrib/mcp...    # the packages you changed
pnpm --filter @atrib/mcp typecheck
pnpm --filter @atrib/mcp test
pnpm lint && pnpm doc-sync
```

Don't test through turbo: it can replay an old pass, because it doesn't see changes
in `spec/conformance/`. `--filter ...@atrib/mcp` also covers what depends on the
package. A change to a normative MUST needs its own test, and a change to a
format needs its corpus in `spec/conformance/`.

## 2. Try the change

```bash
pnpm exec turbo build --filter=@atrib/daemon... --filter=@atrib/log-node...
node .claude/skills/verify/scratch.mjs up            # prints the folder; use it as DIR below
node .claude/skills/verify/scratch.mjs call DIR attest '{"content":{"what":"first","why_noted":"check"},"context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs call DIR attest '{"content":{"what":"second","why_noted":"check"},"context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs call DIR recall '{"shape":"history","context_id":"0123456789abcdef0123456789abcdef"}'
node .claude/skills/verify/scratch.mjs check DIR
node .claude/skills/verify/scratch.mjs down DIR      # always, also after a failure
```

- `check` ends with `ok` and exit 0, or says what `FAILED`. It fails when a signed
  record never reached the log, or when a context isn't one unbroken line of records
  (so also after a call that passes its own `chain_root`). Skipped `signer` gates are normal: no expected keys are given.
- If the verifier says the tree is empty, the log accepted nothing. Read `daemon.log`
  and ignore its advice about restarting.
- The local log signs as `log.atrib.dev`. That is only its name; nothing goes there.
- `attest` needs a `context_id` here, 32 hex characters.
- Those calls only show that nothing basic broke. Do the exact thing the change
  is about, and the case that used to fail.
- `call` takes any of the daemon's tools. The records are in
  `DIR/home/.atrib/records/scratch.jsonl`, and both programs' output is in
  `DIR/log.log` and `DIR/daemon.log`. They stay after `down`, in the system's temp folder.
- The script runs what is in `dist/`. After changing code, build, then `down` and
  `up` again.

## 3. Say what you saw

Give the command, what it printed, and what you couldn't check.

This doesn't cover:

- **Served proofs and entry metadata.** `check` never asks the log for a proof, and
  doesn't compare an entry's time, context or event type with its record. Use
  log-node's tests.
- **Chaining in the wrapper.** The daemon chains from its local mirror. The `atrib()`
  middleware and `mcp-wrap` also chain in memory and from inbound tokens. Use
  `packages/mcp`'s tests.
- **Framework adapters.** Before running an example in
  `packages/integration/examples/`, find where it sends records: several use the
  public log unless `ATRIB_LOG_ENDPOINT` is set, and some name it in their own config.
- **Payments.** Use the tests of the package you changed.
- **The rest:** the graph, directory, archive and witness nodes, the Go log in
  `services/log`, the Python SDK, and anything deployed.
