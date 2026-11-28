# ACP checkout reference proof

This packet shows one ACP 2026-04-17 checkout producing one signed,
counter-signed atrib transaction record. A local merchant shaped after the
ACP checkout API answers over HTTP. An agent reads the merchant's discovery
document, then creates, updates, retrieves and completes a checkout session
with `@atrib/agent`. It sends `X-atrib-Context` on every request, with
`Authorization`, `API-Version` and `Request-Id` on every API request and an
`Idempotency-Key` and JSON `Content-Type` on every POST, as ACP uses them.
When Complete returns `completed`, the
agent signs a Path 2 transaction record. The merchant checks that the record
names its own order and the context it saw, then signs the same bytes. Probes
then show the merchant enforcing ACP's idempotency, version, authorization,
content-type and required-field rules on a second session, clearing a field
on an explicit `null`, and refusing to cancel that session once it is
completed. Further probes offer the merchant altered copies of the agent's
record against the main session (another order, another context, a broken
signature) and a second, validly signed record for the same order, and it
refuses each.

The packet separates three layers:

- **ACP surface:** discovery, the four checkout operations, the request headers, and the
  session status run `not_ready_for_payment`, `ready_for_payment`,
  `completed`.
- **atrib surface:** context propagation, completion detection with no
  `ucp.version` envelope, the transaction record, counterparty attestation and
  `verifyRecord` with a trust set, plus two negative controls: an untrusted
  merchant key is flagged as a Sybil suspect, and the agent signature alone
  is reported as missing its counterparty.
- **Checkout facts:** session, order, permalink, buyer, address and payment
  credential, as HMAC-SHA256 commitments only ([spec §8.3](../../atrib-spec.md#83-salted-commitment-posture)).
  The key is fixed in the example source so the packet is reproducible, which
  is acceptable only because the data are placeholders.

The source example is
[`packages/integration/examples/acp-checkout-reference/`](../../packages/integration/examples/acp-checkout-reference/).
No funds move and no payment handler runs.

## Files

- `verifier-output.json`: the example's standard output. It is
  deterministic, and the test compares the example's output with it byte for
  byte. Prettier skips it so the bytes stay as printed.
- `redaction-manifest.json`: checkout data kept out of the public artifact.

## Verify

```bash
pnpm --filter @atrib/integration acp-checkout-reference
pnpm --filter @atrib/integration test -- acp-checkout-reference
```

After an intended change, build the packages with the first command, then
regenerate the file from the repository root:

```bash
cd packages/integration
pnpm exec tsx examples/acp-checkout-reference/acp-checkout-reference.ts \
  > ../../proof-packets/acp-checkout-reference/verifier-output.json
```
