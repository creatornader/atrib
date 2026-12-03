---
'@atrib/verify': minor
---

Person-key signer interface client ([spec §1.13.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11311-person-key-signer-interface), [D196](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d196-a-person-key-holder-answers-on-its-own-socket)). New exports `createPersonSigner`, `personSignerFromEnv`, `ATRIB_PERSON_SIGNER_SOCK_ENV`, `ATRIB_PERSON_SIGNER_PUBKEY_ENV`, `ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV` and the types `PersonSigner`, `PersonSignerOptions` and `PersonTakeAwayClaims`. The client relays a [§1.13.6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#1136-join-code) join to a holder of the person key over a Unix socket, or asks it for a machine or approval-key revocation, and checks every answer against the pinned person key. No statement format, walk or corpus changes.
