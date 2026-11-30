# ACP checkout reference

One checkout through the Agentic Commerce Protocol, signed end to end. A
local merchant shaped after the [ACP 2026-04-17](https://github.com/agentic-commerce-protocol/agentic-commerce-protocol/tree/main/spec/2026-04-17)
checkout API answers over real HTTP. An agent drives the checkout session with
`@atrib/agent`. The merchant checks the agent's transaction record against its
own order and its signature, then counter-signs it once, so a verifier counts
two trusted signers.

| Step | Request                                      | Session status           | atrib                         |
| ---- | -------------------------------------------- | ------------------------ | ----------------------------- |
| 1    | `GET /.well-known/acp.json`                  | none                     | no record                     |
| 2    | `POST {api}/checkout_sessions`               | `not_ready_for_payment`  | no record                     |
| 3    | `POST {api}/checkout_sessions/{id}`          | `ready_for_payment`      | no record                     |
| 4    | `GET {api}/checkout_sessions/{id}`           | `ready_for_payment`      | no record                     |
| 5    | `POST {api}/checkout_sessions/{id}/complete` | `completed` with `order` | one Path 2 transaction record |

`{api}` is the `api_base_url` the merchant's discovery document names.

What it shows:

- **Context on every request.** Each ACP request carries `X-atrib-Context`
  with the session's `context_id` ([spec §1.5.3.1](../../../../atrib-spec.md#1531-context-id-header-x-atrib-context);
  [payments profile §2.1](../../../../docs/payments-profile.md#21-acp-agentic-commerce-protocol)),
  along with `traceparent` and `baggage`, and the merchant records what it
  received. Create accepts a free-form `metadata` object, but update and
  complete do not, so the header is the channel that reaches every request.
- **ACP request rules.** Discovery is public. Every API request carries
  `Authorization`, `API-Version` and `Request-Id`, and every POST an
  `Idempotency-Key`, which the merchant echoes, and a JSON `Content-Type`.
  Create carries the required `line_items`, `currency` and `capabilities`.
  Updates are partial: fields the agent leaves out stay as they are, and an
  explicit `null` clears one. After the agent's run, probes on a second
  session show the merchant:
  - replaying a duplicate request with `Idempotent-Replayed: true` (a body
    with its keys in another order counts as the same request)
  - refusing a reused key with a different body (422 `idempotency_conflict`)
  - storing a 400 against its key like a success: the corrected body under
    the same key gets 422, and the bad body replays the stored 400
  - refusing a POST with no key (400 `idempotency_key_required`) or a key
    over 255 characters
  - refusing a request with no `API-Version` (400 with `supported_versions`),
    one with no bearer token (401), a body sent as `text/plain`, and a create
    without `capabilities`
  - clearing the selected fulfillment option on an explicit `null`
  - refusing to cancel the session once it is completed (405 `invalid_state`),
    while an open session cancels. An update or complete on a closed session
    gets 400 `invalid_state`, since ACP defines 405 only for Cancel.
- **The completion response is the transaction.** ACP completes
  synchronously, so the agent signs nothing on create, update or retrieve and
  one record when Complete returns `completed` with an `order`.
- **ACP, not UCP.** The completion body is detected as ACP because it has no
  `ucp.version` envelope; the same body with one is detected as UCP. An
  `order_create` webhook counts only once its order is `completed`: the same
  webhook with the order `created` is not a transaction.
- **The record commits to the order.** `content_id` is derived from the
  order's `permalink_url` with tool name `checkout` ([payments profile §3](../../../../docs/payments-profile.md#3-sdk-transaction-detection), Path 2).
  Amounts, items and buyer details stay outside the signed record. The
  `content_id` is a plain hash, so anyone who can guess the permalink can
  confirm it; it binds the order, it does not hide it.
- **Two signers over the same bytes.** Before signing, the merchant checks
  that the record's `content_id` names its own order permalink and that its
  `context_id` matches the `X-atrib-Context` it saw, that the agent's
  signature verifies, and that it has not attested this order before. Probes
  offer it altered copies of the agent's record and a second, validly signed
  record for the same order, and check that each is refused for its specific
  reason. It then signs the agent's
  transaction bytes with `signTransactionAttestation`. `verifyRecord` with
  both keys in `trustedCreatorKeys` reports two valid, trusted signers and no
  Sybil signal. Two negative controls check the other side: with the merchant
  key left out of the trust set the verifier flags a Sybil suspect, and with
  the agent signature alone it reports the counterparty missing ([§1.7.6](../../../../atrib-spec.md#176-cross-attestation-requirement-for-transaction-records),
  [D052](../../../../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records),
  [D107](../../../../DECISIONS.md#d107-ap2-counterparty-attestation-signs-atrib-transaction-bytes),
  [D149](../../../../DECISIONS.md#d149-cross-attestation-composes-with-a-trust-set-for-sybil-resistance)).
- **The agent looks for the merchant's atrib policy.** It requests
  `/.well-known/atrib-policy.json`. This merchant publishes none, and the
  agent proceeds without one.
- **Keyed commitments.** The session and order ids, the buyer, the address,
  the payment credential and each response body leave the packet only as
  HMAC-SHA256 commitments over JCS bytes ([spec §8.3](../../../../atrib-spec.md#83-salted-commitment-posture)).

## Run

```bash
pnpm --filter @atrib/integration acp-checkout-reference
pnpm --filter @atrib/integration test -- acp-checkout-reference
```

The output is deterministic, and the test checks it byte for byte against
[`proof-packets/acp-checkout-reference/verifier-output.json`](../../../../proof-packets/acp-checkout-reference/).
After an intended change, regenerate that file from the repository root
once the first command has built the packages. The pnpm script also prints
build logs, so run tsx directly:

```bash
cd packages/integration
pnpm exec tsx examples/acp-checkout-reference/acp-checkout-reference.ts \
  > ../../proof-packets/acp-checkout-reference/verifier-output.json
```

## Limits

- The merchant is a local reference, not an ACP conformance test. It runs
  over plain HTTP on 127.0.0.1, where ACP requires TLS 1.3, it neither signs
  nor verifies request signatures, and no payment handler or PSP runs. The
  handler is a placeholder in the merchant's own namespace.
- Discovery is in the 2026-04-17 release, though its RFC is still marked as
  a proposal. The agent is given the merchant's origin and reads the API base
  URL from discovery.
- The agent signs a transaction for every completed checkout it reads. A
  retried Complete with the same `Idempotency-Key` replays the stored
  completion, and Retrieve returns the completed session, so a platform that
  hands either response to the agent signs a second record for one order.
  This run does neither. A platform should pass only the first completion
  response, until the agent deduplicates by order.
- The merchant cannot tell which key belongs to the platform's agent, so
  anyone who saw the `X-atrib-Context` header and can guess the permalink
  could get the first record for an order counter-signed. A real merchant
  would learn the agent's key out of band, for example from a directory.
- The log holds the agent-signed record. Adding the merchant signer changes
  the record hash, so the counter-signed record, whose hash the packet prints
  separately, would be its own submission. This example does not submit it.
- `Idempotency-Key` and `Request-Id` values are derived from labels so the
  packet is reproducible. A real platform draws them at random.
- The HMAC key is fixed in the source so the packet is reproducible. That
  means the commitments hide nothing from someone holding the source, which is
  acceptable only for placeholder data. A real integration keeps the key
  private.
- MCP-transport ACP, where `context_id` travels in `params._meta.atrib`, is
  not covered here.
