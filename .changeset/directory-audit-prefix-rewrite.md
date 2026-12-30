---
'@atrib/directory': patch
---

`verifyAuditProof` now rejects a proof that hides a rewritten value behind an "unchanged" node. Until now a directory could rewrite a published claim between two epochs and still pass the append-only check. The bundled WebAssembly module moves from akd 0.12 to 0.13.1, which fixes this ([facebook/akd#495](https://github.com/facebook/akd/pull/495)). A lookup proof whose version is above the epoch it was made in is rejected too. Roots and proofs made by honest directories do not change. If you pass `verifyAuditProof` to `@atrib/verify`, upgrade `@atrib/directory` itself to get this.
