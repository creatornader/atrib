# `@atrib/cli`

**The operator CLI for atrib's verifiable action layer. Create named principal, workspace, agent, and run identities; manage Ed25519 keys in macOS Keychain; and publish identity claims to the atrib directory (spec [§6](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#6-key-directory)).**

```bash
npx @atrib/cli identity init \
  --principal "Example Operations" \
  --principal-kind organization \
  --workspace "Incident Response" \
  --agent "Triage Agent"
```

The command is `atrib-id`. Up to 0.4.x it was `atrib`; that name now belongs
to the atrib app (the shared work log, rousr and the Mac companion), which
installs with `curl -fsSL https://atrib.dev/install.sh | sh`. Subcommands,
flags, Keychain entries and identity profiles are unchanged, and
`npx @atrib/cli ...` works as before.

The CLI is the companion tool to the SDK packages: producers (`@atrib/mcp`, `@atrib/agent`) read keys from environment variables or Keychain entries; this CLI is what creates and manages those entries. Those keys are the signer identities behind the action records that teams control, coordinate, and verify.

## Subcommands

### `identity init`

Create or recover the complete reference identity chain in one command:

1. A durable human or organization principal stored in macOS Keychain.
2. A named workspace and agent carried in a principal-signed identity claim.
3. A fresh ephemeral run key with a context-bound [§1.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#111-delegation-certificates) certificate.

```bash
atrib-id identity init \
  --profile support \
  --principal "Example Operations" \
  --principal-kind organization \
  --workspace "Incident Response" \
  --agent "Triage Agent" \
  --scope ./run-scope.json \
  --ttl 3600
```

The command is idempotent for the named profile. It recovers the existing
principal from Keychain, verifies that it matches the signed profile, and
issues a new run key. When the profile already has an active run, the command
first submits a principal-signed `key_revocation` for that run to `--log`
(default `https://log.atrib.dev/v1`). The revocation binds the old certificate,
retires the old run, and must return a valid log index before the profile
switches to the separately certified new run. Run keys do not inherit identity
from one another; both resolve to the same durable principal. If submission
fails, rotation fails and the previous active-run state stays intact. A
per-profile lock prevents two local rotations from racing.

A missing profile can be rebuilt from the same principal key and the same
names. The workspace and agent IDs are deterministic within that principal
namespace.

The profile lives at `~/.atrib/identities/<profile>.json`, mode `0600`. It
contains the public principal key, names, roles, key-source locator, and signed
identity claim. It never contains the principal seed. The command prints:

- `ATRIB_KEY`: ephemeral run seed;
- `ATRIB_DELEGATION_CERT`: principal-to-run certificate;
- `ATRIB_IDENTITY_CLAIM`: principal-signed names and roles;
- `ATRIB_IDENTITY_PROFILE_PATH`: the reloadable local trust-view path;
- `ATRIB_REVOKED_KEYS`: the profile's accepted run-key revocations;
- `ATRIB_CONTEXT_ID`, `ATRIB_PRINCIPAL_KEY`, `ATRIB_WORKSPACE_ID`, and
  `ATRIB_AGENT_ID`.

Use `--publish` to make the signed principal claim discoverable through the
directory. Without it, the carried claim remains independently verifiable but
is not directory-discoverable. The current claim is self-attested. Its
signature proves that the principal key committed to the names and roles. It
does not prove a legal name, employment relationship, or organization control.

On Linux or Windows, pass an existing principal seed through `--key-file`.
That path supports profile recovery but does not create an operating-system
keystore.

### `identity show`

Inspect the named role chain and verify both the signed claim and the local key
source:

```bash
atrib-id identity show --profile support
```

The output separates claim-signature validity from local key availability and
key-to-principal matching. It also reports the active public run certificate
and the accepted revoked-run keys. Verifiers and protected executors should
reload the profile path rather than treating one environment snapshot as a
permanent revocation view.

### `keygen`

Generate a new Ed25519 keypair. Without `--keychain`, prints both seed and pubkey to stdout in env-var format (suitable for piping to `.env`). With `--keychain`, the seed is stored in macOS Keychain and only the pubkey is printed.

```bash
atrib-id keygen
# ATRIB_PRIVATE_KEY=<base64url-32-byte-seed>
# ATRIB_PUBLIC_KEY=<base64url-32-byte-pubkey>

atrib-id keygen --keychain --service atrib-creator-claude-code
# pubkey: <base64url-32-byte-pubkey>
# (seed stored in Keychain under service=atrib-creator-claude-code)
```

### `export-pubkey --keychain`

Read a seed from Keychain and print the derived public key only. Useful for confirming which identity a Keychain entry maps to.

```bash
atrib-id export-pubkey --keychain --service atrib-creator-claude-code
# pubkey: <base64url-32-byte-pubkey>
```

### `delegate`

Issue a [§1.11](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#111-delegation-certificates) delegation certificate for a new ephemeral run key. The command reads the principal key from the macOS Keychain service `atrib-creator` by default. Use `--service` to select another Keychain entry or `--key-file` when Keychain is unavailable.

The scope file uses the [§6.7](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#67-capability-declarations) capability-envelope fields. At least one constraint is required:

```json
{
  "tool_names": ["search", "read_file"],
  "event_types": ["https://atrib.dev/v1/types/tool_call"]
}
```

```bash
atrib-id delegate \
  --service atrib-creator-claude-code \
  --scope ./run-scope.json \
  --ttl 3600 \
  --context 4bf92f3577b34da6a3ce929d0e0e4736

# ATRIB_KEY=<base64url-32-byte-run-seed>
# ATRIB_DELEGATION_CERT=<base64url-certificate-json>
```

`--ttl` is measured in seconds from `--not-before` when supplied, or from the current time. The output is an env bundle for an orchestrator to inject into the delegated process. `ATRIB_KEY` is a secret. The certificate contains public keys, scope, and timestamps.

### `delete-key --keychain`

Remove a Keychain entry. Operator-confirmable destructive operation.

### `publish-claim --keychain`

Publish an `IdentityClaim` to the atrib directory (spec [§6.1](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#61-identity-claim-format)), optionally with a [§6.7](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#67-capability-declarations) capability envelope. The seed is read from Keychain, the claim is canonicalized + signed, and POST'd to `--directory URL` (defaults to `https://directory.atrib.dev/v6`).

```bash
atrib-id publish-claim --keychain \
  --service atrib-creator-claude-code \
  --display-name "My Agent" \
  --organization "My Org" \
  --email "ops@my-org.example.com" \
  --url "https://my-tool.example.com" \
  --tool-names search,fetch \
  --event-types tool_call \
  --max-amount-currency USD --max-amount-value 100 \
  --expires-at 2027-01-01T00:00:00Z
```

Capability envelope fields are optional; an empty envelope means "any tool, any event_type, no payment limits, no expiry."

`--emergency-keys CSV` lists public keys allowed to sign a `compromise` revocation of this key ([§1.9.2](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#192-signing-rules) rule 2). Register them before you need them: a verifier accepts an emergency revocation only when the key was in this claim in a directory state anchored before the revocation. Keep each emergency seed offline and apart from the key it protects.

### `revoke --keychain`

Revoke a key per spec [§1.9](https://github.com/creatornader/atrib/blob/main/atrib-spec.md#19-key-rotation-and-revocation) (key rotation and revocation). Emits a `key_revocation` record to the log endpoint, signed by the key being retired.

If the key was stolen and you no longer hold it, sign with an emergency key registered through `publish-claim --emergency-keys` and name the stolen key:

```bash
atrib-id revoke --key-file emergency.b64 --revoked-key <stolen pubkey> --reason compromise
```

The record carries `emergency_signed_by`. Verifiers accept it with the anchored directory state that listed the emergency key (`verifyEmergencyKeyRegistration` in `@atrib/verify`).

## macOS Keychain integration

Keychain support requires macOS (`security` binary). On other platforms the CLI exits with a clear error directing operators to the `--key-file` alternative used by the SDK packages.

Service naming convention (matches what `@atrib/mcp` and `@atrib/agent` look up):

- `atrib-creator-<agent>`: agent-scoped (e.g. `atrib-creator-claude-code`)
- `atrib-creator`: generic fallback

## Key handling

The private seed is a secret and stays on your machine. `publish-claim` and
`revoke` send only the signed claim or revocation record and the public key to
the directory and log; the seed itself is never transmitted. Prefer
`--keychain` (or the SDK `--key-file` path) so the seed is never written to a
shell history or an `.env` file. Bare `keygen` prints the seed to stdout for
piping; `delegate` prints the ephemeral run seed for process injection. Treat
both outputs as credentials and do not commit or log them.

## Install

```bash
npm install -g @atrib/cli   # installs the atrib-id command
# or use one-off:
npx @atrib/cli keygen --keychain
```

## License

Apache-2.0.

## Part of atrib

atrib is an open protocol for verifiable agent actions. Every action becomes a signed, chain-linked record that anyone can verify against a public Merkle log, with no operator to trust. This package is one entrypoint. See the [full package family](https://github.com/creatornader/atrib#packages) and the [protocol spec](https://github.com/creatornader/atrib/blob/main/atrib-spec.md).
