# UCP checkout reference

One checkout through the Universal Commerce Protocol, signed end to end. A
local business speaks the [UCP v2026-08-25](https://github.com/Universal-Commerce-Protocol/ucp/releases/tag/v2026-08-25)
REST checkout binding over real HTTP. An agent drives the checkout with
`@atrib/agent`, and the business counter-signs the agent's transaction record
so a verifier counts two trusted signers.

| Step | Request                                  | Checkout status                    | atrib                         |
| ---- | ---------------------------------------- | ---------------------------------- | ----------------------------- |
| 1    | `GET /.well-known/ucp`                   | none (profile)                     | `X-atrib-Context` sent        |
| 2    | `POST /checkout-sessions`                | `incomplete`                       | no record                     |
| 3    | `PUT /checkout-sessions/{id}` with buyer | `ready_for_complete`               | no record                     |
| 4    | `POST /checkout-sessions/{id}/complete`  | `complete_in_progress`, no `order` | no record                     |
| 5    | `GET /checkout-sessions/{id}`            | `completed` with `order`           | one Path 2 transaction record |

What it shows:

- **Context on every request.** Each UCP request carries `X-atrib-Context`
  with the session's `context_id` ([spec §1.5.3.1](../../../../atrib-spec.md#1531-context-id-header-x-atrib-context);
  [payments profile §2.2](../../../../docs/payments-profile.md#22-ucp-universal-commerce-protocol)),
  and the business records what it received.
- **Only a completed checkout is a transaction.** UCP's asynchronous
  `complete_in_progress` carries no order, so the agent signs nothing until Get
  Checkout returns `completed`. Following UCP's accepted-completion rules, the
  agent observes with Get Checkout and never calls Complete twice.
- **UCP, not ACP.** The completed body is detected as UCP by its `ucp.version`
  envelope. The same body without the envelope is detected as ACP.
- **The record commits to the order.** `content_id` is derived from the
  order's `permalink_url` with tool name `checkout` ([payments profile §3](../../../../docs/payments-profile.md#3-sdk-transaction-detection), Path 2).
  Amounts, items and buyer details stay outside the signed record.
- **Two signers over the same bytes.** The business signs the agent's
  transaction bytes with `signTransactionAttestation`. `verifyRecord` with
  both keys in `trustedCreatorKeys` reports two valid, trusted signers and no
  Sybil signal ([§1.7.6](../../../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records),
  [D052](../../../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records),
  [D107](../../../../DECISIONS.md#d107-ap2-counterparty-attestation-signs-atrib-transaction-bytes),
  [D149](../../../../DECISIONS.md#d149-cross-attestation-composes-with-a-trust-set-for-sybil-resistance)).
- **The agent looks for the business's atrib policy.** It requests
  `/.well-known/atrib-policy.json`. This business publishes none, and the agent
  proceeds without one.

## Run

```bash
pnpm --filter @atrib/integration ucp-checkout-reference
pnpm --filter @atrib/integration test -- ucp-checkout-reference
```

The output is deterministic, and the test checks it byte for byte against
[`proof-packets/ucp-checkout-reference/verifier-output.json`](../../../../proof-packets/ucp-checkout-reference/).
After an intended change, regenerate that file from the first command.

## Limits

- The business is a local reference that follows the UCP REST examples. It is
  not a UCP conformance test, and no payment handler runs.
- The business counter-signs in process. UCP defines no channel for returning
  an atrib attestation, so a real integration chooses its own.
- MCP-transport UCP, where `context_id` travels in `params._meta.atrib`, is not
  covered here.
