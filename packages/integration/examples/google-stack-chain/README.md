# Google stack chain proof

This example composes the existing Google-origin proof surfaces into one local
proof chain:

- AP2 / Verifiable Intent receipt and evidence verification
- A2A signed Agent Card plus verifier-gated handoff evidence
- Google ADK Python decision-ledger signing before dispatch, followed by ADK
  Python tool-callback signing and a handler-error terminal outcome proof

The positive chain and runtime default use the
[local AP2 / VI fixture](../../test/fixtures/ap2-local-chain/ap2-local-chain-metadata.json).
Its four VI layers come from atrib's valid local corpus. Its payment and checkout
JWTs are signed with local P-256 test keys and verified under the normal strict
policies. It is not an upstream capture or evidence of a live payment.

The preserved upstream capture in `test/fixtures/ap2-vi-reference` contains
repeated L2 disclosure digest references. It remains unchanged as a rejection
case. Using that capture as positive input caused the chain to fail before A2A.
[`test/ap2-chain-gate.test.ts`](../../test/ap2-chain-gate.test.ts) now checks the
shared default fixture on every test run, including receipt, disclosure,
counterparty, and mandate-only failures that must stop before A2A or ADK.

Run:

```bash
pnpm --filter @atrib/integration google-stack-chain-proof
```

Run the full chain and browser snapshot checks with Python ADK enabled:

```bash
ATRIB_RUN_GOOGLE_STACK_CHAIN_PROOF=1 pnpm --filter @atrib/integration exec vitest run \
  test/google-stack-chain.test.ts test/ap2-chain-gate.test.ts \
  test/google-stack-chain-visual.test.ts --no-file-parallelism
```

The full chain test allows 60 seconds for subprocess startup. It pins the signed
record hashes and deterministic trace projections. Native ADK invocation and
function-call IDs are checked as runtime values, including analytics propagation.

Open the visual workbench:

```bash
pnpm --filter @atrib/integration google-stack-chain-visual
```

Vite prints the local URL, usually `http://127.0.0.1:5173/`. The workbench also
supports direct file opening through
[`visual/index.html`](visual/index.html); the served path is better for normal
review, while the file path is useful for quick local inspection.

The workbench opens on the live runtime path first. The main proof chain stays
empty until the runtime returns records. The pinned seven-record snapshot remains
available from the Reference view. When `runtime-config.js` or `?runtime=` is
set, the page asks the Google evidence runtime for live AP2 verifier state,
shows the AP2 -> A2A -> ADK decision -> ADK tool run and handler-error outcome
as records arrive,
marks matching BigQuery Agent Analytics-shaped rows, and keeps proof
boundaries visible.

The script prints a JSON summary with the AP2 transaction record hash, A2A
remote and receiver follow-up hashes, ADK Python allow-decision hash, and ADK Python
tool-callback record hash, plus the ADK Python handler-error decision and
terminal-outcome hashes. It also prints a deterministic `snapshot` block. The
snapshot excludes the runtime `/tmp` artifact path and pins the stable A2A
evidence identifiers used for the signed record body.

Current snapshot record hashes:

- AP2 transaction:
  `sha256:b2f4a0fcdb0e664daad0f31628139a89e49d206f3688dcd1abb278494a90552d`
- A2A remote evidence:
  `sha256:3e1f5632dfc4c8a465ad3d5a8ba40a2419f2da411839788ebf61c0b84550e390`
- A2A receiver follow-up:
  `sha256:fdf00bf2ee1d036195bfae584a4334c5de8475065eb7ae8fd1de5ff2d9cec281`
- ADK Python allow decision:
  `sha256:c8cdb091d546dafd353b479f95f556101754990e85b4d7e86c1abe46e7c7db39`
- ADK Python tool callback:
  `sha256:7ccf3809c3f81a5f68048512121d26fa545256fee20d2f8aa3c75321b2b4354f`
- ADK Python handler-error decision:
  `sha256:504a345fe9a77f3da6f21471fa39d7b47b34a8167d01d51fe4b36913a4abc7b0`
- ADK Python terminal error outcome:
  `sha256:f5941ac69efed30c6408fd8e78669bc7c9ce5e645f4814bd0e531dcad9a03e86`

The script also writes a local AP2 artifact bundle under `/tmp`.

To regenerate the local receipt fixture from the existing VI corpus:

```bash
node packages/integration/scripts/generate-ap2-local-chain-fixtures.mjs
```

The [generator](../../scripts/generate-ap2-local-chain-fixtures.mjs) writes
segmented JWTs and source metadata beside the local fixture. ES256 signatures
are freshly generated, so regeneration requires rerunning the proof and
refreshing the pinned hashes below and the visual snapshot. Normal proof runs
read the committed bytes and keep their hashes stable.

The ADK Python decision-ledger layer includes Google-style operational IDs as local
sidecar facts. The trace and span IDs are deterministic local projections for
this proof. The ADK invocation ID and function-call ID come from the local
`google-adk` Python run, so live runtime values can vary across runs.

The output also includes an `analytics_fixture` block shaped around the common
ADK BigQuery Agent Analytics columns (`timestamp`, `event_type`, `agent`,
`session_id`, `invocation_id`, `user_id`, `trace_id`, `span_id`,
`parent_span_id`, `status`, `error_message`, `is_truncated`). It adds
atrib-specific columns for record hash, parent record hashes, and protocol. This
static chain output is a local fixture for review. The runtime can write its
rows to BigQuery as an operator action with `BIGQUERY_WRITE_ENABLED=1`.

