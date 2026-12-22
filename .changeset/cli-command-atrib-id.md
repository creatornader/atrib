---
'@atrib/cli': minor
---

The command is now `atrib-id`, not `atrib`. The name `atrib` belongs to the atrib app (the shared work log, rousr and the Mac companion), which installs with `curl -fsSL https://atrib.dev/install.sh | sh`. A global install (`npm install -g @atrib/cli`) now puts `atrib-id` on the PATH and no `atrib`: type `atrib-id keygen` where you typed `atrib keygen`. Subcommands, flags, Keychain entries and identity profiles in `~/.atrib/identities` are unchanged, and `npx @atrib/cli <subcommand>` works as before. There is no `atrib` alias, because two programs of that name would leave the PATH order to pick one.
