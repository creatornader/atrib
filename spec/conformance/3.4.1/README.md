# atrib spec [§3.4.1.1](../../../atrib-spec.md#3411-intra-session-edge-compaction) conformance corpus

Test fixtures for intra-session edge compaction per spec [§3.4.1.1](../../../atrib-spec.md#3411-intra-session-edge-compaction).

The corpus is the shared contract between every implementation that emits SESSION_PRECEDES / SESSION_PARALLEL edges from a graph endpoint. Compaction is information-preserving: the full pairwise edge set of [§3.2.4](../../../atrib-spec.md#324-edge-derivation-rules) can be recomputed from the node fields and CHAIN_PRECEDES edges. Graph query responses that carry session edges carry the compacted set.

Full, non-compacted edge derivation is covered by [`../3.2.4/`](../3.2.4/).

## Cases

| File                                                  | Asserts                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cases/fully-chained-skip-redundant.json`             | Chain-component skip. Five records forming a single CHAIN_PRECEDES connected component within one context_id. Compact derivation emits the four CHAIN_PRECEDES links and zero SESSION_PRECEDES / SESSION_PARALLEL edges (the chain already encodes temporal order; additional intra-component edges would carry no information). |
| `cases/fully-unchained-adjacent-only.json`            | Adjacent-only emission. Five isolated-genesis records sharing one context_id with no chain links. Compact derivation emits SESSION_PRECEDES only between consecutive-in-time pairs (4 edges), down from N\*(N-1)/2 = 10 in the all-pairs derivation.                                                                             |
| `cases/mixed-chains-cross-component-only.json`        | Cross-component bridge. Two parallel chains in one context_id. Compact derivation emits CHAIN_PRECEDES within each chain plus exactly one SESSION_PRECEDES at the cross-component boundary.                                                                                                                                      |
| `cases/equal-timestamp-parallel-cross-component.json` | Equal-timestamp SESSION_PARALLEL. Two unchained-genesis records sharing one context_id and one timestamp. Compact derivation emits one SESSION_PARALLEL edge (different chain components, equal timestamps). The tie order of the time sort does not affect this shape.                                                          |
| `cases/equal-timestamp-tie-order.json`                | Tie order. A chain root with two children at one timestamp, then a later unchained record. The child with the greater node `id` borders the later record and gets the only SESSION_PRECEDES edge.                                                                                                                                |
| `cases/equal-timestamp-adjacent-only.json`            | Adjacent-only emission at one timestamp. Four unchained records sharing one timestamp emit one SESSION_PARALLEL edge per consecutive pair in node `id` order (3 edges), down from 6 in the all-pairs derivation.                                                                                                                 |

## Tie order

The time sort breaks equal timestamps by node `id` ascending ([§3.4.1.1](../../../atrib-spec.md#3411-intra-session-edge-compaction) rule 2). Node ids are record hashes, so they are the same in every implementation. `equal-timestamp-tie-order` and `equal-timestamp-adjacent-only` depend on this order; the other cases do not.

## Generator

[`packages/log-dev/scripts/generate-conformance-3.4.1.ts`](../../../packages/log-dev/scripts/generate-conformance-3.4.1.ts). Run with:

```sh
pnpm --filter @atrib/log-dev exec tsx scripts/generate-conformance-3.4.1.ts
```

## Reference tests

- [`services/graph-node/test/conformance-3.4.1.test.ts`](../../../services/graph-node/test/conformance-3.4.1.test.ts), runs each case through `services/graph-node/src/graph-builder.ts`.
- [`packages/integration/test/conformance-3.2.4.test.ts`](../../../packages/integration/test/conformance-3.2.4.test.ts) (`§3.4.1.1 corpus: both impls agree on every case`), runs each case through BOTH `services/graph-node` and `packages/integration/src/graph-builder.ts`, asserting the impls produce identical edge sets.
