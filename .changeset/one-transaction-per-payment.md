---
'@atrib/agent': patch
---

The agent signed a new `transaction` each time a completed payment was reported, so polling a finished task or receiving an order webhook after the completion response repeated the record ([D201](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d201-each-completed-payment-is-one-transaction-read-from-a-named-place)). An `atrib()` interceptor now signs one transaction per payment, known by its AP2 issuer and payment id, its ACP or UCP merchant and checkout id, its x402 network and transaction, or its MPP method and reference with the challenge and running totals. An order id links a report without that id to one that has it, and never makes two different payments one. A payment with no usable id is never treated as a repeat. A response that reports several new payments, such as an a2a-x402 receipt history, now signs one transaction for each.
