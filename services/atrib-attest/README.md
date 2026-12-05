# `@atrib/attest`

atrib's write-verb home. One `attest` tool signs observations, annotations,
and revisions under the agent's own atrib identity. The legacy `emit`,
`atrib-annotate`, and `atrib-revise` tool names stay mounted as permanent
aliases over the same handler, so records are byte-identical in canonical
form regardless of which name signed them. This is the attest/recall rename
([D164](../../DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)).

## Install

```bash
pnpm add @atrib/attest
```

Verify a local build with `pnpm --filter @atrib/attest test`.

## Why this exists

`@atrib/mcp` middleware auto-signs every MCP tool call as it passes through.
That captures the mechanical record-of-tool-call. But agents do cognitive
work that doesn't go through MCP: reasoning steps, decisions, annotations
against prior records, and revisions of a prior position all live in the
agent's prose, not in a tool invocation. `attest` is the explicit signing
tool the agent calls when it wants on-chain provenance for one of these.

## The `attest` tool

One handler, one `ref` argument decides the record shape:

```typescript
attest({
  // Required. Free-form semantic content; committed through the default
  // args_hash per D099. For annotations: { importance, summary, topics? }.
  // For revisions: { prior_position, new_position }.
  content: Record<string, unknown>,

  // Optional: the declared relationship decides the signed record shape.
  // There is no event_type argument; absent ref signs an observation.
  ref?: {
    kind: "annotates",
    target: string,               // sha256:<64-hex> record_hash to annotate
  } | {
    kind: "revises",
    target: string,               // sha256:<64-hex> record_hash to revise
    reason: string,               // REQUIRED for a revision; composed into content
  },

  // Optional, same as the legacy emit tool
  context_id?: string,
  informed_by?: string[],
  allow_unresolved_informed_by?: boolean,
  chain_root?: string,
  provenance_token?: string,
  tool_name?: string,
  args_hash?: string,
  args_salt?: string,            // base64url 16-byte salt; requires args_hash
  result_hash?: string,
  result_salt?: string,          // base64url 16-byte salt; requires result_hash
  producer?: string,              // sidecar label override; defaults to 'atrib-attest'
})
```

### Ref mapping

| `ref` argument                                                 | Signed record | Signed field carried     |
| -------------------------------------------------------------- | ------------- | ------------------------ |
| absent                                                         | observation   | none                     |
| `{ kind: "annotates", target, ... }`                           | annotation    | signed `annotates` field |
| `{ kind: "revises", target, reason, ... }` (`reason` required) | revision      | signed `revises` field   |

The three shapes route through the same `handleEmit` funnel used by the
legacy tools. There is no separate signing path for `attest`: the ref
argument decides which event_type byte and which signed field get attached
before the record goes through the shared sign-and-mirror pipeline.

## Legacy write tools stay mounted

