---
'@atrib/mcp': minor
'@atrib/recall': patch
'@atrib/summarize': patch
'@atrib/daemon': patch
---

Walks, traces and summaries no longer reread and rehash the whole local mirror on every call. `@atrib/mcp` adds `loadMirrorRowIndex` and `clearMirrorRowIndex`, an in-memory index of each mirror row's hash, context_id, timestamp, `informed_by` and byte position that scans only appended bytes and reads full rows on demand. `@atrib/recall`'s walk tools and `@atrib/summarize` use it, so one process indexes the mirror once. On a 372 MB mirror this takes atribd's startup probes from four full loads (about 12 s with the daemon blocked) to one, and later walks and summaries from about 3 s to milliseconds (tens of milliseconds right after a new record), for about 90 MB of heap. A row that cannot be parsed is still skipped on its own.
