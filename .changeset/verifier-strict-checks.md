---
'@atrib/mcp': patch
'@atrib/verify': patch
---

Verification is stricter where it was looser than the spec, and accepts two cases it wrongly refused:

- A transaction record with `signers[]` gets all eight [§1.4.3](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#143-verification-procedure) steps. The spec version, event type, timestamp and context id were skipped.
- A key or signature must be in canonical base64url, the one spelling a conforming encoder writes. Four spellings of a key decode to the same bytes, so one key could count as two signers or miss its revocation. Records, signer entries and delegation certificates with another spelling no longer verify. A `revoked_key` in another spelling still revokes, and `buildRevocationRegistry` lists it under the canonical one. `@atrib/mcp` exports the strict decoder as `base64urlDecodeCanonical`.
- A small-order key, whose signature anyone can write, no longer counts as a signer or a certificate's principal.
- A record with a good creator signature behind broken entries for the same key verifies in both packages. At most 8 such entries are tried.
- A `context_id` or an evidence statement's `chain_root` that is an array is rejected.
- An evidence body with text JCS cannot encode is rejected on its own, instead of making `verifyEvidenceSet` throw for the whole set.
- A handoff proof passes when any signature line of its checkpoint (at most 100) is from the pinned log key, so witnessed checkpoints verify.
