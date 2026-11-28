# UCP checkout reference proof

This packet shows one UCP v2026-08-25 checkout producing one signed,
counter-signed atrib transaction record. A local business serves the UCP REST
checkout binding. An agent creates, updates and completes a checkout with
`@atrib/agent`, sending `X-atrib-Context` on every request. When Get Checkout
returns `completed`, the agent signs a Path 2 transaction record, and the
business signs the same bytes.

The packet separates three layers:

- **UCP surface:** profile discovery at `/.well-known/ucp`, the `UCP-Agent` header, and the
  checkout status run `incomplete`, `ready_for_complete`,
  `complete_in_progress`, `completed`.
- **atrib surface:** context propagation, completion detection by the `ucp.version`
  envelope, the transaction record, counterparty attestation and
  `verifyRecord` with a trust set.
- **Checkout facts:** checkout, order, permalink, buyer and payment instrument, as
  hashes only.

The source example is
[`packages/integration/examples/ucp-checkout-reference/`](../../packages/integration/examples/ucp-checkout-reference/).
No funds move and no payment handler runs.

## Files

- `verifier-output.json`: output of
  `pnpm --filter @atrib/integration ucp-checkout-reference`. It is
  deterministic, and the test compares it byte for byte.
- `redaction-manifest.json`: checkout data kept out of the public artifact.

## Verify

```bash
pnpm --filter @atrib/integration ucp-checkout-reference
pnpm --filter @atrib/integration test -- ucp-checkout-reference
```
