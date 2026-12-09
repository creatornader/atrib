---
'@atrib/daemon': patch
---

The daemon serves tool calls before its behavioral health probes finish, and a probe run that fails runs again with backoff (15 seconds doubling to 5 minutes) until it passes. A slow boot no longer delays the first tool call by the probes' run time, and no longer leaves `/health` degraded until a restart. While the first run is pending, read probes report `pending` and `/health` answers `starting` (503). The report adds `behavioral_probe_runs`. New backend option `probeRetryMs`; new exports `runtimeContractsPending` and `DEFAULT_PROBE_RETRY_MS`.
