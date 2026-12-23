---
'@atrib/verify': minor
---

Device bindings ([spec §1.13.13](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#11313-device-binding), [D198](https://github.com/creatornader/atrib/blob/main/DECISIONS.md#d198-a-machine-key-holder-signs-device-bindings-its-configuration-lists)): the machine signer client gains `bindDevice`, which asks a machine-key holder to sign a binding of a device key its configuration lists, and `checkDeviceBinding` checks one.