The visual snapshot lives at [`visual/proof-snapshot.json`](visual/proof-snapshot.json).
[`visual/proof-snapshot.js`](visual/proof-snapshot.js) is generated from the JSON
so the workbench can also run from `file://`. When the proof script's pinned
hashes change, update both files and rerun
`pnpm --filter @atrib/integration test -- google-stack-chain-visual` before using
the workbench as public proof material.

For a hosted preview, the visual can remain a static site while live verifier
state comes from a separately deployed runtime. Vercel or Cloudflare Pages is
enough for the visual. The Cloud Run runtime in [`runtime/`](runtime/) can be
configured locally with [`visual/runtime-config.js`](visual/runtime-config.js)
or with the `?runtime=` query parameter. Do not commit deployment-specific
preview URLs to this public example.

## Active runtime

The Cloud Run runtime lives in [`runtime/`](runtime/) and serves:

- `GET /v1/runtime-state`: live AP2 replay verifier state for the visual.
- `GET /api/runs`: recent active runtime runs, held in memory.
- `POST /api/runs`: verifier-gated AP2 -> A2A -> ADK Python run creation.
- `GET /api/runs/:runId`: one active run with timeline and analytics rows.
- `POST /v1/verify-ap2`: inline AP2 packet verification for a merchant or
  payment participant.
- `POST /v1/analytics/write`: operator-only BigQuery row write when
  `BIGQUERY_WRITE_ENABLED=1`.
- `GET /v1/merchant-adapter`: the packet contract for "bring your AP2
  merchant" integration.

Public deployments leave `BIGQUERY_WRITE_ENABLED` unset, so the workbench can
show live verifier state without exposing a public write endpoint.

To run the same gate from official Google AP2 sample output, capture the sample
packet and point the runtime at the generated files:

```bash
pnpm --filter @atrib/integration ap2-google-live-capture \
  --out-dir /tmp/google-ap2-live \
  --temp-db-dir /path/to/google-agentic-commerce/AP2/code/samples/python/scenarios/a2a/human-not-present/cards/.temp-db \
  --context-id "$(openssl rand -hex 16)"

ATRIB_AP2_INTEROP_RESULT_JSON=/tmp/google-ap2-live/atrib-packet/ap2-result.json \
ATRIB_AP2_INTEROP_EVIDENCE_JSON=/tmp/google-ap2-live/atrib-packet/ap2-vi-evidence.json \
ATRIB_AP2_INTEROP_TRANSACTION_RECORD_JSON=/tmp/google-ap2-live/atrib-packet/atrib-transaction-record.json \
pnpm --filter @atrib/integration google-evidence-runtime
```

Bring-your-AP2-merchant shape:

```json
{
  "result": "AP2 result JSON",
  "evidence": "AP2 / Verifiable Intent evidence bundle",
  "transactionRecord": "atrib transaction record with counterparty signer",
  "nowSeconds": 1779840000
}
```

The runtime returns `allow_next_action` only after AP2 detection, AP2 / VI
evidence verification, atrib record verification, and counterparty attestation
all pass.

The active `/api/runs` path uses that gate as the first decision, then runs the
local A2A handoff proof with the accepted AP2 record as parent evidence. It then
runs the Python ADK decision-ledger proof through `google-adk` Python, signs an
allow decision with the A2A follow-up as parent evidence, and signs the tool
callback with that decision as parent evidence. It also runs a separate ADK
handler-error path that signs an allow decision, lets the `FunctionTool` raise,
and signs the terminal error outcome from the decision record. The visual
workbench calls this endpoint to show the current run state instead of only
replaying the pinned snapshot.

## What it proves

- AP2 authorization and receipt evidence can produce a signed atrib transaction
  record with counterparty attestation over atrib transaction bytes.
- That AP2 transaction record can inform the remote A2A evidence record.
- A2A handoff evidence can be accepted before a receiving agent signs a
  verifier-resolved `informed_by` follow-up.
- Google ADK Python can sign a hash-only allow decision before tool dispatch, then
  sign the tool outcome with the decision record in `informed_by` while local
  sidecars keep the raw ADK payload inspectable.
- Google ADK Python can sign a terminal error outcome from `on_tool_error_callback`
  when a `FunctionTool` raises after an allow decision.
- The Cloud Run runtime can make the next-action decision from verified AP2
  evidence, run the A2A and ADK Python follow-up, and produce BigQuery-shaped rows
  tied to atrib record hashes.
- These surfaces can be presented as one verifier story for support, audit, or
  external review.

## What it does not prove yet

This is a local explicit `informed_by` bridge, not a shared `context_id` across
AP2, A2A, and ADK. The AP2, A2A, and ADK records still use their existing local
proof contexts.

It is also not an Agent Platform Runtime proof, an A2A TCK result, a live AP2
payment run, a Gemini Enterprise registration, or a Cloud Marketplace listing.
The runtime source defaults to the local positive fixture and can verify
provided packet JSON, including official-sample captures. These checks do not
update a deployed Cloud Run instance or prove a real external merchant or
payment service.
The ADK handler-error branch proves a real exception path, but timeout,
cancellation, and process-crash completeness still need ADK-owned terminal
emission semantics.
