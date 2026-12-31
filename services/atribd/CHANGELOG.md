# @atrib/daemon

## 0.5.12

### Patch Changes

- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3
  - @atrib/verify@0.20.1
  - @atrib/attest@0.8.5
  - @atrib/recall@6.1.6
  - @atrib/summarize@0.7.2

## 0.5.11

### Patch Changes

- Updated dependencies [07ef734]
- Updated dependencies [3b4f04d]
  - @atrib/verify@0.20.0
  - @atrib/mcp@0.30.2
  - @atrib/recall@6.1.5
  - @atrib/attest@0.8.4
  - @atrib/summarize@0.7.1

## 0.5.10

### Patch Changes

- Updated dependencies [c50cc20]
- Updated dependencies [2ee694b]
- Updated dependencies [de060f4]
  - @atrib/verify@0.19.0
  - @atrib/summarize@0.7.0
  - @atrib/mcp@0.30.1
  - @atrib/recall@6.1.4
  - @atrib/attest@0.8.3

## 0.5.9

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/verify@0.18.0
  - @atrib/mcp@0.30.0
  - @atrib/recall@6.1.3
  - @atrib/attest@0.8.2
  - @atrib/summarize@0.6.5

## 0.5.8

### Patch Changes

- c111db7: Walks, traces and summaries no longer reread and rehash the whole local mirror on every call. `@atrib/mcp` adds `loadMirrorRowIndex` and `clearMirrorRowIndex`, an in-memory index of each mirror row's hash, context_id, timestamp, `informed_by` and byte position that scans only appended bytes and reads full rows on demand. `@atrib/recall`'s walk tools and `@atrib/summarize` use it, so one process indexes the mirror once. On a 372 MB mirror this takes atribd's startup probes from four full loads (about 12 s with the daemon blocked) to one, and later walks and summaries from about 3 s to milliseconds (tens of milliseconds right after a new record), for about 90 MB of heap. A row that cannot be parsed is still skipped on its own.
- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0
  - @atrib/recall@6.1.2
  - @atrib/summarize@0.6.4
  - @atrib/verify@0.17.1
  - @atrib/attest@0.8.1

## 0.5.7

### Patch Changes

- 8241d76: The daemon serves tool calls before its behavioral health probes finish, and a probe run that fails runs again with backoff (15 seconds doubling to 5 minutes) until it passes. A slow boot no longer delays the first tool call by the probes' run time, and no longer leaves `/health` degraded until a restart. While the first run is pending, read probes report `pending` and `/health` answers `starting` (503) unless another gate already reports `degraded`. A probe call past its 5 second cap fails the probe but is left to finish, and the next run waits for it (until 2 minutes after the call was sent) rather than queueing a second call behind it. The report adds `behavioral_probe_runs`, and the daemon logs when the probe outcome changes.

  `AtribdBehavioralProbeDiagnostic.status` gains the value `'pending'`; code that switches over every status needs a case for it. New backend options `probeRetryMs` and `behavioralProbes` (the in-process stdio runtime turns probes off); new exports `runtimeContractsPending`, `DEFAULT_PROBE_RETRY_MS` and the `AtribdBehavioralProbeRuns` type.

## 0.5.6

### Patch Changes

- d34c59e: The stdio proxy waits up to 5 minutes for the daemon (was 30 seconds) and answers `tools/list` from the daemon's last tool list while it waits, so a client started during a busy login no longer fails. It sends `notifications/tools/list_changed` when the daemon's list differs. One connect attempt now gets at most 30 seconds, and an attempt that times out is retried like a refused one. A request held for the daemon gets an error after 50 seconds while retrying goes on; `ATRIBD_PROXY_UPSTREAM_WAIT_MS` sets another wait. A cached list is ignored when it is for another endpoint, older than 30 days, or dated more than a day ahead of the clock, and the proxy logs to stderr the first time it answers from the cache.

  Library callers of `startAtribdHttpProxyRuntime` and `createAtribdHttpProxyRuntime` now write the tool-list cache under `~/.atrib/state/atribd-proxy/` unless they pass `toolsCacheFile: false`. New options `toolsCacheFile` and `upstreamWaitMs`; new exports `defaultToolsCacheFile` and `DEFAULT_UPSTREAM_WAIT_MS`. The environment variable `ATRIBD_PROXY_TOOLS_CACHE` sets the cache file by absolute path, or `off` (any case); a relative path is ignored with a warning. A cache that cannot be written is logged to stderr.

## 0.5.5

### Patch Changes

- Updated dependencies [f5b3d98]
- Updated dependencies [142343d]
- Updated dependencies [74f2528]
- Updated dependencies [f7bc42c]
  - @atrib/attest@0.8.0
  - @atrib/verify@0.17.0
  - @atrib/recall@6.1.1

## 0.5.4

### Patch Changes

