# atribd

Local daemon for atrib. Serves the two-verb cognitive surface plus the
legacy alias tools from one stateless-native process over Streamable HTTP
or stdio.

Per the attest/recall rename
([D164](../../DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)),
atribd mounts three primitives in process: the `attest` write home
(`@atrib/attest`), the `recall` read home (`@atrib/recall`), and
`@atrib/summarize`. Together they serve the seventeen-tool union: the
fifteen legacy tool names plus `attest` plus `recall`. A record signed
through the daemon is byte-identical to one signed through the standalone
per-primitive binary: same handler code paths, same `_local.producer`
sidecar labels, same `resolveChainRoot` chain selection. The daemon is the
recommended local topology; the standalone binaries keep shipping and keep
working.

## Install

Published as `@atrib/daemon`; the daemon and its binary are named `atribd`:

```sh
npm install -g @atrib/daemon
atribd --help
```

Or run without installing:

```sh
npx --package @atrib/daemon atribd --help
```

From the workspace (development):

```sh
pnpm --filter @atrib/daemon... build
node services/atribd/dist/index.js --help
```

## Quick start

One daemon per profile ([D120](../../DECISIONS.md#d120-local-substrate-coordinator-keeps-startup-spawn-sidecars-wrapper-owned) partition axis). Start the HTTP daemon:

```sh
atribd --transport streamable-http --port 8796 --json
```

Point an MCP client at `http://127.0.0.1:8796/mcp`. Startup-spawn harnesses
that can only spawn stdio children use the proxy shim:

```sh
atribd --transport stdio-http-proxy --endpoint http://127.0.0.1:8796/mcp
```

A client can spawn the proxy before the daemon is up, for example at login
before launchd starts it. A busy login can also keep the daemon from answering
for minutes: on one Mac, three daemons that start in under a second on a quiet
machine took 90 to 110 seconds after a reboot. The proxy therefore answers the
client's `initialize` itself and keeps retrying the endpoint with capped
backoff (250ms doubling to 2s).

Meanwhile `tools/list` is answered from the daemon's last tool list. The proxy
keeps it after each connection in
`~/.atrib/state/atribd-proxy/tools-<endpoint hash>.json`: the daemon's tool
definitions as `tools/list` returned them, the endpoint, and the time the
file was last written, and nothing from tool calls. An unchanged list is
rewritten at most once a day, so that time can be up to a day older than the
last connection. A list for another endpoint, one older than 30 days, one
dated more than a day ahead of the clock, or one a client would reject is
ignored. A client's own request timeout is usually shorter than a busy login,
so a client that lists tools at start no longer fails on it.

A cached list can come from an older daemon version and name a tool the
current daemon no longer has, or miss a new one. When the daemon's list turns
out different, the proxy sends `notifications/tools/list_changed`. A client on
the legacy protocol gets it on stdio. A modern-era client hears it only
through a `subscriptions/listen` stream, and otherwise refreshes when the
list's `ttlMs` of 0 runs out, if it honors `ttlMs`. The first time the proxy
answers from the cache it logs a line to stderr naming the file and its age.
If a stale list causes trouble, delete the file or set
`ATRIBD_PROXY_TOOLS_CACHE=off`.

With no cached list yet, `tools/list` waits for the connection, and a client's
own startup timeout can still be shorter than the budget. `tools/call` waits
for the connection instead of failing, and a call the client cancels while it
waits is dropped rather than sent later. A request held this way gets a
JSON-RPC error after 50 seconds while the proxy keeps retrying, so a later
request can still succeed. That is a little shorter than a client's usual
60-second request timeout, so the client reports the proxy's error rather
than its own.

Only connection-level failures are retried: a refused, reset, or failed fetch,
or an attempt that got no answer. An HTTP error or a protocol mismatch fails at
once. Progress goes to stderr. Each attempt is bounded, so a daemon that
accepts a connection and never answers cannot hold the proxy: one attempt gets
at most 30 seconds, and at least 5 seconds even near the end of the budget.
When the budget runs out, held requests get a JSON-RPC error and the proxy
exits non-zero with the last connect error. If the client closes stdin or the
proxy gets SIGTERM while retrying, it stops and exits 0.

Because the proxy answers `initialize` and, with a cache, `tools/list` itself,
a client sees the server as running even when no daemon is installed or
launchd never starts it. The first sign is a tool call that fails after 50
seconds, and the proxy exiting once the budget is spent.

Set the budget with `--connect-retry-ms <ms>` or `ATRIBD_CONNECT_RETRY_MS`.
The default is 300000 (5 minutes). `0` restores the old fail-fast behavior.
`ATRIBD_PROXY_TOOLS_CACHE` names another cache file by absolute path, or
`off` to keep none. A relative path is ignored with a warning and the default
file is used. A cache file that cannot be written is logged to stderr, since
the next busy login then fails as it did before the cache existed.
`ATRIBD_PROXY_UPSTREAM_WAIT_MS` sets how long a held request waits (default
50000).

Direct stdio (no shared daemon) also works:

```sh
atribd
```

Health lives at `<endpoint>/health` and carries the [D127](../../DECISIONS.md#d127-primitive-runtime-health-gates-recall-contract-freshness)-[D130](../../DECISIONS.md#d130-primitive-runtime-health-uses-non-mutating-behavioral-probes) gates: recall
contract freshness, per-package tool-surface contracts, non-mutating
behavioral probes (write primitives stay skipped), plus request counters.
There is no `sessions` block; the daemon has no sessions. The
`report.compatibility` block separately counts modern and legacy requests,
labels the declared protocol and client when known, and reports whether the
legacy adapter has seen a regression after modern traffic.

The behavioral probes run after the daemon starts serving, not before, so a
slow probe never holds back tool calls. A probe call that takes over 5
seconds fails its probe but is left to finish, and the next run waits for it,
until 2 minutes after the call was sent, rather than queueing a second heavy
call behind it. During a busy login a recall call has needed over a minute,
and with real calls arriving at the same time a cold recall index is more
likely to take over 5 seconds. Until the first run finishes, each read probe reports `pending` and
`/health` answers `starting` with HTTP 503, as it did while the probes ran
before the backend was ready; a gate that already fails still reports
`degraded`. A run with a failed probe on a mounted primitive runs again after
15 seconds, doubling to at most 5 minutes, until the probes pass, so a failure
from a slow boot clears on its own instead of lasting until a restart. The
daemon logs `behavioral_probes_failed` or `behavioral_probes_passed` when the
outcome changes. `report.behavioral_probe_runs` gives the completed runs,
whether one is running, when the last one finished, and when the next one is
due. The updater waits for a due or running rerun before it judges the probes.
The in-process stdio runtime serves no health and runs no probes.

Compatibility observations persist by profile under
`~/.atrib/state/atribd-mcp-compat-<profile>.json`. The file contains bounded
counts, labels, and timestamps. It never contains request bodies, arguments,
context IDs, network addresses, or user-agent strings. Set
`ATRIBD_MCP_COMPAT_STATE_FILE` to choose another local path. Set it to an empty
string to disable persistence. `ATRIBD_MCP_EXPECT_MODERN=1` makes the updater
reject legacy traffic observed after modern traffic. The same regression emits
the structured `mcp_legacy_after_modern` error event and degrades the health
response. Only a regression in the last 24 hours (`report.compatibility.regression.active`)
degrades health or fails the updater and the monitor. The lifetime counters and
removal readiness keep every observation, so one stray probe no longer degrades
a profile until its state file is deleted. `/mcp/ready` answers whether the
daemon serves; a regression does not change it. Check one or more profiles
without restarting them:

```sh
pnpm monitor:mcp-compatibility -- \
  --endpoint http://127.0.0.1:8792/mcp/health \
  --endpoint http://127.0.0.1:8795/mcp/health \
  --endpoint http://127.0.0.1:8796/mcp/health
```

The command exits nonzero for a regression, an unavailable endpoint, or an
invalid health response. The default removal gate requires 30 days with no
legacy request followed by an explicit deprecation announcement.
`ATRIBD_MCP_LEGACY_ZERO_WINDOW_MS` changes that local evidence window; it does
not remove the announcement requirement.

### Scheduled monitoring

`scripts/monitor-atribd-mcp.mjs` runs both checks for a set of profiles and
keeps its own state (`~/.atrib/state/atribd-mcp-monitor.json`). It is meant
for a scheduler such as a 5-minute launchd job:

```sh
node scripts/monitor-atribd-mcp.mjs \
  --endpoint http://127.0.0.1:8795/mcp/ready \
  --notify-to @atrib
```

It calls the notifier (default `~/.claude/scripts/moshi-notify.mjs`) with
source `atribd-monitor` when an alert opens or recovers. An availability alert
opens after two failed cycles in a row.

With `--notify-to`, it also keeps one agent-facing alert per check. Each open,
recovery and reminder is a second notifier call with a stable key
(`atribd-mcp:compatibility`, `atribd-mcp:availability`), the selector,
`--no-push` and `--rousr-strict`, so the phone gets one push per transition.
While an alert stays open, the agents are reminded once a day
(`--reminder-hours`). If an agent notice fails, for example because the
notifier predates these flags, the monitor saves `agent_pending` and retries
it on the next cycle without another push. A notifier failure never stops the
cycle from saving its state.

## Stateless transport

Every HTTP request is self-describing and any request can land on any
instance:

- No `initialize` handshake is required. A legacy `initialize` POST gets a
  valid response with no session id issued; a legacy `Mcp-Session-Id` header
  is ignored, never a 404.
- `Mcp-Method` / `Mcp-Name` routing headers (SEP-2243) are validated against
  the body when present; a mismatch is HTTP 400 with nothing routed.
- Inbound context carriers travel in per-request `_meta` (SEP-414) and
  resolve through the spec [§1.5.4](../../atrib-spec.md#154-mcp-transport-params_meta) ladder with the [§1.5.3](../../atrib-spec.md#153-http-fallback-x-atrib-chain) `X-Atrib-Chain`
  fallback.
- `tools/list` responses carry `ttlMs` and `cacheScope` (SEP-2549) so clients
  can cache the tool catalogue. The default `ttlMs` is 5 minutes during the
  alias window (operator-tunable via `--tools-list-ttl-ms` /
  `ATRIBD_TOOLS_LIST_TTL_MS`).

The transport binding sits behind `src/transport-adapter.ts`. HTTP requests
for the 2026-07-28 protocol use the stable v2 MCP TypeScript SDK and its
native per-request handler. The endpoint also routes 2025-era HTTP traffic
to the existing v1 stateless adapter, which keeps deployed clients on their
JSON response behavior during the compatibility window. Direct stdio and the
stdio-to-HTTP proxy use the v2 era negotiator. Both accept 2025-era clients
and clients pinned to 2026-07-28.

## Context identity on HTTP

Write primitives require an explicit context per request:

1. An explicit `context_id` tool argument wins. A malformed one is passed
   through for the primitive's schema to refuse, never replaced.
2. When the argument is absent, the daemon resolves the inbound `_meta`
   carriers with both
   [§1.5.4](../../atrib-spec.md#154-mcp-transport-params_meta) ladders. The
   `dev.atrib/attribution` block's `context_id`, then a valid W3C
   `traceparent` trace-id, injects `context_id`. The propagation token (the
   extension block's `token`, then `_meta.atrib`, the `atrib=` tracestate
   entry, then `X-Atrib-Chain`) seeds `chain_root` on `emit` and `attest`,
   the write tools that accept it, unless the call already passes its own
   `chain_root`.
3. Otherwise the write returns a typed tool error:
   `atrib: context_id required on stateless transport`.

Read primitives that support unscoped queries proceed per their own scope
rules. A single-tenant daemon can opt back into ambient env and profile-file
discovery ([D078](../../DECISIONS.md#d078-mcp-servers-honor-atrib_context_id-env-as-context_id-default)/[D083](../../DECISIONS.md#d083-harness-session-id-discovery-extends-d078-for-cognitive-primitive-mcp-servers)) with `--ambient-context` or `ATRIBD_AMBIENT_CONTEXT=1`;
it is off by default. The stdio surfaces keep the ambient ladder unchanged.
The stdio-to-HTTP proxy resolves only the environment rungs of that ladder in
its own child process: `ATRIB_CONTEXT_ID`, then the registered harness session
variables (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`). On a write call whose
arguments omit `context_id` and that carries no `_meta` carrier, the proxy
forwards that value as an explicit `context_id`, so a strict daemon accepts the
write under the calling session without `--ambient-context`. A present but
invalid `context_id`, any `_meta` context carrier (`dev.atrib/attribution`,
`atrib`, `traceparent`, `tracestate` or `X-Atrib-Chain`, valid or not), or no
session variable passes through unchanged and the daemon decides. That includes
an ordinary OpenTelemetry `tracestate` with no `atrib=` entry and no
`traceparent`, so such a write reaches a strict daemon without context and is
refused.

The proxy never reads the active-session files. The parent-process file and the
profile file each name whichever session wrote them last, and a harness that
runs several sessions under one parent process shares both, so forwarding them
would sign one session's write under another's context. Two limits follow from
using the environment:

- The proxy forwards only what the harness exports to its MCP children. Claude
  Code sets `CLAUDE_CODE_SESSION_ID` there. Codex starts one child per thread
  but does not set `CODEX_THREAD_ID` in it, and Claude Desktop chat sets no
  session variable, so writes from those still need an explicit `context_id`.
- The variable is fixed when the child starts. If the harness keeps the child
  across a session change, such as clearing the conversation, the proxy keeps
  forwarding the earlier session until the child restarts. Processes the
  session spawns inherit the variable, so a subagent writes under its parent's
  context unless it is given its own, as in the
  [D115](../../DECISIONS.md#d115-agent-to-subagent-handoff-uses-a-three-signal-producer-bundle)
  bundle.

## Write serialization

The daemon serializes calls to any write-union tool name (`attest`, `emit`,
`atrib-annotate`, `atrib-revise`) per resolved `context_id`: read-tail,
sign, append runs one writer at a time per context, so concurrent writes
routed through one daemon, regardless of which tool name the caller used,
yield a linear chain. Writers that append to the mirror corpus without
routing through the daemon sit outside this boundary and can still fork a
chain; the `spec/conformance/atribd/cases/concurrent-writer-serialization/`
family pins both sides of that line.

## Duplicate-safe writes

A write caller can set
`params._meta["dev.atrib/idempotencyKey"]` to a stable 16 to 128 character
visible-ASCII key. atribd binds the key to the request's context, tool, and
complete arguments. The first call reserves the binding before dispatch and
stores the complete result before returning it. A retry with the same binding
returns that result without signing again. The same key with changed arguments
fails before dispatch.

The default store is
`~/.atrib/state/atribd-idempotency-<profile>.json`. It hashes caller keys and
keeps completed results for seven days. `ATRIBD_IDEMPOTENCY_STATE_FILE`
selects another path or disables persistence when set to an empty string.
Unresolved pending entries never expire automatically. After a crash, such a
key returns an indeterminate-outcome error until the operator reconciles it.
Stop the daemon for that profile, establish whether the write landed, then run
one of:

```bash
atribd reconcile-idempotency --key <key> --not-dispatched   # the retry runs the write
atribd reconcile-idempotency --key <key> --result result.json # the retry replays this result
```

Only a pending entry can be reconciled, and only a pending entry can be
completed, so a late or repeated completion never replaces a stored result.

Caller-facing timeouts do not release the per-context write lock. The lock
stays held until the underlying primitive settles. If the late call succeeds,
atribd stores its result before the next write in that context begins.

## Request security and cancellation

HTTP authorization belongs to each request, not to the connection. Embedders
can pass `bearerAuth` to `bindAtribdHttpHost()`. atribd then runs the MCP SDK's
token verifier on every POST before dispatch. The verifier owns token validity,
expiry, required scopes, and revocation checks.

The optional `rateLimit` hook also runs per POST. It receives the method, tool,
protocol era, action class, and verified principal fields. It does not receive
the bearer token. Neither a reused socket nor
`io.modelcontextprotocol/clientInfo` grants authority.

Cancellation follows the request signal supplied by the MCP SDK. Reads pass
that signal to the mounted primitive, so a disconnected or timed-out request
can stop its work. Writes use a stricter rule once dispatch starts. The caller
gets a cancellation or timeout error, but the write keeps settling under its
per-context lock. A late success completes the idempotency entry. Health
diagnostics report cancellation and timeout counts separately, including
settlements that arrive after either event.

atribd does not use MCP `requestState`. A future multi-round tool must verify
and integrity-protect that caller-carried value before it can affect
authorization or routing. See
[D186](../../DECISIONS.md#d186-stateless-mcp-security-and-cancellation-are-request-scoped).

## Process replacement

HTTP clients do not repair or recreate a session after atribd restarts. They
retry reads as new requests. A write retry uses the same action-bound
idempotency key and complete arguments. Completed writes replay their original
result. A pending entry stays indeterminate instead of dispatching a second
write.

The daemon test suite hard-kills a real atribd process on a fixed endpoint,
starts a fresh process, and proves discovery, reads, negotiated receipts, and
completed-write replay. The retry produces one mirror record. The same suite
exercises 32 contexts concurrently, queues competing writes within one context,
and proves another context can progress while that queue is busy. A failure
matrix stops and kills the daemon with discovery, tool listing, reads, and a
negotiated-receipt write pending at the client. Every request recovers by
retrying its complete request. The write uses the same idempotency key and
produces one mirror record.

The same real-process suite pins broad local-host budgets that catch request
path regressions without treating CI jitter as product latency: first
`server/discover` under 2 seconds; p95 cached `tools/list` and compatibility
routing under 500 milliseconds; p95 reads under 1.5 seconds; and p95 signed
writes with receipt generation under 2 seconds. These budgets cover daemon
work after startup and exclude public-log delivery, which runs through the
degradation queue.

`tools/list` remains `cacheScope: "private"`. During the alias window its
default `ttlMs` is five minutes and operators can lower it. A client may use a
cached catalogue until that advertised TTL expires, then must refresh before it
assumes a removed or renamed tool still exists.

## Degradation

The [§5.8](../../atrib-spec.md#58-degradation-contract) contract is absolute. Log submission, mirror writes, and health
probing fail silently with `atrib:`-prefixed logging and never block a
primary tool call. With the log endpoint unreachable, a write still returns
a signed `record_hash` and the record lands in the local mirror. Probe and
call timeouts degrade the health report; they never kill the process. The
daemon binds `127.0.0.1` by default and is never a public service; the key
and mirror stay on the host.

## Migration from @atrib/primitives-runtime

- **LaunchAgents.** Migrate through the [D128](../../DECISIONS.md#d128-host-owned-primitive-runtime-updates-are-build-restart-direct-probe) updater:
  `node scripts/update-primitives-runtime.mjs --runtime atribd`. It discovers
  `com.nader.atribd.*` LaunchAgents running this package's `dist/index.js`,
  builds the dependency closure, restarts, probes health and the direct MCP
  surface, and gates on the daemon health shape. All operator profiles now
  run `@atrib/daemon`; the topology gate validates the daemon shape.
- **Deprecated session flags.** `--session-idle-ms` and
  `ATRIB_PRIMITIVES_SESSION_IDLE_MS` are accepted and ignored with a
  one-line stderr notice, never a fatal error. The stateless daemon has no
  sessions to expire.
- **Environment.** `ATRIBD_*` variables take precedence; the legacy
  `ATRIB_PRIMITIVES_HTTP_HOST` / `_PORT` / `_PATH` / `_TOOL_TIMEOUT_MS`
  values are honored so existing LaunchAgent plists migrate without config
  churn. `ATRIB_REQUIRE_EXPLICIT_CONTEXT_ID` is redundant on HTTP (explicit
  is the default) and keeps its meaning on stdio.
- **Old MCP clients.** Session-era clients work through the v1 compatibility
  adapter on HTTP, or through the stdio shim indefinitely. Modern HTTP
  clients negotiate `server/discover` without `initialize` or
  `Mcp-Session-Id`. Remove the HTTP adapter only after every expected-modern
  profile reports zero regressions, the sustained-zero window completes, and
  the removal has been announced.
- **Rollback.** Re-point the harness MCP config at the per-primitive
  binaries or at `atrib-primitives`. Rollback is a config change, not a data
  migration; no signed byte differs between the topologies.

## Request diagnosis

Diagnose one bounded request, not a connection:

1. Record the profile, endpoint, timestamp, MCP method, and tool name.
2. Check `Mcp-Protocol-Version`, `Mcp-Method`, and `Mcp-Name` against the JSON
   body. For modern traffic the protocol version is `2026-07-28`.
3. Inspect request `_meta` for protocol version, client info, capabilities,
   explicit atrib context, trace context, and the write idempotency key. Redact
   bearer tokens and private tool arguments.
4. Inspect the response status, JSON-RPC error or result, attribution receipt,
   and health counters. A receipt proves a signed commitment, not the truth of
   the underlying claim.
5. Retry reads as fresh requests. Retry writes only with the same idempotency
   key and byte-equivalent action. A changed action must use a new key.
6. After process replacement, probe `server/discover`, `tools/list`, and one
   non-mutating read. Do not attempt session repair.

The outer atrib server can be modern while a configured wrapper still talks to
an older upstream MCP server. Diagnose the outer and upstream legs separately.
The outer receipt proves what the atrib layer signed. It does not upgrade the
upstream server's transport or make an upstream claim true.

## Verify locally

```sh
pnpm --filter @atrib/daemon... build
pnpm --filter @atrib/daemon test
```

The test suite includes the reference tests for
[`spec/conformance/atribd/`](../../spec/conformance/atribd/), which pin the
stateless transport contract, routing-header rejection, the context ladder,
record byte parity across surfaces, health gates, degradation posture, and
write serialization. It also pins a real stable-v2-client negotiation and
`tools/list` call against the daemon.
