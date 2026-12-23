---
'@atrib/agent': patch
---

The agent looked for the merchant's attribution token only in a result's `_meta`. When it arrived only in the HTTP response headers (`tracestate` or `X-atrib-Chain`), the agent signed a second `transaction` for a payment the merchant had already recorded, and did not chain to the merchant's record ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). It now reads the headers too, and matches both names in any letter case.
