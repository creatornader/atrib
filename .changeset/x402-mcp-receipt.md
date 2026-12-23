---
'@atrib/agent': patch
---

`detectTransaction()` read x402 settlements only from HTTP headers. It now also detects a successful settlement at `result._meta["x402/payment-response"]`, where x402 v2 puts it on an MCP result ([D201](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d201-each-completed-payment-is-one-transaction-read-from-a-named-place)).
