# Payments profile detection conformance corpus

Per-rail positive and negative transaction detection vectors for the
[atrib Payments Profile](../../../../docs/payments-profile.md)
([§2](../../../../docs/payments-profile.md#2-transaction-detection-hooks)
detection hooks and
[§3](../../../../docs/payments-profile.md#3-sdk-transaction-detection)
SDK detection contract), landed with the
[D147](../../../../DECISIONS.md#d147-payments-profile-spin-out-from-protocol-core)
spin-out. Rail detection is SDK behavior, not an evidence-envelope
profile; this directory does not claim envelope registration. The
envelope-level payments families live in
[`spec/conformance/evidence-envelope/`](../../evidence-envelope/).

The vectors are hand-pinned from the profile
[§2](../../../../docs/payments-profile.md#2-transaction-detection-hooks)
examples and the published rail specs; there is no generator. Each case is a plain
`detectTransaction(tool_name, response, headers)` input with the
expected detection outcome. Two implementations given the same case
MUST produce the same `detected` and `protocol` result.

## What the cases pin

| Rail          | Cases pin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acp--*`      | Completion with an embedded order, completion without an order (negative), non-terminal webhook lifecycle events (negative), and a terminal webhook with a stable Order id, which ACP sends once everything is delivered.                                                                                                                                                                                                                                                                                       |
| `ucp--*`      | The `ucp.version` envelope discrimination: the same completion body detects as UCP with the envelope and as ACP without it.                                                                                                                                                                                                                                                                                                                                                                                     |
| `x402--*`     | The v2 `PAYMENT-RESPONSE` header, the legacy v1 `X-PAYMENT-RESPONSE` name, RFC 7230 case-insensitivity, a no-header negative, failed settlements (`success: false`) under both names as negatives, the MCP `x402/payment-response` result metadata path with its failed negative, and x402 precedence when both x402 and MPP headers appear.                                                                                                                                                                    |
| `mpp--*`      | The `Payment-Receipt` header, case-insensitivity, x402 precedence, and the MCP `org.paymentauth/receipt` result metadata path.                                                                                                                                                                                                                                                                                                                                                                                  |
| `ap2--*`      | The v0.2 decoded PaymentReceipt hook, the receipt-JWT result envelope, a receipt in `structuredContent`, a receipt after a long task history, a CheckoutReceipt alone, a successful payment after a failed attempt, a failed PaymentReceipt beside a successful CheckoutReceipt as a negative (decoded and as JWTs), negatives for a receipt quoted in a refund (under its own field or a named one) or an order history, failed-receipt negatives, and mandate-only negatives including v0.1 `PaymentMandate`. |
| `a2a-x402--*` | The dual condition: `payment-completed` status AND at least one `success: true` receipt; only-failed-receipts is a negative. Emitted as protocol `a2a-x402`.                                                                                                                                                                                                                                                                                                                                                    |
| `none`        | Tool names and ordinary responses without published completion evidence remain negative cases.                                                                                                                                                                                                                                                                                                                                                                                                                  |

## Sequences

`sequences/` pins the one-transaction-per-payment rule of profile
[§3](../../../../docs/payments-profile.md#3-sdk-transaction-detection)
([D203](../../../../DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)).
Each file gives the responses of one agent session, in order, as
`input.steps`. A step's optional `server_url` is the URL of the MCP server that
answered. No step carries an attribution token, so every payment is on
Path 2. `expected.transactions` is the number of `transaction` records the
agent signs. The manifest lists them under `sequences`, apart from `cases`,
so a detector that keeps no session can skip them.

| Rail          | Sequences pin                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `acp--*`      | A completion followed by its order webhooks is one payment; one order id at two merchants is two, also when their order pages share a host.               |
| `ucp--*`      | A checkout read twice is one payment; one order id at two merchants behind one gateway is two.                                                            |
| `x402--*`     | One transaction id is one payment; empty transaction ids never collapse.                                                                                  |
| `mpp--*`      | One reference is one payment; session receipts that share a reference are not, unless the challenge and both running totals match.                        |
| `ap2--*`      | A checkout receipt and the payment receipt that joins it are one payment; a new payment receipt in the same task, or for the same order, is a second one. |
| `a2a-x402--*` | A polled task is one payment; a settlement added to its receipt history is a second one.                                                                  |

## Reference consumer

`packages/agent/test/conformance-payments-profile-detection.test.ts`
loads each committed case through `manifest.json` and drives the real
`detectTransaction()` from `@atrib/agent`. It feeds each sequence to one
`atrib()` interceptor and counts the signed transactions. Conforming
third-party detectors SHOULD load the same fixtures and assert the same
outcomes.

## Regenerating

Do not regenerate mechanically. A vector changes only when a rail
changes its published wire shape; that change lands as a payments
profile version bump ([§1](../../../../docs/payments-profile.md#1-scope-and-position-in-the-protocol)
versioning rules) with the corpus edit in the same commit.
