---
'@atrib/daemon': patch
---

The stdio proxy waits up to 5 minutes for the daemon (was 30 seconds) and answers `tools/list` from the daemon's last tool list while it waits, so a client started during a busy login no longer fails. It sends `notifications/tools/list_changed` when the daemon's list differs. `ATRIBD_PROXY_TOOLS_CACHE` sets the cache file, or `off`.
