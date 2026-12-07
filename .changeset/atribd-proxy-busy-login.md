---
'@atrib/daemon': patch
---

The stdio proxy waits up to 5 minutes for the daemon (was 30 seconds) and answers `tools/list` from the daemon's last tool list while it waits, so a client started during a busy login no longer fails. It sends `notifications/tools/list_changed` when the daemon's list differs. One connect attempt now gets at most 30 seconds, and an attempt that times out is retried like a refused one. A request held for the daemon gets an error after 50 seconds while retrying goes on; `ATRIBD_PROXY_UPSTREAM_WAIT_MS` sets another wait. A cached list is ignored when it is for another endpoint, older than 30 days, or dated more than a day ahead of the clock, and the proxy logs to stderr the first time it answers from the cache.

Library callers of `startAtribdHttpProxyRuntime` and `createAtribdHttpProxyRuntime` now write the tool-list cache under `~/.atrib/state/atribd-proxy/` unless they pass `toolsCacheFile: false`. New options `toolsCacheFile` and `upstreamWaitMs`; new exports `defaultToolsCacheFile` and `DEFAULT_UPSTREAM_WAIT_MS`. The environment variable `ATRIBD_PROXY_TOOLS_CACHE` sets the cache file by absolute path, or `off` (any case); a relative path is ignored with a warning. A cache that cannot be written is logged to stderr.
