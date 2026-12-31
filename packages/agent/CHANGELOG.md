# @atrib/agent

## 0.6.9

### Patch Changes

- Updated dependencies [3575c9a]
  - @atrib/mcp@0.30.3
  - @atrib/verify@0.20.1

## 0.6.8

### Patch Changes

- 3b4f04d: `detectTransaction()` ignored a failed AP2 payment receipt, so a declined payment was detected as completed when a successful checkout receipt, or a `status: "success"` envelope, came with it ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). A payment receipt with `status: "Error"`, decoded or in the receipt JWT's payload, now overrides a success for the same payment and any checkout receipt in the same response. A successful payment receipt for another payment still counts, and so does a checkout receipt on its own.
- 3b4f04d: `detectTransaction()` treated any string with two dots in an AP2 `payment_receipt` or `checkout_receipt` field as a receipt JWT, so a receipt URL, a file name or a version string next to `status: "success"` was detected as a completed AP2 payment. The field now counts only when it is a compact JWS: three non-empty base64url segments whose header is a JSON object with an `alg`. The signature is still not checked.
- 3b4f04d: `detectTransaction()` accepted an AP2 receipt under any key at any depth, so a refund or an order history that quoted an old receipt was detected as a new payment ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). A receipt now counts only at these places: the `ap2.PaymentReceipt` and `ap2.CheckoutReceipt` data parts of A2A artifacts, and `payment_receipt` and `checkout_receipt` at the root of a tool result or of its `structuredContent`. A receipt beside a `status` other than `success`, such as `refunded`, does not count. The lookup no longer stops after 80 values, so a receipt after a long task history is found.
- 3b4f04d: Only a completed payment is emitted as a `transaction` ([D200](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d200-only-a-completed-payment-is-emitted-as-a-transaction)).

  - `@atrib/mcp`: a tool in `transactionTools` could emit a `transaction` for a payment that failed (in `verifiable-action` mode with receipt injection) or had not finished (an `input_required` or task result, in any mode). Those outcomes now sign `tool_call`, or nothing where a failed call already emitted nothing. `@atrib/mcp-wrap` gets the fix through this dependency.
  - `@atrib/agent`: `detectTransaction()` treated any x402 settlement header as a completed payment. A header that decodes to `success: false` is now ignored.

- 3b4f04d: The agent looked for the merchant's attribution token only in a result's `_meta`. When it arrived only in the HTTP response headers (`tracestate` or `X-atrib-Chain`), the agent signed a second `transaction` for a payment the merchant had already recorded, and did not chain to the merchant's record ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). It now reads the headers too, and matches both names in any letter case.
- 3b4f04d: The agent signed a new `transaction` each time a completed payment was reported, so polling a finished task or receiving an order webhook after the completion response repeated the record ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)). An `atrib()` interceptor now signs one transaction per payment, known by its AP2 issuer and payment id, its ACP or UCP merchant and checkout id, its x402 network and transaction, or its MPP method and reference with the challenge and running totals. An order id links a report without that id to one that has it, and never makes two different payments one. A payment with no usable id is never treated as a repeat. A response that reports several new payments, such as an a2a-x402 receipt history, now signs one transaction for each.
- 3b4f04d: `detectTransaction()` read x402 settlements only from HTTP headers. It now also detects a successful settlement at `result._meta["x402/payment-response"]`, where x402 v2 puts it on an MCP result ([D203](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d203-each-completed-payment-is-one-transaction-read-from-a-named-place)).
- Updated dependencies [07ef734]
- Updated dependencies [3b4f04d]
  - @atrib/verify@0.20.0
  - @atrib/mcp@0.30.2

## 0.6.7

### Patch Changes

- Updated dependencies [c50cc20]
- Updated dependencies [de060f4]
  - @atrib/verify@0.19.0
  - @atrib/mcp@0.30.1

## 0.6.6

### Patch Changes

- Updated dependencies [f457994]
  - @atrib/verify@0.18.0
  - @atrib/mcp@0.30.0

## 0.6.5

### Patch Changes

- Updated dependencies [c111db7]
  - @atrib/mcp@0.29.0
  - @atrib/verify@0.17.1

