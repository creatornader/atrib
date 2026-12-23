# SPDX-License-Identifier: Apache-2.0
"""Verifier conformance over the shared corpora: spec/conformance/1.2.6,
1.7.6, 6.7, 8.2, 8.3 and the Merkle cases of session-checkpoint.

Python mirror of the matching ``packages/verify/test/conformance-*.test.ts``
files. Every case each manifest lists is run. Corpus files are never edited.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from atrib import canonical_record, canonical_signing_input, record_hash_hex
from atrib.verify import (
    compute_root,
    is_trusted_cross_attested,
    verify_consistency,
    verify_record,
)

CORPUS = Path(__file__).resolve().parents[3] / "spec" / "conformance"


def _cases(spec: str) -> list[str]:
    manifest = json.loads((CORPUS / spec / "manifest.json").read_text())
    return [entry["name"] for entry in manifest["cases"]]


def _load(spec: str, name: str) -> Any:
    return json.loads((CORPUS / spec / "cases" / f"{name}.json").read_text())


@pytest.mark.parametrize("name", _cases("1.7.6"))
def test_1_7_6_cross_attestation(name: str) -> None:
    case = _load("1.7.6", name)
    record, expected = case["input"]["record"], case["expected"]
    result = verify_record(
        record, trusted_creator_keys=case["input"].get("trusted_creator_keys")
    )
    assert record_hash_hex(record) == expected["record_hash_hex"]
    assert result["cross_attestation"] == expected["cross_attestation"]
    if "verifier_signature_ok" in expected:
        assert result["signatureOk"] is expected["verifier_signature_ok"]
    assert result["valid"] is result["signatureOk"]
    assert is_trusted_cross_attested(result["cross_attestation"]) is (
        expected["cross_attestation"].get("signers_trusted", 0) >= 2
    )
    if name == "creator-signer-missing":
        assert result["warnings"] == ["creator signer verification failed"]
        assert not result["valid"]


@pytest.mark.parametrize("name", _cases("6.7"))
def test_6_7_capability_check(name: str) -> None:
    case = _load("6.7", name)
    record, expected = case["input"]["record"], case["expected"]
    result = verify_record(record, identity_claim=case["input"]["identity_claim"])
    assert record_hash_hex(record) == expected["record_hash_hex"]
    assert result["capability_check"] == expected["capability_check"]
    assert result["signatureOk"] is expected["verifier_signature_ok"]
    assert result["valid"]


@pytest.mark.parametrize("name", _cases("8.2"))
def test_8_2_tool_name_form(name: str) -> None:
    case = _load("8.2", name)
    record, expected = case["input"]["record"], case["expected"]
    result = verify_record(record)
    signing_input = canonical_signing_input(record).decode()
    assert signing_input == expected["canonical_signing_input_utf8"]
    assert ('"tool_name"' in signing_input) is expected["tool_name_in_canonical_form"]
    assert record_hash_hex(record) == expected["record_hash_hex"]
    assert result["signatureOk"] is expected["verifier_signature_ok"]
    assert result["posture"]["tool_name_form"] == expected["tool_name_form"]


@pytest.mark.parametrize("name", _cases("8.3"))
def test_8_3_commitment_form(name: str) -> None:
    case = _load("8.3", name)
    record, expected = case["input"]["record"], case["expected"]
    result = verify_record(record)
    signing_input = canonical_signing_input(record).decode()
    assert signing_input == expected["canonical_signing_input_utf8"]
    for field in ("args_salt", "result_salt"):
        assert (f'"{field}"' in signing_input) is expected[f"{field}_in_canonical_form"]
    assert record_hash_hex(record) == expected["record_hash_hex"]
    assert result["signatureOk"] is expected["verifier_signature_ok"]
    for field in ("args_commitment_form", "result_commitment_form"):
        assert result["posture"][field] == expected[field]  # type: ignore[literal-required]


@pytest.mark.parametrize("name", _cases("1.2.6"))
def test_1_2_6_verify_record(name: str) -> None:
    case = _load("1.2.6", name)
    given, expected = case["input"], case["expected"]
    if name == "upstream-derivation":
        result = verify_record(
            given["downstream_record"], upstream_candidate=given["upstream_record"]
        )
        assert result["signatureOk"] is expected["downstream_signature_verifies"]
        assert result["provenance"] == {
            "token": expected["derived_provenance_token"],
            "upstream_record_hash": expected["upstream_full_record_hash"],
            "upstream_resolved": True,
        }
        return
    result = verify_record(given["record"])
    assert result["signatureOk"] is expected.get("verifier_signature_ok", True)
    assert ("provenance" in result) is ("provenance_token" in given["record"])
    assert canonical_record(given["record"])


def _hash(ref: str) -> bytes:
    return bytes.fromhex(ref.removeprefix("sha256:"))


@pytest.mark.parametrize("name", ["consistency-valid-extension", "consistency-proof-invalid"])
def test_session_checkpoint_consistency_proof(name: str) -> None:
    case = _load("session-checkpoint", name)
    first = case["input"]["first_checkpoint"]["checkpoint"]
    second = case["input"]["second_checkpoint"]["checkpoint"]
    proof = [bytes.fromhex(item) for item in case["input"]["consistency_proof_hex"]]
    ok = verify_consistency(
        first["tree_size"],
        second["tree_size"],
        _hash(first["session_root"]),
        _hash(second["session_root"]),
        proof,
    )
    assert ok is case["expected"]["consistency_proof_verifies"]


@pytest.mark.parametrize("name", ["tree-1-leaf", "tree-2-leaves", "tree-5-leaves"])
def test_session_checkpoint_tree_roots(name: str) -> None:
    case = _load("session-checkpoint", name)
    root = compute_root([_hash(leaf) for leaf in case["input"]["leaves"]])
    assert root.hex() == case["expected"]["session_root_hex"]
