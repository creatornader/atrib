# SPDX-License-Identifier: Apache-2.0
"""§1.9.2 revoker-authorization corpus (spec/conformance/1.9), rules 1 and 2.

The Python package has no AKD verifier, so rule 2's lookup-proof check is
injected. Here it is ``verifyLookupProofValue`` from the built
``@atrib/directory``, run through node, so these cases check the Python
evidence handling against real AKD proofs. Everything else (anchor
signature, log inclusion, ordering, claim binding and signature) is Python.
"""

from __future__ import annotations

import base64
import json
import shutil
import subprocess
from pathlib import Path
from typing import Any

import pytest

import atrib
from atrib.delegation import EmergencyRevokerContext
from atrib.emergency_key import EmergencyKeyTrust, VerifiedLookup
from atrib.verify.witness import TrustedCheckpointKey

REPO_ROOT = Path(__file__).resolve().parents[3]
CORPUS = REPO_ROOT / "spec" / "conformance" / "1.9" / "cases"
DIRECTORY_DIST = REPO_ROOT / "packages" / "directory" / "dist" / "index.js"

_NODE_VERIFY = """
const { verifyLookupProofValue } = await import(process.argv[1])
const input = JSON.parse(process.argv[2])
const b = (s) => new Uint8Array(Buffer.from(s, 'base64'))
let out = null
try {
  const r = verifyLookupProofValue({
    vrfPublicKey: b(input.vrf), rootHash: b(input.root), currentEpoch: input.epoch,
    label: input.label, proof: b(input.proof),
  })
  if (r) out = { value: Buffer.from(r.value).toString('base64'), version: r.version, epoch: r.epoch }
} catch {}
process.stdout.write(JSON.stringify(out))
"""


def _cases() -> list[dict[str, Any]]:
    cases = []
    for path in sorted(CORPUS.glob("*.json")):
        case = json.loads(path.read_text(encoding="utf-8"))
        if case.get("kind") == "revoker_authorization":
            cases.append(case)
    return cases


CASES = _cases()


@pytest.fixture(scope="module")
def node() -> str:
    found = shutil.which("node")
    if found is None:
        pytest.skip("node not available on PATH")
    if not DIRECTORY_DIST.is_file():
        pytest.skip("packages/directory/dist missing; build @atrib/directory first")
    return found


def _node_verifier(node: str) -> Any:
    def verify(vrf: bytes, root: bytes, epoch: int, label: str, proof: bytes) -> VerifiedLookup | None:
        enc = lambda b: base64.b64encode(b).decode("ascii")  # noqa: E731
        payload = {"vrf": enc(vrf), "root": enc(root), "epoch": epoch, "label": label, "proof": enc(proof)}
        proc = subprocess.run(
            [node, "--input-type=module", "-e", _NODE_VERIFY, str(DIRECTORY_DIST.as_uri()), json.dumps(payload)],
            capture_output=True,
            text=True,
            timeout=60,
            check=True,
        )
        result = json.loads(proc.stdout)
        if result is None:
            return None
        return {"value": base64.b64decode(result["value"]), "version": result["version"]}

    return verify


def test_corpus_has_revoker_authorization_cases() -> None:
    assert len(CASES) == 10


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_revoker_authorization(node: str, case: dict[str, Any]) -> None:
    inputs = case["input"]
    trust_in = inputs["trust"]
    trust = EmergencyKeyTrust(
        directory_operator_key=trust_in["directory_operator_key"],
        directory_origin=trust_in["directory_origin"],
        log_checkpoint_key=TrustedCheckpointKey(
            trust_in["log_checkpoint_key"]["name"],
            trust_in["log_checkpoint_key"]["public_key_b64u"],
        ),
        directory_vrf_public_key=atrib.base64url_decode(trust_in["directory_vrf_public_key_b64u"]),
        verify_lookup_proof_value=_node_verifier(node),
    )
    revocation = inputs["revocation"]
    assert atrib.verify_record(revocation)
    result = atrib.evaluate_revoker_authorization(
        revocation,
        [],
        [],
        EmergencyRevokerContext(
            revocation_log_index=inputs["revocation_log_index"],
            evidence=inputs.get("emergency_registration"),
            trust=trust,
        ),
    )
    assert dict(result) == case["expected"]
