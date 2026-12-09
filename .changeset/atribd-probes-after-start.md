---
'@atrib/daemon': patch
---

The daemon serves tool calls before its behavioral health probes finish, and a probe run that fails runs again with backoff (15 seconds doubling to 5 minutes) until it passes. A slow boot no longer delays the first tool call by the probes' run time, and no longer leaves `/health` degraded until a restart. While the first run is pending, read probes report `pending` and `/health` answers `starting` (503) unless another gate already reports `degraded`. Probe calls past their 5 second cap are now cancelled. The report adds `behavioral_probe_runs`, and the daemon logs when the probe outcome changes.

`AtribdBehavioralProbeDiagnostic.status` gains the value `'pending'`; code that switches over every status needs a case for it. New backend options `probeRetryMs` and `behavioralProbes` (the in-process stdio runtime turns probes off); new exports `runtimeContractsPending`, `DEFAULT_PROBE_RETRY_MS` and the `AtribdBehavioralProbeRuns` type.
