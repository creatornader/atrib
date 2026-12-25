# `@atrib/graph-node`

Public reference graph query service for atrib. It derives deterministic
relationships from signed records and serves the graph, trace, chain, creator,
and operational statistics endpoints defined by [§3](../../atrib-spec.md#3-graph-query-interface).

The deployed reference instance is `https://graph.atrib.dev/v1`. The service is
independently deployable and does not require the public explorer or any hosted
application.

## Endpoints

- `GET /v1/graph/<context_id>`: graph projection for a context.
- `GET /v1/graph/<context_id>/nodes`: nodes for a context graph.
- `GET /v1/graph/<context_id>/transaction`: transaction projection for a context.
- `GET /v1/creators/<creator_key>/sessions`: sessions for a creator.
- `GET /v1/creators/<creator_key>/graph`: creator graph projection.
- `GET /v1/trace/<record_hash>`: declared-relationship trace.
- `GET /v1/chain/<record_hash>`: chronology projection.
- `GET /v1/stats`: implementation statistics and liveness state.
- `POST /v1/ingest`: validate and add a signed record to the graph store.

Responses carry the reduced session edges of
[§3.4.1.1](../../atrib-spec.md#3411-intra-session-edge-compaction). The full
pairwise set of [§3.2.4](../../atrib-spec.md#324-edge-derivation-rules) is not
served. `buildGraph` in `src/graph-builder.ts` derives it from records.

A graph with more than 250,000 CONVERGES_ON, CROSS_SESSION and INFORMED_BY
edges, or more than 50,000 `informed_by` entries that name a record outside it,
is answered with 422 and `graph-too-large`
([§3.4.1.2](../../atrib-spec.md#3412-graph-size)). The nodes endpoint has only
the second limit, and the transaction endpoint has neither.

The bare service URL returns a JSON endpoint catalog. Browser reads are
cross-origin enabled. Ingestion is intended for the configured log-to-graph
fan-out or an equivalent trusted operator path.

## Revocations

A `key_revocation` record changes the state of later records only when the key
it retires signed it ([§1.9.2](../../atrib-spec.md#192-signing-rules) rule 1).
Revocations signed by an emergency key, a delegation principal or a person key
need evidence this service does not hold. They are stored and served as records,
but have no effect on other records in the graph. Check them with
`resolveDelegationRevocations()` in `@atrib/verify`, which takes that evidence.

## Local development

From the repository root:

```sh
pnpm --filter @atrib/graph-node build
pnpm --filter @atrib/graph-node test
pnpm --filter @atrib/graph-node dev
```

Records are kept in SQLite through Node's built-in `node:sqlite`. By default the
database is in memory. With `ATRIB_RECORD_ARCHIVE` set, as in the deployed
reference configuration, two files hold the records:

- The archive at that path, an append-only JSONL file and the durable copy.
- The database beside it (same path plus `.sqlite`), which answers the queries.
  It is derived: startup catches it up from the archive, and rebuilds it if it is
  missing, from another schema version, or found damaged when it is opened. To
  force a rebuild, stop the service and delete the database file.

`/v1/ingest` writes the archive first and then the database. If either fails it
answers 503, and the sender should send the record again.

Memory use follows the requests being served, not the number of records; disk
grows by about 2KB per record. See
[D201](../../DECISIONS.md#d201-graph-node-keeps-its-records-in-sqlite-and-the-archive-stays-the-durable-copy),
[`fly.toml`](fly.toml) and [§3](../../atrib-spec.md#3-graph-query-interface) for
the design, deployment and protocol context.