## 0.6.4

### Patch Changes

- Updated dependencies [142343d]
- Updated dependencies [74f2528]
- Updated dependencies [f7bc42c]
  - @atrib/verify@0.17.0

## 0.6.3

### Patch Changes

- Updated dependencies [38a9435]
- Updated dependencies [f30631d]
- Updated dependencies [2509ffc]
  - @atrib/verify@0.16.0
  - @atrib/mcp@0.28.0

## 0.6.2

### Patch Changes

- Updated dependencies [a32451a]
- Updated dependencies [7045438]
  - @atrib/mcp@0.27.1
  - @atrib/verify@0.15.2

## 0.6.1

### Patch Changes

- Updated dependencies [5280751]
  - @atrib/mcp@0.27.0
  - @atrib/verify@0.15.1

## 0.6.0

### Minor Changes

- 1387ea3: Upgrade canonicalize to 5.1 and require Node.js 22 or newer. JSON values retain their canonical bytes, signatures, hashes, and tokens. JavaScript-only inputs change: function properties and toJSON() results of undefined are omitted from objects and become null in arrays; boxed primitives serialize as their values, and sparse array holes become null. Stored commitments over these JavaScript-only inputs can differ. Pass JSON data when committing tool arguments, results, or content.
- ca2debb: Add closed source-bound evidence body schemas, cryptographic nonces and body
  commitments. Export a receiver that checks exact requests, authenticated source
  artifacts, pinned authority snapshots, coverage and conflicts from supplied
  bytes and policy. Keep generic record validity separate from evidence reliance.

  Validate source and basis locator slots while preserving arbitrary JSON
  parameters and state. Reject recognized credentials in relative query and fragment hints.
  Distinguish absent publication proofs from present invalid proofs without
  aborting other evidence checks.

  Allow non-tool statements to omit content_id and transactions to use their
  creator's signers entry without a top-level signature. Align submission helper
  checks with the five-minute future-clock limit already enforced by core record
  verification. Let callers supply a fixed evaluation clock to that verifier.

  This changes TypeScript source compatibility. Callers must handle optional
  `content_id` on non-tool statements and the signature union, including signers-only
  transactions without a top-level `signature`. The minor release for these `0.x`
  packages includes these breaking source changes. Signing and log-leaf algorithms
  remain unchanged; accepted record shapes and the submission clock window change.

  The stable `@atrib/sdk` and `@atrib/emit` APIs expose these changed record fields.
  Their major releases mark the same source compatibility break. The `0.x`
  `@atrib/attest`, `@atrib/openinference`, `@atrib/memory-tool`, and
  `@atrib/action-gate` APIs also expose these fields through signed records,
  submission callbacks, or mapping results. `@atrib/agent` exposes them through
  attribution receipts. Their minor releases mark that break.

  The stable `@atrib/annotate` and `@atrib/revise` registration helpers expose
  record types through submission queues. `@atrib/trace` exposes them through
  trace compaction arguments. Their major releases mark the source break.
  The `0.x` `@atrib/cli` package exposes record types through its shipped,
  unrestricted identity subpath. `@atrib/summarize` exposes them through its
  exported `__test_only__.selectRecords` helper. Minor releases mark these source
  changes, including the test helper without making it a production guarantee.

### Patch Changes

- cdd0cc5: Preserve MCP attribution with LangChain MCP adapters 2.0.1. Discover servers from the new configuration snapshot and use listTools when available. Retain legacy configuration and getTools support, cached tool identity, header forks, and loader mode.
- Updated dependencies [1387ea3]
- Updated dependencies [ca2debb]
  - @atrib/mcp@0.26.0
  - @atrib/verify@0.15.0

## 0.5.1

### Patch Changes

- a0a7d5d: Preserve MCP attribution on clients returned by native LangChain header forks. Keep synchronous and asynchronous fork return shapes, align strict client option types, and report proxy fork factories that cannot be patched in place.
- Updated dependencies [27f9b95]
- Updated dependencies [ea023f3]
- Updated dependencies [5d51ea6]
- Updated dependencies [bd922cc]
  - @atrib/mcp@0.25.2
  - @atrib/verify@0.14.1

