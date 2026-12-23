---
'@atrib/agent': patch
---

`detectTransaction()` ignored a failed AP2 payment receipt, so a declined payment was detected as completed when a successful checkout receipt, or a `status: "success"` envelope, came with it ([D201](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d201-each-completed-payment-is-one-transaction-read-from-a-named-place)). A payment receipt with `status: "Error"`, decoded or in the receipt JWT's payload, now overrides a success for the same payment and any checkout receipt in the same response. A successful payment receipt for another payment still counts, and so does a checkout receipt on its own.
