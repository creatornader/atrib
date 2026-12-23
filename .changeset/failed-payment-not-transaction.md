---
'@atrib/mcp': patch
'@atrib/agent': patch
---

Only a completed payment is emitted as a `transaction` ([D200](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d200-only-a-completed-payment-is-emitted-as-a-transaction)).

- `@atrib/mcp`: a tool in `transactionTools` could emit a `transaction` for a payment that failed (in `verifiable-action` mode with receipt injection) or had not finished (an `input_required` or task result, in any mode). Those outcomes now sign `tool_call`, or nothing where a failed call already emitted nothing. `@atrib/mcp-wrap` gets the fix through this dependency.
- `@atrib/agent`: `detectTransaction()` treated any x402 settlement header as a completed payment. A header that decodes to `success: false` is now ignored.