## 0.5.0

### Minor Changes

- 8811d2c: Refine payment-related completion detection and add structural MPP receipt
  inspection for HTTP and MCP response paths.

### Patch Changes

- Updated dependencies [8811d2c]
- Updated dependencies [8a616d9]
  - @atrib/verify@0.14.0
  - @atrib/mcp@0.25.1

## 0.4.10

### Patch Changes

- f650be9: Add complete stateless MCP request metadata, default attribution negotiation,
  and exposed transport facts to client surfaces.
- Updated dependencies [f650be9]
  - @atrib/mcp@0.25.0
  - @atrib/verify@0.13.2

## 0.4.9

### Patch Changes

- Updated dependencies [fc4f351]
  - @atrib/mcp@0.24.0
  - @atrib/verify@0.13.1

## 0.4.8

### Patch Changes

- Updated dependencies [ffa7378]
  - @atrib/verify@0.13.0

## 0.4.7

### Patch Changes

- Updated dependencies [f98f932]
  - @atrib/verify@0.12.4

## 0.4.6

### Patch Changes

- Updated dependencies [f16d2dc]
  - @atrib/mcp@0.23.0
  - @atrib/verify@0.12.3

## 0.4.5

### Patch Changes

- Updated dependencies [71b756d]
  - @atrib/verify@0.12.2

## 0.4.4

### Patch Changes

- Updated dependencies [0678e07]
  - @atrib/verify@0.12.1

## 0.4.3

### Patch Changes

- Updated dependencies [d3dfaf7]
  - @atrib/verify@0.12.0

## 0.4.2

### Patch Changes

- Updated dependencies [5da8f9b]
  - @atrib/mcp@0.22.0
  - @atrib/verify@0.11.0

## 0.4.1

### Patch Changes

- Updated dependencies [4c2510d]
  - @atrib/verify@0.10.0

## 0.4.0

### Minor Changes

- c8f2fb2: Add payments subpath exports and injectable transaction detectors.

### Patch Changes

- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
- Updated dependencies [c8f2fb2]
  - @atrib/verify@0.9.0
  - @atrib/mcp@0.21.0

## 0.3.3

### Patch Changes

- f4a5ebd: Add delegation-certificate producer conveniences. The CLI can issue scoped certificates for ephemeral run keys, and MCP middleware carries a configured certificate in the local mirror sidecar. Agent receipt parsing now uses the shared MCP verifier.
- Updated dependencies [f4a5ebd]
  - @atrib/mcp@0.20.0
  - @atrib/verify@0.8.3

## 0.3.2

### Patch Changes

- Updated dependencies [6f6ca5f]
  - @atrib/verify@0.8.2

## 0.3.1

### Patch Changes

- 1378d4f: Docs: bring every public package README and description to standalone-completeness parity. Lowercase the brand to `atrib` throughout, add a uniform Install section and a Part of atrib orientation block, and fix standalone gaps found in review: missing imports and undefined variables in quick-starts, the published npx wire-up form for the MCP servers, an off-machine privacy note for summarize, a worked handoff example for verify-mcp, and a rewrite of the directory README against its real class-based API. No code or public API changes.
- Updated dependencies [1378d4f]
  - @atrib/mcp@0.19.1
  - @atrib/verify@0.8.1

## 0.3.0

### Minor Changes

- 3c8e63d: Add client-side `dev.atrib/attribution` extension support per [D141](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d141-devatribattribution-first-class-mcp-extension-sep-2133): declare the extension on outbound requests and parse attestation receipts from `result._meta`, behind an opt-in flag with unchanged behavior when unset.

### Patch Changes

- Updated dependencies [3c8e63d]
- Updated dependencies [3c8e63d]
  - @atrib/mcp@0.19.0
  - @atrib/verify@0.8.0

## 0.2.23

### Patch Changes

- Updated dependencies [44bc84d]
  - @atrib/mcp@0.18.1
  - @atrib/verify@0.7.10

## 0.2.22

### Patch Changes

- Updated dependencies [e700e1a]
  - @atrib/mcp@0.18.0
  - @atrib/verify@0.7.9

