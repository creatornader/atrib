# UCP checkout reference

One checkout through the Universal Commerce Protocol, signed end to end. A
local business shaped after the [UCP v2026-08-25](https://github.com/Universal-Commerce-Protocol/ucp/releases/tag/v2026-08-25)
REST checkout binding answers over real HTTP. An agent drives the checkout with
`@atrib/agent`. The business checks the agent's transaction record against its
own order, then counter-signs it, so a verifier counts two trusted signers.

| Step | Request                                  | Checkout status                    | atrib                         |
| ---- | ---------------------------------------- | ---------------------------------- | ----------------------------- |
| 1    | `GET /.well-known/ucp`                   | none (profile)                     | `X-atrib-Context` sent        |
| 2    | `POST /checkout-sessions`                | `incomplete`                       | no record                     |
| 3    | `PUT /checkout-sessions/{id}`, full body | `ready_for_complete`               | no record                     |
| 4    | `POST /checkout-sessions/{id}/complete`  | `complete_in_progress`, no `order` | no record                     |
| 5    | `GET /checkout-sessions/{id}`            | `completed` with `order`           | one Path 2 transaction record |

What it shows:

- **Context on every request.** Each UCP request carries `X-atrib-Context`
  with the session's `context_id` ([spec §1.5.3.1](../../../../atrib-spec.md#1531-context-id-header-x-atrib-context);
  [payments profile §2.2](../../../../docs/payments-profile.md#22-ucp-universal-commerce-protocol)),
  along with `traceparent` and `baggage`, and the business records what it
  received.
- **UCP request rules.** Update Checkout sends the whole resource, because UCP
  treats it as a full replacement. Create, Update and Complete each carry an
  `Idempotency-Key`, which the business replays for a duplicate and refuses
  with 409 when reused with a different body. Checkout calls go to the
  endpoint the profile names.
- **Only a completed checkout is a transaction.** UCP's asynchronous
  `complete_in_progress` carries no order, so the agent signs nothing until Get
  Checkout returns `completed`. Following UCP's accepted-completion rules, the
  agent observes with Get Checkout and never calls Complete twice.
- **UCP, not ACP.** The completed body is detected as UCP by its `ucp.version`
  envelope. The same body without the envelope is detected as ACP.
- **The record commits to the order.** `content_id` is derived from the
  order's `permalink_url` with tool name `checkout` ([payments profile §3](../../../../docs/payments-profile.md#3-sdk-transaction-detection), Path 2).
  Amounts, items and buyer details stay outside the signed record.
- **Two signers over the same bytes.** Before signing, the business checks
  that the record's `content_id` names its own order permalink and that its
  `context_id` matches the `X-atrib-Context` it saw. It then signs the agent's
  transaction bytes with `signTransactionAttestation`. `verifyRecord` with
  both keys in `trustedCreatorKeys` reports two valid, trusted signers and no
  Sybil signal. Two negative controls check the other side: with the business
  key left out of the trust set the verifier flags a Sybil suspect, and with
  the agent signature alone it reports the counterparty missing ([§1.7.6](../../../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records),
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
After an intended change, regenerate that file from the repository root
once the first command has built the packages. The pnpm script also prints
build logs, so run tsx directly:

```bash
cd packages/integration
pnpm exec tsx examples/ucp-checkout-reference/ucp-checkout-reference.ts \
  > ../../proof-packets/ucp-checkout-reference/verifier-output.json
```

- **Keyed commitments.** Checkout ids, the order, the buyer, the instrument
  and each response body leave the packet only as HMAC-SHA256 commitments
  ([spec §8.3](../../../../atrib-spec.md#83-salted-commitment-posture)). A
  plain hash of an email can be reversed by guessing; a keyed one cannot
  without the key.

## Limits

- The business is a local reference, not a UCP conformance test. It runs over
  plain HTTP on 127.0.0.1, where the binding requires HTTPS with TLS 1.3, it
  does not sign messages, and no payment handler runs. The handler key is a
  placeholder in the business's own namespace.
- The agent signs a transaction for every completed checkout it reads, so a
  platform that reads a completed checkout twice signs two records for one
  order. This run reads it once. A platform should stop reading once it has
  the order, until the agent deduplicates by order.
- The HMAC key is fixed in the source so the packet is reproducible. That
  means the commitments hide nothing from someone holding the source, which is
  acceptable only for placeholder data. A real integration keeps the key
  private.
- The business counter-signs in process. UCP defines no channel for returning
  an atrib attestation, so a real integration chooses its own.
- MCP-transport UCP, where `context_id` travels in `params._meta.atrib`, is not
  covered here.
