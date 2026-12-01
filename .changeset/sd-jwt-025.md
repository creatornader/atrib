---
'@atrib/verify': minor
---

Update `@sd-jwt/core` and `@sd-jwt/sd-jwt-vc` to 0.25.0. The `vctFetcher` option type is now the upstream `VctFetcher`.

SD-JWT verification is stricter on the default path, so VI credentials that passed SD-JWT conformance before can now fail with `vi_sd_jwt_conformance_invalid`. The library now rejects issuer-signed and Key Binding JWTs whose header has `crit`, and in the `sd-jwt-vc` profile it rejects credentials where a protected claim (`iss`, `nbf`, `exp`, `cnf`, `vct`, `vct#integrity`, `aka_vcts` or `status`) arrives in a Disclosure or has selectively disclosable parts.

SD-JWT VC 0.25 also rejects any `typ` header other than `dc+sd-jwt`, so the `sd-jwt-vc` profile now verifies a VI credential against the `typ` its layer requires (`sd+jwt` for L1, `kb-sd-jwt` or `kb-sd-jwt+kb` for later layers). A credential with any other `typ`, including `dc+sd-jwt`, fails SD-JWT conformance with reason `typ` before the library runs, in addition to the existing `vi_typ_mismatch` check.