## 0.2.21

### Patch Changes

- Updated dependencies [7ffd086]
  - @atrib/mcp@0.17.6
  - @atrib/verify@0.7.8

## 0.2.20

### Patch Changes

- Updated dependencies [61c1ec7]
  - @atrib/mcp@0.17.5
  - @atrib/verify@0.7.7

## 0.2.19

### Patch Changes

- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [95cd2ca]
- Updated dependencies [c738147]
  - @atrib/mcp@0.17.4
  - @atrib/verify@0.7.6

## 0.2.18

### Patch Changes

- Updated dependencies [3de7d59]
  - @atrib/mcp@0.17.3
  - @atrib/verify@0.7.5

## 0.2.17

### Patch Changes

- Updated dependencies [ed766a4]
  - @atrib/mcp@0.17.2
  - @atrib/verify@0.7.4

## 0.2.16

### Patch Changes

- Updated dependencies [5ee04c5]
  - @atrib/mcp@0.17.1
  - @atrib/verify@0.7.3

## 0.2.15

### Patch Changes

- Updated dependencies [80310e7]
  - @atrib/mcp@0.17.0
  - @atrib/verify@0.7.2

## 0.2.14

### Patch Changes

- Updated dependencies [f790fa0]
  - @atrib/mcp@0.16.1
  - @atrib/verify@0.7.1

## 0.2.13

### Patch Changes

- Updated dependencies [114248a]
  - @atrib/mcp@0.16.0
  - @atrib/verify@0.7.0

## 0.2.12

### Patch Changes

- Updated dependencies [4bec234]
  - @atrib/verify@0.6.0

## 0.2.11

### Patch Changes

- Updated dependencies [c2ea30d]
  - @atrib/mcp@0.15.1
  - @atrib/verify@0.5.2

## 0.2.10

### Patch Changes

- Updated dependencies [8ad7158]
  - @atrib/mcp@0.15.0
  - @atrib/verify@0.5.1

## 0.2.9

### Patch Changes

- Updated dependencies [d19cb28]
- Updated dependencies [cd149be]
- Updated dependencies [24e8160]
  - @atrib/mcp@0.14.0
  - @atrib/verify@0.5.0

## 0.2.8

### Patch Changes