`emit`, `atrib-annotate`, and `atrib-revise` remain mounted as permanent
aliases during the alias window described in the attest/recall rename
([D164](../../DECISIONS.md#d164-attestrecall-verb-rename-and-primitive-surface-collapse)).
Calling `atrib-annotate` and calling `attest` with `ref.kind: "annotates"`
against the same target produce byte-identical annotation records: same key,
same chain state, same `handleEmit` funnel. Only the `_local.producer`
sidecar label differs between the two call paths.

## Byte-identity

A verifier cannot distinguish a record signed through `attest` from one
signed through the legacy `emit`/`atrib-annotate`/`atrib-revise` names. Same
signing key, same canonical form, same chain composition. The only
observable difference is the `_local.producer` sidecar label, which is
metadata for local mirror consumers, not signed protocol bytes.

## Bins

- **`atrib-attest`**: the MCP server. Long-lived stdio child. Serves the
  four-tool write union: `attest` plus the three legacy write tool names
  (`emit`, `atrib-annotate`, `atrib-revise`).
- **`atrib-attest-cli`**: an in-process CLI, same wire contract as
  `atrib-emit-cli`. Reads one JSON envelope on stdin, signs the record
  in-process, writes the output JSON to stdout. Default producer label is
  derived from the invoked bin name (`atrib-attest-cli` for this bin,
  `atrib-emit-cli` when invoked under that name).

The legacy bins `atrib-emit`, `atrib-emit-cli`, `atrib-local-substrate`,
`atrib-annotate`, and `atrib-revise` still forward to this package's
handlers through the `@atrib/emit`, `@atrib/annotate`, and `@atrib/revise`
re-export shims.

## Programmatic surface

```typescript
import {
  createAtribAttestServer, // mounts the four-tool write union
  createAtribEmitServer, // legacy factory; also mounts attest
  createAtribAnnotateServer, // legacy factory; also mounts attest
  createAtribReviseServer, // legacy factory; also mounts attest
  handleAttest,
  attestInProcess,

  // Re-exported legacy emit surface
  handleEmit,
  emitInProcess,
  EmitInput,
  resolveKey,
  emitSessionCheckpoint,
} from '@atrib/attest'
```

Each legacy factory (`createAtribEmitServer`, `createAtribAnnotateServer`,
`createAtribReviseServer`) mounts `attest` alongside its own named tool, so
any MCP host wired to a legacy factory still gets the two-verb surface.

A host that signs with a run key its principal certified passes the
certificate as `delegationCert` to `emitInProcess` or `attestInProcess`
([§1.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#111-delegation-certificates)).
Before it is used, the call checks it as
[§1.11.10](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11110-producer-requirements)
asks: a valid principal signature, the signing key as `run_pubkey`, a
window (`not_before`, `not_after`, `scope.expires_at`) that holds now, and
a `context_id` and `scope.event_types`, when present, that cover the record.
A certificate that passes goes to each mirror line's `_local.delegation_cert`,
and a record whose `chain_root` is its context's genesis root carries
`delegation_cert_hash`
([§1.11.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1113-the-delegation_cert_hash-field)),
stamped before signing. Later records carry nothing new in their signed
bytes. A certificate that fails is dropped entirely, the result's `warnings`
says why, and the record is signed without it. Genesis is decided by the
`chain_root` alone, so a caller that passes the genesis root twice, or a
producer joining a context whose genesis is in another mirror file, signs a
second stamped genesis; such a caller passes the chain tail instead.

The `@atrib/mcp` middleware's `delegationCert` option only fills the
sidecar and stamps nothing.

## Configuration

Environment variables are unchanged from the legacy emit surface:
`ATRIB_PRIVATE_KEY`, `ATRIB_KEY_FILE`, `ATRIB_MIRROR_FILE`,
`ATRIB_LOG_ENDPOINT`, `ATRIB_CONTEXT_ID`, `ATRIB_AUTOCHAIN_SOURCE`,
`ATRIB_AGENT`, `ATRIB_KEYCHAIN_ACCOUNT`, `ATRIB_KEY_RESOLVE_RETRY_MS`,
`ATRIB_REQUIRE_EXPLICIT_CONTEXT_ID`, `CLAUDE_CODE_SESSION_ID`,
`CODEX_THREAD_ID`, `ATRIB_PARENT_RECORD_HASH`,
`ATRIB_LOCAL_SUBSTRATE_ENDPOINT`, `ATRIB_LOCAL_SUBSTRATE_MODE`,
`ATRIB_LOCAL_SUBSTRATE_TIMEOUT_MS`. See
[`services/atrib-emit/README.md`](../atrib-emit/README.md) for the full
table with descriptions; the values and resolution order carried over
unchanged.

`ATRIB_SIGNER_SOCK` takes precedence over every seed source
([D190](../../DECISIONS.md#d190-a-local-signer-socket-is-a-final-key-source)).
Each record goes over a Unix socket to a host signer that runs under a
separate account, and the returned signature must verify under the pinned
`ATRIB_SIGNER_PUBKEY`. While the socket is set, no seed source is consulted,
and a missing pinned key or a down signer fails the call instead.
`ATRIB_SIGNER_IDENTITY` (default `ATRIB_AGENT`) names the key requested, and
`ATRIB_SIGNER_TIMEOUT_MS` (default 500) bounds each request.

Programmatic callers can set `mirrorPath` and `autochainSource` in
`EmitInProcessOptions`. `mirrorPath` selects the write target for one call.
`autochainSource` selects its mirror-based chain inheritance source. When only
`mirrorPath` is set, it is also the read source. Calls that omit both options
retain the environment and per-agent default ladder above.

### Unconfirmed records are resent

A write keeps each signed record in `.atrib-submission-outbox-v1/`, beside
the mirror file, until the log confirms it. If the process is killed or its
flush deadline passes first, a later write that shares the mirror directory
resends the record; a long-running server looks at most once a minute. An
entry is removed when the log confirms the record or refuses the record
itself (400, 413, 422), and after 14 days. The log returns the existing proof for a record it
already holds, so a resend never adds a second entry. Resends make one
attempt each and never delay the write beyond its flush deadline. Set
`ATRIB_SUBMISSION_OUTBOX=off`, or pass `submissionOutbox: false`, to keep
submission memory-only
([D191](../../DECISIONS.md#d191-a-durable-outbox-carries-unconfirmed-records-across-processes)).

## Degradation and privacy

atrib failures never affect the primary call ([spec §5.8](../../atrib-spec.md#58-degradation-contract)), and for the write
verb that contract is the most important thing to know:

- **Log endpoint unreachable.** `attest` still returns `signed: true` with
  the `record_hash`, the mirror write to `~/.atrib/records/` lands before
  the tool returns, and log submission is queued and retried silently in
  the background. The `warnings` array names the degradation (for example
  "submission queued; proof not yet available"). Nothing throws; nothing
  blocks.
- **What stays local vs what reaches the public log.** The full `content`
  body stays in the local mirror's `_local` sidecar; the signed record
  carries only the replay-checkable `args_hash` commitment over it. The
  public log stores the 90-byte commitment entry (record hash, creator key,
  context_id, timestamp, event_type byte), never the content.
- **Salted direct commitments.** `args_salt` and `result_salt` let direct
  attest callers carry the same salted commitment posture as middleware.
  Each salt must be canonical base64url for exactly 16 bytes and requires its
  matching explicit hash. The shared `@atrib/mcp` commitment helper computes
  and verifies the bytes used by both paths.
- **Refused writes are loud, not silent.** A malformed call (unknown
  `ref.kind`, missing revises reason, a `ref`/content contradiction, a
  provenance_token off genesis, or no resolvable signing key) returns
  `signed: false` with a `refusals` array over the MCP error surface and
  signs nothing. The CLI exits 3 on refusal and still prints the structured
  JSON, so hook callers can absorb the exit code without losing the reason.
- **No key, no crash.** With no resolvable signing key the server stays up
  and every write refuses with the key-resolution hint; pass-through per
  [§5.8](../../atrib-spec.md#58-degradation-contract).

## Conformance

The attest/recall byte-identity, ref-mapping, and alias-window guarantees
are pinned by the shared corpus at
[`spec/conformance/attest-recall/`](../../spec/conformance/attest-recall/):
byte-identity, ref-mapping, read-equivalence, alias-window,
persisted-labels, and frozen-constants.

## Part of atrib

atrib is an open protocol for verifiable agent actions. Every action becomes
a signed, chain-linked record that anyone can verify against a public
Merkle log, with no operator to trust. This package is one entrypoint. See
the [full package family](https://github.com/creatornader/atrib#packages)
and the [protocol spec](../../atrib-spec.md).
