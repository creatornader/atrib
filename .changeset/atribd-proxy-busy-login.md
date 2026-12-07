---
'@atrib/daemon': patch
---

The stdio proxy waits up to 5 minutes for the daemon (was 30 seconds) and answers `tools/list` from the daemon's last tool list while it waits, so a client started during a busy login no longer fails. It sends `notifications/tools/list_changed` when the daemon's list differs. One connect attempt now gets at most 30 seconds, and a request held for the daemon gets an error after 60 seconds while retrying goes on.

Library callers of `startAtribdHttpProxyRuntime` and `createAtribdHttpProxyRuntime` now write the tool-list cache under `~/.atrib/state/atribd-proxy/` unless they pass `toolsCacheFile: false`. New options `toolsCacheFile` and `upstreamWaitMs`; new exports `defaultToolsCacheFile` and `DEFAULT_UPSTREAM_WAIT_MS`. On the command line, `ATRIBD_PROXY_TOOLS_CACHE` sets the cache file, or `off`.
