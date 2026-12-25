---
'@atrib/sdk': patch
---

`action()` no longer signs or returns a successful action as a failure.

- If the action succeeds but its result cannot be committed (`NaN`, `Infinity`, a `BigInt`, a circular object, an `undefined` result, or a string with an unpaired surrogate), the call returns `ok: true` with the result. The outcome is signed without `result_hash` and carries a warning, so the signed record does not show whether the action succeeded. Before, it was signed and returned as a failure, which could lead a caller to run a completed action again.
- An error while recording no longer stops the action or replaces its result or error. Arguments that cannot be committed used to reject before the action ran. Now the action runs unrecorded, with a warning. An error thrown while signing is now a warning instead of a rejection.
- Changing `args` or `informed_by` inside `execute` no longer changes the outcome record. When the request was not recorded, the outcome also keeps `allow_unresolved_informed_by`.
