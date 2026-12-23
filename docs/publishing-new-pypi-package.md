# Publishing a new PyPI package

Use this runsheet when adding a new public Python distribution to this repo
(today: `atrib` in [`python/`](../python/README.md)). It is the PyPI sibling
of [`publishing-new-npm-package.md`](publishing-new-npm-package.md): the same
philosophy (first publish is manual and creates the project, later releases
run through CI trusted publishing) with the PyPI-specific mechanics spelled
out.

This runsheet has been executed once: the `atrib` distribution was seeded on
PyPI and has had releases since (see [Release history](#release-history)). The steps below remain the template for any
future PyPI distribution; the gate still applies: do not publish until the
conformance suites, the cross-implementation determinism harness, and this
runsheet's preflight all pass.

## Required distribution shape

Every new public distribution must have, in `pyproject.toml`:

- `name`, `version`, `description`, `readme`, `license`, `authors`,
  `requires-python`, and `classifiers` (including `Typing :: Typed`).
- `project.urls` with `Homepage = https://atrib.dev` and
  `Repository = https://github.com/creatornader/atrib`.
- A src layout (`src/<package>/`) with a `py.typed` marker so type checkers
  consume the inline annotations.
- Pinned-minimum dependencies only for what the record layer genuinely needs
  (`cryptography`, `rfc8785`, `typing_extensions`); no framework
  dependencies, mirroring the npm rule that `@atrib/agent` peers stay out of
  core packages.
- A README with install, quick start, the byte-identity guarantee, the
  degradation contract notes, and the local verification commands.
- `mypy` strict configuration and a pytest suite that consumes the
  `spec/conformance/` corpora unmodified.

Version numbers track the package's own semver; they do NOT need to match any
`@atrib/*` npm version. Cross-implementation compatibility is asserted by the
conformance corpora, not by version-lockstep.

## Local preflight

```bash
python3 -m venv .venv && . .venv/bin/activate
pip install -e "python/[dev]"
python -m pytest python/tests -q
(cd python && python -m mypy)
pnpm doc-sync
```

The cross-implementation determinism harness
(`python/tests/cross_impl/`) requires the TypeScript SDK to be built first:

```bash
pnpm --filter @atrib/sdk build
```

Inspect the artifacts PyPI will receive:

```bash
pip install build twine
python -m build python/            # produces dist/*.whl and dist/*.tar.gz
python -m twine check python/dist/*
tar -tzf python/dist/atrib-*.tar.gz
unzip -l python/dist/atrib-*.whl   # confirm py.typed and no test/ leakage
```

Install the wheel in a fresh venv and import the public API:

```bash
python3 -m venv /tmp/atrib-wheel-check && . /tmp/atrib-wheel-check/bin/activate
pip install python/dist/atrib-*.whl
python -c "import atrib; print(atrib.__version__, atrib.genesis_chain_root('a'*32))"
```

## First publish (manual, creates the project)

PyPI trusted publishing can be pre-configured for a project that does not
exist yet ("pending publisher"), which is the preferred path:

1. On PyPI, add a **pending publisher** for the project name under the
   publishing account: repository `creatornader/atrib`, workflow
   `release-pypi.yml`, environment `pypi`.
2. If a pending publisher is not used, do a one-time manual upload instead:
   `python -m twine upload python/dist/*` with a project-scoped API token,
   then immediately configure the trusted publisher and revoke the token.
3. Verify the project page renders the README, the license is correct, and
   `pip install atrib` resolves in a clean venv.

## Later releases (CI, trusted publishing)

Later releases go through
[`.github/workflows/release-pypi.yml`](../.github/workflows/release-pypi.yml),
which runs on every push to main and publishes only when PyPI does not have
that version yet (PyPI answering 404 for it; any answer other than 404 or
200 fails the run). A run whose `python/` no longer matches main's publishes
nothing, so a re-run of an older run cannot release an older tree; the run
for the newer push releases it. A squash commit carrying `[skip ci]`
starts no run, so its release waits for the next push or a dispatch. It uses `pypa/gh-action-pypi-publish` with
OIDC (no long-lived tokens), gates on the same preflight (pytest + mypy +
cross-impl harness + doc-sync + a version-consistency check), and mirrors
`release.yml`'s posture (build once, publish the exact artifacts that were
tested; the publish job binds to the `pypi` environment). Changesets does
not manage Python versions, so a release is a commit that bumps
`project.version` and `atrib.__version__` together; merging it to main
publishes it, the way `release.yml` publishes the npm packages. A dispatch
from main runs the same check, which retries a release whose run failed and
does nothing for a version PyPI already has; a dispatch from another branch
fails. One release run goes at a time.

Trusted publishing checks the repository, workflow and environment, not
the branch, so the `pypi` environment's deployment branches should be
limited to `main`; then a copy of this workflow on another branch cannot
publish. If that environment requires a reviewer, merging a bump publishes
once the reviewer approves the run.

`python-sdk.yml`'s `pypi-drift` job ([`scripts/check-pypi-drift.mjs`](../scripts/check-pypi-drift.mjs))
keeps the two honest. It fails a change to any file under `python/src`, or
to `pyproject.toml` apart from its version line, while `pyproject.toml`
still names a version PyPI already has, so the package can never drift under
a released number again, as it did under 0.2.0 from July to December 2026.
On main (a push, or its weekly scheduled run) it warns when a bumped version
is still missing from PyPI two days later, which means the release run
failed, never started, or waits for an approval. It skips itself when PyPI
cannot be reached within 30 seconds, and for a version that is not plain
`X.Y.Z`.

## Release history

- **0.5.0**: a `compromise` revocation signed by a pre-registered emergency
  key ([§1.9.2](../atrib-spec.md#192-signing-rules) rule 2,
  [D199](../DECISIONS.md#d199-directory-proofs-at-an-anchored-epoch-absence-proofs-and-emergency-key-registration))
  counts when it comes with the anchored directory state that registered the
  key. The caller passes the lookup-proof check, since the package has no AKD
  verifier. Without the evidence such a revocation is still not authorized.
- **0.4.2**: a process that exits while a background thread prints an atrib
  warning no longer aborts with `_enter_buffered_busy`. Exit waits up to two
  seconds for that warning and drops later ones from background threads. An
  error raised by the host's stderr no longer reaches the caller.
- **0.4.1**: verification matches the fixes in `@atrib/mcp` and
  `@atrib/verify`. A key or signature in a record, signer entry or
  delegation certificate must be in canonical base64url. A revocation whose
  `revoked_key` is spelled another way now applies everywhere. A good creator
  signature behind broken entries for the same key counts, up to eight
  entries. A handoff checkpoint passes when any of its signature lines, up
  to 100, is from the pinned log key.
- **0.4.0**: the durable submission outbox
  ([D191](../DECISIONS.md#d191-a-durable-outbox-carries-unconfirmed-records-across-processes)), on by default beside the write
  mirror; the daemon-free `state` and `verify` recall shapes; the core
  verifier (`atrib.verify`); source-bound evidence
  ([§1.12](../atrib-spec.md#112-source-bound-evidence-statements)); and delegation, person and machine statements
  ([D193](../DECISIONS.md#d193-person-and-machine-statements-name-the-key-behind-a-delegation-principal) to
  [D197](../DECISIONS.md#d197-a-machine-key-holder-answers-typed-operations-on-its-own-socket)). Verification is stricter: it refuses
  small-order public keys, and `base64url_decode` refuses characters it used
  to skip. Padded seeds in `ATRIB_PRIVATE_KEY` and key files still work.
- **0.3.0** (December 2026, the first release published on merge): the signer socket client
  (`atrib.signer_socket`, [D190](../DECISIONS.md#d190-a-local-signer-socket-is-a-final-key-source)), which `resolve_key` prefers when
  `ATRIB_SIGNER_SOCK` is set, so a producer can sign without holding the
  seed. Admission validation now matches record verification: a five-minute
  future-skew window instead of ten, `content_id` required only for
  `tool_call`, `transaction`, `directory_anchor` and `session_checkpoint`,
  and a transaction may carry the creator's signature in `signers` alone.
- **0.2.0** (July 29, 2026) and **0.1.0, 0.1.1**: earlier releases.

## Naming

`atrib` is the canonical distribution name; `atrib-sdk` is the documented
fallback if the canonical name is ever unavailable. The import package is
always `atrib` either way.

## Doc-sync duties

A new Python distribution touches: `CLAUDE.md` (the Monorepo section's non-workspace
note), `docs/repository-map.md` (tree entry and Workspace packages note), `README.md` (packages table
mention), and this runsheet's assumptions. Run `pnpm doc-sync` and fix
whatever fires in the same commit.