- 24c4331: Add `signTransactionRecord()` for [D052](../DECISIONS.md#d052-cross-attestation-requirement-for-transaction-records) transaction cross-attestation bytes and use it for agent-side Path 2 transaction records.

  Path 2 records now carry an agent `signers[]` entry over the atrib transaction record bytes. AP2 receipt JWT signatures remain verifier evidence and are not counted as transaction signers unless a counterparty signs the same atrib canonical bytes.

- Updated dependencies [24c4331]
- Updated dependencies [9ae04bf]
- Updated dependencies [ad3c179]
  - @atrib/mcp@0.13.0
  - @atrib/verify@0.4.0

## 0.2.7

### Patch Changes

- 0f42a05: Fix Cloudflare Agent MCP server URL resolution so `attributeCloudflareAgentMcp` can use stored server rows and server-name overrides for generated connection ids.
- Updated dependencies [01c91cd]
- Updated dependencies [ee37209]
  - @atrib/verify@0.3.7
  - @atrib/mcp@0.12.0

## 0.2.6

### Patch Changes

- Updated dependencies [7658b17]
  - @atrib/mcp@0.11.1
  - @atrib/verify@0.3.6

## 0.2.5

### Patch Changes

- Updated dependencies [b263d91]
  - @atrib/mcp@0.11.0
  - @atrib/verify@0.3.5

## 0.2.4

### Patch Changes

- Updated dependencies [847852f]
  - @atrib/mcp@0.10.0
  - @atrib/verify@0.3.4

## 0.2.3

### Patch Changes

- Updated dependencies [64f3c86]
  - @atrib/mcp@0.9.1
  - @atrib/verify@0.3.3

## 0.2.2

### Patch Changes

- Updated dependencies [df7b3d3]
  - @atrib/mcp@0.9.0
  - @atrib/verify@0.3.2

## 0.2.1

### Patch Changes

- Updated dependencies [ec688d0]
  - @atrib/mcp@0.8.0
  - @atrib/verify@0.3.1

## 0.2.0

### Minor Changes

- b89d7b8: Upgrade major versions of four core deps: `@noble/ed25519` 2 → 3,
  `@noble/hashes` 1 → 2 (where applicable), `canonicalize` 2 → 3, and
  `@opentelemetry/sdk-trace-base` 1 → 2 (peer dep on `@atrib/openinference`).

  atrib's own public APIs are unchanged, and signing-output, hash-output, and
  JCS-canonicalization-output remain byte-identical — verified by the signing
  corpus (spec [§1.4](../atrib-spec.md#14-signing-and-verification)) and the Wycheproof Ed25519 test vectors.

  The single user-visible break is `@atrib/openinference`'s peer dep: consumers
  of that package must now use `@opentelemetry/sdk-trace-base@^2.7.1` (instead
  of `^1.27.0`). The OTel SDK v2 also replaced `provider.addSpanProcessor(p)`
  with the `new BasicTracerProvider({ spanProcessors: [p] })` constructor form;
  the adapter and its tests have been migrated accordingly.

  The other deps' major-version changes were API-shape internal:
  `@noble/ed25519` v3 moved sha512 wiring from `etc.sha512Sync` to
  `hashes.sha512` and renamed `utils.randomPrivateKey` to `utils.randomSecretKey`;
  `@noble/hashes` v2 is ESM-only and requires `.js` extensions on import paths;
  `canonicalize` v3 is ESM-only (atrib was already ESM-only). None of these
  shifts touch atrib's exported surface.

### Patch Changes

- Updated dependencies [b89d7b8]
  - @atrib/mcp@0.7.0
  - @atrib/verify@0.3.0

## 0.1.9

### Patch Changes

- Updated dependencies [e1f336c]
  - @atrib/mcp@0.6.2
  - @atrib/verify@0.2.6

## 0.1.8

### Patch Changes

- Updated dependencies [b16d08b]
- Updated dependencies [b16d08b]
  - @atrib/mcp@0.6.1
  - @atrib/verify@0.2.5

## 0.1.7

### Patch Changes

- Updated dependencies [eb46d66]
  - @atrib/mcp@0.6.0
  - @atrib/verify@0.2.4

## 0.1.6

### Patch Changes

- Updated dependencies [b06c720]
  - @atrib/mcp@0.5.0
  - @atrib/verify@0.2.3

## 0.1.5

### Patch Changes

- Updated dependencies [b22913a]
  - @atrib/mcp@0.4.0
  - @atrib/verify@0.2.2

## 0.1.4

### Patch Changes

- Updated dependencies [03fe031]
  - @atrib/mcp@0.3.0
  - @atrib/verify@0.2.1

## 0.1.3

### Patch Changes

- Updated dependencies [79199ee]
- Updated dependencies [98c6ff9]
- Updated dependencies [8abcb67]
- Updated dependencies [3161e59]
- Updated dependencies [a3d24f9]
- Updated dependencies [d7c806c]
  - @atrib/mcp@0.2.0
  - @atrib/verify@0.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [edf710f]
  - @atrib/verify@0.1.2

## 0.1.1

### Patch Changes

- 5809fc2: Refresh package descriptions and READMEs for npm consistency.
  - All 6 descriptions now follow the consistent shape `<noun> for atrib. <specific value>.`
  - Removed em dashes per the writing rules
  - `@atrib/mcp-wrap` description no longer mentions an arbitrary "~30 MCPs" cap (it works for any MCP)
  - Lowercased "atrib" to "atrib" across author + description fields per the brand convention
  - Wrote READMEs for `@atrib/cli` and `@atrib/directory` (previously had none)
  - Rewrote 115 broken relative links across mcp/agent/verify READMEs to absolute github URLs that auto-heal at public-flip
  - Stripped temporary `repository` field from package.jsons (404s while repo is private; restored at public-flip)

- Updated dependencies [5809fc2]
  - @atrib/mcp@0.1.2
  - @atrib/verify@0.1.1