- 9649fb5: Let the stdio proxy start before its daemon. `--transport stdio-http-proxy` used to exit on its first failed connection, so a client that spawned it at login, a few seconds before launchd started atribd, reported the server as failed until restarted. The proxy now answers `initialize` at once and retries connection-level failures (refused, reset, `fetch failed`) with capped backoff for up to 30 seconds. `tools/list` and `tools/call` wait for the connection, and get a JSON-RPC error if it never comes. A call the client cancels while it waits is dropped, and cancellation now reaches the daemon for forwarded calls too. HTTP errors and protocol mismatches still fail immediately. Each attempt is bounded, so an endpoint that accepts and never answers no longer hangs the proxy. Closing stdin or sending SIGTERM during the retry stops it. Set the budget with `--connect-retry-ms` or `ATRIBD_CONNECT_RETRY_MS`; `0` keeps the old fail-fast behavior. `createAtribdHttpProxyRuntime` now retries with the same 30 second default. The library gains `startAtribdHttpProxyRuntime`, `isUpstreamConnectionError`, `DEFAULT_CONNECT_RETRY_MS`, and the `AtribdHttpProxyOptions` and `AtribdHttpProxyStart` types.
- Updated dependencies [f30631d]
- Updated dependencies [38a9435]
- Updated dependencies [f30631d]
- Updated dependencies [2509ffc]
  - @atrib/recall@6.1.0
  - @atrib/verify@0.16.0
  - @atrib/mcp@0.28.0
  - @atrib/attest@0.7.0
  - @atrib/summarize@0.6.3

## 0.5.3

### Patch Changes

- 9baa102: Give an indeterminate keyed write a way out. `atribd reconcile-idempotency --key <key>` releases the key (`--not-dispatched`) or stores the result the write produced (`--result <file>`), and the store gains `reconcile()`. A completion now applies only to a pending entry, so a late or repeated completion cannot replace a stored result.

  Closing the HTTP host is now terminal: health and readiness report `closed` with a 503, a second close shares the first, and a backend that finishes mounting after close no longer reports ready.

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1
  - @atrib/verify@0.15.2
  - @atrib/attest@0.6.1
  - @atrib/recall@6.0.2
  - @atrib/summarize@0.6.2

## 0.5.2

### Patch Changes

- 76a793f: Count a legacy-after-modern MCP request as an active regression for 24 hours instead of forever. The report gains `compatibility.regression` (`active`, `window_ms`, `last_legacy_after_modern_at`); health degrades only while it is active, and `/mcp/ready` reports whether the daemon serves. Lifetime counters and removal readiness are unchanged.

## 0.5.1

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0
  - @atrib/attest@0.6.0
  - @atrib/verify@0.15.1
  - @atrib/recall@6.0.1
  - @atrib/summarize@0.6.1

## 0.5.0

### Minor Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.

### Patch Changes

- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
- Updated dependencies [ca2debb]
  - @atrib/attest@0.5.0
  - @atrib/mcp@0.26.0
  - @atrib/recall@6.0.0
  - @atrib/summarize@0.6.0
  - @atrib/verify@0.15.0

## 0.4.5

### Patch Changes

- 27f9b95: The HTTP context policy now injects the inbound token's chain root for the `attest` verb as well as `emit`.
- 27f9b95: The HTTP context policy no longer replaces a present but malformed `context_id` argument with a carrier context; the primitive's schema refuses it. A valid bare `traceparent` now satisfies strict mode, so a client that attaches one gets its trace-id as the context instead of a refusal.
- 27f9b95: The HTTP context policy now resolves both context ladders of the MCP transport section: a write's `context_id` comes from the `dev.atrib/attribution` block, then the `traceparent` trace-id, and its `chain_root` from the extension token before the legacy carriers. A write whose only context is the extension block, or a bare `traceparent`, is no longer refused.
- 27f9b95: An idempotent write with a malformed `context_id` now reaches the primitive and gets its schema refusal, the same tool error a non-idempotent call gets, instead of a JSON-RPC invalid-params error.
- 62406b5: The stdio-to-HTTP proxy now forwards the session named in its own environment (`ATRIB_CONTEXT_ID`, `CLAUDE_CODE_SESSION_ID` or `CODEX_THREAD_ID`) as an explicit `context_id` on write calls that carry none, so a strict daemon accepts them without `--ambient-context`. It never reads the active-session files.
- Updated dependencies [27f9b95]
- Updated dependencies [ea023f3]
- Updated dependencies [5d51ea6]
- Updated dependencies [bd922cc]
  - @atrib/mcp@0.25.2
  - @atrib/verify@0.14.1
  - @atrib/recall@5.1.6
  - @atrib/attest@0.4.5
  - @atrib/summarize@0.5.5

## 0.4.4

### Patch Changes

- 8a616d9: Align MCP client/server 2.3.1, Node transport 2.1.1, legacy SDK 1.32.1 and Zod 4.6.6 dependencies. Declare Zod 4 explicitly for the wrapper so fresh consumers match workspace validation.
- Updated dependencies [8811d2c]
- Updated dependencies [8a616d9]
  - @atrib/verify@0.14.0
  - @atrib/attest@0.4.4
  - @atrib/mcp@0.25.1
  - @atrib/recall@5.1.5
  - @atrib/summarize@0.5.4

## 0.4.3

### Patch Changes

