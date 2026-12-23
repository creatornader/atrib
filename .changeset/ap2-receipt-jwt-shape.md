---
'@atrib/agent': patch
---

`detectTransaction()` treated any string with two dots in an AP2 `payment_receipt` or `checkout_receipt` field as a receipt JWT, so a receipt URL, a file name or a version string next to `status: "success"` was detected as a completed AP2 payment. The field now counts only when it is a compact JWS: three non-empty base64url segments whose header is a JSON object with an `alg`. The payload is still not read and the signature is still not checked.
