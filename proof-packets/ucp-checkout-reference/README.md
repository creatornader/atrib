# UCP checkout reference proof

This packet shows one UCP v2026-08-25 checkout producing one signed,
counter-signed atrib transaction record. A local business shaped after the
UCP REST checkout binding answers over HTTP. An agent creates, updates and
completes a checkout with `@atrib/agent`, sending `X-atrib-Context` on every
request with a `Request-Id`, and an `Idempotency-Key` on each state change, as
UCP requires. When Get Checkout
returns `completed`, the agent signs a Path 2 transaction record. The business
checks that the record names its own order and the context it saw, then signs
the same bytes. Probes then show the business enforcing UCP's header,
idempotency and update rules, mostly on a second checkout. Further probes
offer the business altered copies of the agent's record against the main
checkout (another order, another context, a broken signature) and a second,
validly signed record for the same order, and it refuses each.

The packet separates three layers:

- **UCP surface:** profile discovery at `/.well-known/ucp`, the `UCP-Agent`,
  `Request-Id` and `Idempotency-Key` headers, and the
  checkout status run `incomplete`, `ready_for_complete`,
  `complete_in_progress`, `completed`.
- **atrib surface:** context propagation, completion detection by the `ucp.version`
  envelope, the transaction record, counterparty attestation and
  `verifyRecord` with a trust set, plus two negative controls: an untrusted
  business key is flagged as a Sybil suspect, and the agent signature alone
  is reported as missing its counterparty.
- **Checkout facts:** checkout, order, permalink, buyer and payment instrument, as
  HMAC-SHA256 commitments only ([spec §8.3](../../atrib-spec.md#83-salted-commitment-posture)). The key is fixed in the example
  source so the packet is reproducible, which is acceptable only because the
  data are placeholders.

The source example is
[`packages/integration/examples/ucp-checkout-reference/`](../../packages/integration/examples/ucp-checkout-reference/).
No funds move and no payment handler runs.

## Files

- `verifier-output.json`: the example's standard output. It is
  deterministic, and the test compares the example's output with it byte for
  byte. Prettier skips it so the bytes stay as printed.
- `redaction-manifest.json`: checkout data kept out of the public artifact.

## Verify

```bash
pnpm --filter @atrib/integration ucp-checkout-reference
pnpm --filter @atrib/integration test -- ucp-checkout-reference
```

After an intended change, build the packages with the first command, then
regenerate the file from the repository root:

```bash
cd packages/integration
pnpm exec tsx examples/ucp-checkout-reference/ucp-checkout-reference.ts \
  > ../../proof-packets/ucp-checkout-reference/verifier-output.json
```
