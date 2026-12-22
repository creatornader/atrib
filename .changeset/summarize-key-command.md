---
'@atrib/summarize': minor
---

New setting `ATRIB_SUMMARIZE_API_KEY_COMMAND`: a shell command that prints the LLM API key, so the key can stay in a keychain or password manager instead of a file or the host config. It is used after `ATRIB_SUMMARIZE_API_KEY` and before the provider env vars and cache files. If the command fails or prints nothing, the tool returns a warning and does not fall back.

A key from any source that holds spaces, line breaks or non-ASCII characters is now refused with a warning.
