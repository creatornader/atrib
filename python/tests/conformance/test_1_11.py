# SPDX-License-Identifier: Apache-2.0
"""Conformance tests for spec/conformance/delegation-certificates (§1.11, D140, D197).

Port of ``packages/verify/test/conformance-delegation-certificates.test.ts``,
plus the byte-for-byte producer checks of ``packages/mcp/test/delegation.test.ts``
that use the corpus keys. Every case in the manifest runs. The corpus files
are fixtures and are never modified.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from atrib import (
    apply_revocation,
    build_revocation_registry,
    build_run_key_revocation_record,
    canonical_record,
    canonical_signing_input,
    check_cost_policy,
    delegation_cert_errors,
    delegation_cert_hash,
    delegation_cert_signature_verifies,
    delegation_cert_signing_input,
    evaluate_delegation,
    evaluate_revoker_authorization,
    issue_delegation_certificate,
    record_hash_hex,
    record_hash_ref,
    sign_record,
    verify_record,
    with_delegation_cert_hash,
)

SPEC = Path(__file__).resolve().parents[3] / "spec" / "conformance"
ROOT = SPEC / "delegation-certificates"
KEY_REVOCATION = "https://atrib.dev/v1/types/key_revocation"


def load(name: str) -> dict[str, Any]:
    case: dict[str, Any] = json.loads(
        (ROOT / "cases" / f"{name}.json").read_text(encoding="utf-8")
    )
    return case


def in_order(text: str, *keys: str) -> bool:
    positions = [text.index(f'"{key}":') for key in keys]
    return positions == sorted(positions)


CERT_CASES = {
    "cert-canonical-full",
    "cert-canonical-minimal",
    "cert-invalid-self",
    "cert-invalid-wrong-signer",
    "cert-invalid-type",
    "cert-invalid-record-shaped",
    "cert-malformed-run-key",
}
WALK_CASES = {
    "walk-valid",
    "walk-expired",
    "walk-scope-mismatch",
    "walk-scope-cost-policy",
    "walk-wrong-principal-signature",
    "walk-run-key-mismatch",
    "multi-producer-cert-bound-null",
}
REVOCATION_CASES = {"revocation-run-key", "revocation-cert-not-covering"}
OTHER_CASES = {
    "walk-ambiguous-principals",
    "walk-depth-limit",
    "depth0-identity",
    "genesis-field-canonical-form",
}


def test_every_case_in_the_manifest_runs() -> None:
    manifest = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
    assert {c["name"] for c in manifest["cases"]} == (
        CERT_CASES | WALK_CASES | REVOCATION_CASES | OTHER_CASES
    )


@pytest.mark.parametrize("name", sorted(CERT_CASES))
def test_certificate(name: str) -> None:
    case = load(name)
    cert, expected = case["input"]["certificate"], case["expected"]
    checked = 0
    if "canonical_signing_input_utf8" in expected:
        signing_input = delegation_cert_signing_input(cert).decode()
        assert signing_input == expected["canonical_signing_input_utf8"]
        if "optional_fields_in_canonical_form" in expected:
            optional = any(f'"{f}"' in signing_input for f in ("context_id", "not_before", "scope"))
            assert optional == expected["optional_fields_in_canonical_form"]
        checked += 1
    if "canonical_signed_form_utf8" in expected:
        signed_form = canonical_record(cert).decode()
        assert signed_form == expected["canonical_signed_form_utf8"]
        assert in_order(signed_form, *expected["jcs_field_order"])
    if "cert_hash" in expected:
        assert delegation_cert_hash(cert) == expected["cert_hash"]
        checked += 1
    if "differs_from_full_form_cert_hash" in expected:
        assert expected["cert_hash"] != expected["differs_from_full_form_cert_hash"]
    if "principal_signature_verifies" in expected:
        verifies = delegation_cert_signature_verifies(cert)
        assert verifies == expected["principal_signature_verifies"]
        checked += 1
    if "cert_valid" in expected:
        assert (delegation_cert_errors(cert) == []) == expected["cert_valid"]
    if "errors" in expected:
        assert delegation_cert_errors(cert) == expected["errors"]
        checked += 1
    assert checked > 0


@pytest.mark.parametrize("name", sorted(WALK_CASES))
def test_walk(name: str) -> None:
    case = load(name)
    given, expected = case["input"], case["expected"]
    record, genesis = given["record"], given.get("genesis_record")
    # The record's own signature is checked by the unchanged §1.4.3 procedure.
    assert verify_record(record) == expected["record_signature_valid"]
    assert record_hash_ref(record) == expected["record_hash"]
    assert evaluate_delegation(record, genesis, given["certificates"]) == expected["delegation"]


def test_expired_and_out_of_scope_certificates_leave_the_record_valid() -> None:
    expired = load("walk-expired")
    assert expired["input"]["record"]["timestamp"] > expired["input"]["certificates"][0]["not_after"]
    for name in ("walk-scope-mismatch", "walk-scope-cost-policy"):
        assert load(name)["expected"]["signal_not_block"] is True
        assert load(name)["expected"]["record_signature_valid"] is True


def test_cost_policy_usage_vectors() -> None:
    given = load("walk-scope-cost-policy")["input"]
    policy = given["certificates"][0]["scope"]["cost_policy"]
    assert given["usage_vectors"]
    for vector in given["usage_vectors"]:
        assert check_cost_policy(policy, vector["usage"]) == vector["expected"], vector["name"]


def test_run_key_mismatch_commits_to_a_certificate_for_another_key() -> None:
    given = load("walk-run-key-mismatch")["input"]
    cert = given["certificates"][0]
    assert cert["run_pubkey"] != given["record"]["creator_key"]
    assert given["record"]["delegation_cert_hash"] == delegation_cert_hash(cert)


def test_a_joining_producer_chains_to_another_producers_genesis() -> None:
    case = load("multi-producer-cert-bound-null")
    record, genesis = case["input"]["record"], case["input"]["genesis_record"]
    assert genesis["creator_key"] == case["expected"]["genesis_creator_key"]
    assert (genesis["creator_key"] == record["creator_key"]) == case["expected"][
        "genesis_signed_by_record_creator"
    ]
    assert record["chain_root"] == record_hash_ref(genesis)


def test_ambiguous_principals() -> None:
    case = load("walk-ambiguous-principals")
    given, expected = case["input"], case["expected"]
    outcome = evaluate_delegation(given["record"], given["genesis_record"], given["certificates"])
    assert outcome["depth"] == expected["depth"]
    assert outcome.get("delegation_ambiguous") == expected["delegation_ambiguous"]
    assert len(outcome["candidates"]) == expected["candidate_count"]


def test_depth_limit() -> None:
    case = load("walk-depth-limit")
    given, expected = case["input"], case["expected"]
    outcome = evaluate_delegation(given["record"], given["genesis_record"], given["certificates"])
    assert outcome["depth"] == expected["depth"]
    assert outcome["cert_valid"] == expected["cert_valid"]
    assert outcome["errors"] == expected["errors"]


def test_depth0_identity() -> None:
    case = load("depth0-identity")
    record, expected = case["input"]["record"], case["expected"]
    vectors = json.loads((SPEC / "1.4" / "signing-vectors.json").read_text(encoding="utf-8"))
    source = vectors["vectors"][case["input"]["source_vector_index"]]
    assert expected["byte_identical_to_1_4_vector"] is True
    assert record == {
        **source["input"]["record"],
        "signature": source["expected"]["signature_base64url"],
    }
    for name in ("canonical_signing_input", "signature_base64url", "record_hash_hex"):
        assert expected[name] == source["expected"][name]
    assert canonical_signing_input(record).decode() == expected["canonical_signing_input"]
    assert record["signature"] == expected["signature_base64url"]
    assert record_hash_hex(record) == expected["record_hash_hex"]
    assert verify_record(record) == expected["record_signature_valid"]
    assert evaluate_delegation(record, None, []) == expected["delegation"]


def test_genesis_field_canonical_form() -> None:
    case = load("genesis-field-canonical-form")
    given, expected = case["input"], case["expected"]
    with_field, without = given["record_with_field"], given["record_without_field"]
    with_input = canonical_signing_input(with_field).decode()
    without_input = canonical_signing_input(without).decode()
    assert with_input == expected["with_field_canonical_signing_input_utf8"]
    assert without_input == expected["without_field_canonical_signing_input_utf8"]
    assert in_order(
        with_input,
        expected["field_slots_after"],
        "delegation_cert_hash",
        expected["field_slots_before"],
    )
    # Absent, not null.
    assert "delegation_cert_hash" not in without_input
    assert "null" not in without_input
    assert (with_field["signature"] != without["signature"]) == expected["signatures_distinct"]
    assert record_hash_ref(with_field) == expected["with_field_record_hash"]
    assert record_hash_ref(without) == expected["without_field_record_hash"]
    assert (
        expected["with_field_record_hash"] != expected["without_field_record_hash"]
    ) == expected["record_hashes_distinct"]
    assert with_field["delegation_cert_hash"] == expected["delegation_cert_hash"]
    assert delegation_cert_hash(given["certificate"]) == expected["delegation_cert_hash"]
    assert verify_record(with_field)
    assert verify_record(without)


@pytest.mark.parametrize("name", sorted(REVOCATION_CASES))
def test_revocation(name: str) -> None:
    case = load(name)
    given, expected = case["input"], case["expected"]
    entries, certs = given["log_entries"], given["certificates"]
    revocations = [e for e in entries if e["record"]["event_type"] == KEY_REVOCATION]
    revocation = revocations[0]["record"]
    assert verify_record(revocation) == expected["revocation_signature_valid"]
    authorization = evaluate_revoker_authorization(revocation, certs)
    assert authorization["authorized"] == expected["revoker_authorized"]
    if "rejection_reason" in expected:
        assert authorization.get("reason") == expected["rejection_reason"]
    if "revoker_rule" in expected:
        assert authorization.get("rule") == expected["revoker_rule"]
    if "revocation_canonical_signing_input_utf8" in expected:
        signing_input = canonical_signing_input(revocation).decode()
        assert signing_input == expected["revocation_canonical_signing_input_utf8"]
        assert in_order(
            signing_input,
            expected["field_slots_after"],
            "delegation_cert_hash",
            expected["field_slots_before"],
        )
    for index, record_hash in expected.get("record_hashes", {}).items():
        entry = next(e for e in entries if e["log_index"] == int(index))
        assert record_hash_ref(entry["record"]) == record_hash

    # Only authorized revocations enter the registry; then §1.9.3 applies.
    registry = build_revocation_registry(
        {**e["record"], "log_index": e["log_index"]}
        for e in revocations
        if evaluate_revoker_authorization(e["record"], certs)["authorized"]
    )
    states = {
        str(e["log_index"]): apply_revocation(
            e["record"]["creator_key"], e["log_index"], "signature_valid", registry
        )
        for e in entries
    }
    assert expected["verification_states"]
    for index, state in expected["verification_states"].items():
        assert states[index] == state, index


# ── The producer reproduces the corpus bytes ─────────────────────────


# The corpus generator's seeds.
PRINCIPAL_SEED = bytes([0x01]) * 32
RUN_SEED = bytes([0x02]) * 32


@pytest.mark.parametrize("name", ["cert-canonical-full", "cert-canonical-minimal"])
def test_issuing_reproduces_the_corpus_certificate(name: str) -> None:
    case = load(name)
    cert = case["input"]["certificate"]
    options = {
        key: value
        for key, value in cert.items()
        if key not in ("cert_type", "principal_key", "signature")
    }
    issued = issue_delegation_certificate(PRINCIPAL_SEED, **options)
    # Whole-object equality: absent options are omitted, not null.
    assert issued == cert
    assert delegation_cert_hash(issued) == case["expected"]["cert_hash"]
    assert delegation_cert_errors(issued) == []


def test_stamping_then_signing_reproduces_the_corpus_genesis(
    capsys: pytest.CaptureFixture[str],
) -> None:
    case = load("genesis-field-canonical-form")
    given = case["input"]
    unsigned = {**given["record_without_field"], "signature": ""}
    signed = sign_record(with_delegation_cert_hash(unsigned, given["certificate"]), RUN_SEED)
    assert signed == given["record_with_field"]
    assert record_hash_ref(signed) == case["expected"]["with_field_record_hash"]
    assert capsys.readouterr().err == ""


def test_building_a_revocation_reproduces_the_corpus_record() -> None:
    case = load("revocation-run-key")
    corpus = next(
        e["record"]
        for e in case["input"]["log_entries"]
        if e["record"]["event_type"] == KEY_REVOCATION
    )
    built = build_run_key_revocation_record(
        PRINCIPAL_SEED,
        certificate=case["input"]["certificates"][0],
        context_id=corpus["context_id"],
        revocation_reason="compromise",
        content_id=corpus["content_id"],
        timestamp=corpus["timestamp"],
    )
    assert built == corpus
    assert record_hash_ref(built) == case["expected"]["record_hashes"]["2"]
