# atrib-directory-bridge

Rust→WASM bridge wrapping Meta's [`akd`](https://github.com/facebook/akd) crate for the identity lane of atrib's verifiable action layer. Built via `./build-wasm.sh`; the resulting `pkg/` artifacts are copied into `packages/directory/wasm/` (which IS checked into git) so the SDK package ships the WASM module inline.

The bridge exposes the four directory operations spec [§6](../../atrib-spec.md#6-key-directory) normatively requires (publish, lookup, history, prove_absence) plus the operations supporting per-operation anchoring (current_epoch, current_root, audit_proof) and the [§6.3](../../atrib-spec.md#63-verifier-consultation-algorithm) 9-step verifier consultation algorithm.

WASM was chosen over NAPI per the benchmark dated 2026-04-29, see [D034](../../DECISIONS.md#d034-public-key-directory-architecture-akd-unblinded-vrf-blinded-mode-available-for-downstream-consumers) consequences. Lookup latency at 100K labels: 1.8ms p95. Distribution simplicity (single artifact) and sandboxing made WASM the right tradeoff even though NAPI would be ~5x faster.

akd 0.13 proves only its latest epoch, and its non-membership check is crate-private. Two things here work around that without patching akd ([D199](../../DECISIONS.md#d199-directory-proofs-at-an-anchored-epoch-absence-proofs-and-emergency-key-registration)):

- `prove_absence` builds an absence proof from public parts: the VRF proof for the label at version 1 and the AZKS non-membership proof for the node it derives. `verify_absence_proof` checks it with an inline copy of akd's non-membership check; a test (`cargo test`, with akd's `public_tests` feature as a dev-dependency) compares the copy with akd's own.
- An earlier epoch is proved by a second directory replayed to it (the directory-node does this). `verify_lookup_proof_value` returns the value a lookup proof commits to, so a verifier can compare it with the claim it was served.

AKD parallelism is gated to `disabled()` because WASM lacks a Tokio runtime. Insert throughput drops to ~6.3K labels/sec single-threaded; this is comfortably above the per-operation anchoring cadence in [§6.2.4](../../atrib-spec.md#624-anchor-cross-reference-into-the-tessera-log).

## Build

```bash
cd packages/directory-bridge
./build-wasm.sh
cp pkg/atrib_directory_bridge.{js,d.ts} pkg/atrib_directory_bridge_bg.wasm \
   ../directory/wasm/
```

The built artifacts in `packages/directory/wasm/` are checked into git. Rebuild and re-copy when changing `src/lib.rs`. Nothing in the WASM build uses `getrandom` since akd 0.13, so the crate no longer pins it; if a dependency brings it back, `wasm32-unknown-unknown` needs its JavaScript backend turned on. When wasm-pack cannot download binaryen, build with `wasm-pack build --target nodejs --release --no-opt` under the same `RUSTFLAGS` and run a current `wasm-opt -O` (binaryen 132 from npm works) over the `.wasm`; old distribution builds of binaryen break the module's externref table.

`build-wasm.sh` (rather than bare `wasm-pack build`) is required because Cargo embeds the builder's `$HOME` path into WASM debug info, panic locations, and DWARF symbols by default. Since this WASM ships in a public package, those paths would expose user-specific information about the builder. The wrapper sets `--remap-path-prefix` flags from `$HOME` at runtime and verifies the output contains no user-specific path fragments before exiting. Cargo's stable `trim-paths` profile setting will replace this wrapper when it ships out of nightly (RFC 3127).

## Why bridge ↔ SDK split

The Rust crate produces WASM + a thin JS shim. `@atrib/directory` is the consumer-facing TypeScript SDK that wraps the WASM exports with idiomatic TS types, signing helpers, and per-operation anchoring logic. Keeping the bridge crate-only avoids mixing Rust + TypeScript builds in a single package.