- b9daa8b: Add a lightweight readiness endpoint, recent tool-call latency diagnostics, and a stable durable recall-index path that replaces stale snapshots.
- Updated dependencies [e443d05]
- Updated dependencies [b9daa8b]
  - @atrib/recall@5.1.4

## 0.4.2

### Patch Changes

- f970204: Degrade health and emit a structured event when an expected-modern profile receives legacy traffic after its first modern request.

  Let content recall observe HTTP cancellation between synchronous corpus phases.

- Updated dependencies [f970204]
  - @atrib/recall@5.1.3

## 0.4.1

### Patch Changes

- Updated dependencies [c4b6d5a]
  - @atrib/attest@0.4.3
  - @atrib/summarize@0.5.3

## 0.4.0

### Minor Changes

- d5939c5: Add per-request bearer verification and rate limiting, abort read primitives on
  cancellation, and preserve late write settlement through idempotent replay.
- d735df2: Add action-bound idempotency keys for stateless daemon writes, durable result
  replay across restarts, indeterminate pending outcomes, and SDK fallback
  suppression after uncertain writes.

### Patch Changes

- a754f97: Report privacy-bounded modern and legacy MCP traffic by profile, persist the
  operational counters across restarts, and fail runtime updates when a
  modern-only profile falls back to legacy traffic.
- d5939c5: Carry modern request metadata into duplicate-write binding, and prove discovery,
  reads, receipts, and replay across hard process replacement.
- 52d53e6: Prevent valid operator contexts from colliding with the daemon's absent-context health probe.
- d5939c5: Add real-process in-flight kill coverage and enforce local request-path latency budgets.
- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0
  - @atrib/verify@0.13.2
  - @atrib/attest@0.4.2
  - @atrib/recall@5.1.2
  - @atrib/summarize@0.5.2

## 0.3.1

### Patch Changes

- Updated dependencies [33c9e34]
  - @atrib/attest@0.4.1
  - @atrib/recall@5.1.1
  - @atrib/summarize@0.5.1

## 0.3.0

### Minor Changes

- fc4f351: Migrate maintained MCP servers, clients, and the primitive runtime to the v2 SDK split. atribd now negotiates dev.atrib/attribution receipts on stateless v2 tool calls. The retired primitives HTTP entry point delegates to atribd's stateless host.

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0
  - @atrib/attest@0.4.0
  - @atrib/recall@5.1.0
  - @atrib/summarize@0.5.0
  - @atrib/verify@0.13.1

## 0.2.10

### Patch Changes

- Updated dependencies [22ec7eb]
  - @atrib/attest@0.3.1

## 0.2.9

### Patch Changes

- 7528afa: Serve MCP 2026-07-28 HTTP requests through the stable v2 SDK while retaining the v1 compatibility path for older clients. Have the consolidated SDK negotiate the modern protocol with atribd automatically.

## 0.2.8

### Patch Changes

- Updated dependencies [ffa7378]
  - @atrib/verify@0.13.0
  - @atrib/recall@5.0.0

## 0.2.7

### Patch Changes

- Updated dependencies [f98f932]
  - @atrib/verify@0.12.4
  - @atrib/recall@4.0.1

## 0.2.6

### Patch Changes

- Updated dependencies [f16d2dc]
- Updated dependencies [f16d2dc]
  - @atrib/attest@0.3.0
  - @atrib/mcp@0.23.0
  - @atrib/verify@0.12.3
  - @atrib/recall@4.0.1
  - @atrib/summarize@0.4.25

## 0.2.5

### Patch Changes

- Updated dependencies [71b756d]
  - @atrib/verify@0.12.2
  - @atrib/recall@4.0.0

## 0.2.4

### Patch Changes

- Updated dependencies [0678e07]
  - @atrib/verify@0.12.1
  - @atrib/recall@4.0.0

## 0.2.3

### Patch Changes

- Updated dependencies [d3dfaf7]
  - @atrib/verify@0.12.0
  - @atrib/recall@4.0.0

## 0.2.2

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/attest@0.2.0
  - @atrib/mcp@0.22.0
  - @atrib/recall@3.0.0
  - @atrib/verify@0.11.0
  - @atrib/summarize@0.4.24

## 0.2.1

### Patch Changes

- Updated dependencies [4c2510d]
  - @atrib/verify@0.10.0
  - @atrib/recall@2.0.0

## 0.2.0

### Minor Changes

- d75e3c8: First public release of atribd, the stateless-native local daemon for the
  seven cognitive primitives ([D148](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d148-atribd-is-the-public-stateless-native-local-daemon-for-the-primitive-runtime)): stateless Streamable HTTP with routing-
  header validation, direct stdio, and a stdio-to-HTTP proxy shim, with
  per-context write serialization and byte-identical signed records.

### Patch Changes

- ebff5ed: Export the `./package.json` subpath so registry consumers can resolve the
  manifest through the exports map, matching the fix CI caught for
  `@atrib/attest` (health contracts read dependency versions via
  `require.resolve('<pkg>/package.json')`).
- Updated dependencies [b40f207]
  - @atrib/attest@0.1.0
  - @atrib/recall@1.0.0
