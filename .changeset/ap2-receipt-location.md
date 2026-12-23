---
'@atrib/agent': patch
---

`detectTransaction()` accepted an AP2 receipt under any key at any depth, so a refund or an order history that quoted an old receipt was detected as a new payment ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). A receipt now counts only at these places: the `ap2.PaymentReceipt` and `ap2.CheckoutReceipt` data parts of A2A artifacts, and `payment_receipt` and `checkout_receipt` at the root of a tool result or of its `structuredContent`. A receipt beside a `status` other than `success`, such as `refunded`, does not count. The lookup no longer stops after 80 values, so a receipt after a long task history is found.
