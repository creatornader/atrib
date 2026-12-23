# `@atrib/directory-node`

Public reference HTTP service for atrib's AKD-backed public-key directory. It
validates and publishes signed identity claims, serves the current claim with a
membership proof and a key's version history, publishes consistency proofs, and
anchors each successful operation back into the atrib log as a
`directory_anchor` record under [§6](../../atrib-spec.md#6-key-directory).

The deployed reference instance is `https://directory.atrib.dev/v6`. The
service is independently deployable and does not require the public explorer
or any hosted application.

## Endpoints

- `POST /v6/publish`: publish a signed identity claim. An `emergency_keys`
  list must hold distinct canonical keys other than `creator_key`
  (`400 invalid-emergency-keys`).
- `GET /v6/lookup/<creator_key>?at=<epoch>`: return the claim for a key with
  a membership proof, at the latest epoch or at `at`. A key with no claim gets
  a `404` with an `absence_proof`. Both bodies carry `epoch` and
  `directory_root`. An earlier epoch is answered from a directory replayed
  from the published claims up to that epoch, checked against the anchored
  root for it; on a mismatch the service answers `500 historical-lookup-failed`
  rather than from another state. `at` that is not a positive integer gets
  `400 invalid-epoch`, and one past the latest epoch `400 epoch-not-reached`.
  Answers for `at` are cacheable for an hour. Earlier-epoch lookups run one
  at a time from up to three replayed directories, each holding a full AKD,
  so memory grows to about four times the live directory's; past 32
  waiting, the service answers `503 historical-lookup-busy` with
  `Retry-After`. A latest lookup that three publishes in a row overtake gets
  `503 lookup-busy`.
- `GET /v6/history/<creator_key>`: return the claim version chain.
- `GET /v6/anchor`: return the latest anchored directory snapshot.
- `GET /v6/audit-proof`: return an append-only consistency proof between epochs.

The bare service URL returns a JSON endpoint catalog. Public reads and signed
claim publishes are cross-origin enabled. The operator key signs directory
anchors; claim signatures remain the authority for published identity claims.

## Local development

From the repository root:

```sh
pnpm --filter @atrib/directory-node build
pnpm --filter @atrib/directory-node test
pnpm --filter @atrib/directory-node dev
```

Set `ATRIB_DIRECTORY_ORIGIN`, `ATRIB_LOG_ENDPOINT`, and
`ATRIB_DIRECTORY_PERSIST` for a persistent deployment. The deployed reference
configuration replays its claim journal and durable anchor journal on startup.
See [`fly.toml`](fly.toml) and [§6.2.4](../../atrib-spec.md#624-anchor-cross-reference-into-the-tessera-log).
