# SPDX-License-Identifier: Apache-2.0
"""Delegation certificates: the behavior the corpus does not pin.

Port of ``packages/verify/test/delegation.test.ts`` and the parts of
``packages/mcp/test/delegation.test.ts`` that are not corpus bytes.
"""

from __future__ import annotations

import json
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest

from atrib import (
    apply_revocation,
    base64url_decode,
    base64url_encode,
    build_revocation_registry,
    build_run_key_revocation_record,
    canonical_signing_input,
    check_cost_policy,
    check_delegation_scope,
    compute_content_id,
    delegation_cert_errors,
    delegation_cert_hash,
    delegation_cert_signature_verifies,
    evaluate_delegation,
    evaluate_revoker_authorization,
    genesis_chain_root,
    get_public_key,
    issue_delegation_certificate,
    resolve_delegation_revocations,
    sign_record,
    with_delegation_cert_hash,
)
from atrib.canon import jcs
from atrib.delegation import EmergencyRevokerContext
from atrib.emergency_key import EmergencyKeyTrust, VerifiedLookup, verify_emergency_key_registration
from atrib.verify.witness import TrustedCheckpointKey

T0 = 1_767_225_600_000
HOUR = 3_600_000
CTX = "c9" * 16
P1_SEED, P2_SEED = bytes([0x11]) * 32, bytes([0x12]) * 32
R1_SEED, R2_SEED = bytes([0x21]) * 32, bytes([0x22]) * 32
ROGUE_SEED = bytes([0x2F]) * 32
KEY_REVOCATION = "https://atrib.dev/v1/types/key_revocation"


def pub(seed: bytes) -> str:
    return base64url_encode(get_public_key(seed))


P1, P2, R1, R2 = pub(P1_SEED), pub(P2_SEED), pub(R1_SEED), pub(R2_SEED)


def cert(seed: bytes, run_pubkey: str, **options: Any) -> dict[str, Any]:
    return dict(
        issue_delegation_certificate(
            seed, run_pubkey=run_pubkey, **{"not_after": T0 + HOUR, **options}
        )
    )


def resign(certificate: dict[str, Any], seed: bytes, **changes: Any) -> dict[str, Any]:
    """The certificate with members changed, signed again by ``seed``."""
    signed: dict[str, Any] = dict(sign_record({**certificate, **changes}, seed))
    return signed


def run_record(creator_key: str, timestamp: int = T0 + 1_000, **extra: Any) -> dict[str, Any]:
    return {
        "spec_version": "atrib/1.0",
        "content_id": "sha256:" + "aa" * 32,
        "creator_key": creator_key,
        "chain_root": genesis_chain_root(CTX),
        "event_type": "https://atrib.dev/v1/types/tool_call",
        "context_id": CTX,
        "timestamp": timestamp,
        "tool_name": "search",
        "signature": "",
        **extra,
    }


DEPTH0 = evaluate_delegation(run_record(R1), None, [])


# ── Malformed certificates ───────────────────────────────────────────


@pytest.mark.parametrize(
    ("principal", "run", "errors"),
    [
        ("definitely-not-32-bytes", R1, ["principal_key_malformed"]),
        (P1, "@@@not-base64url@@@", ["run_pubkey_malformed"]),
        # A valid key with one character outside the alphabet is not that key.
        (P1, R1[:5] + "!" + R1[5:], ["run_pubkey_malformed"]),
        ("", "AAAAAAAAAAA", ["principal_key_malformed", "run_pubkey_malformed"]),
    ],
)
def test_malformed_keys_are_flagged(principal: str, run: str, errors: list[str]) -> None:
    bad = {**cert(P1_SEED, R1), "principal_key": principal, "run_pubkey": run}
    assert delegation_cert_errors(bad) == errors
    outcome = evaluate_delegation(run_record(run), None, [bad])
    assert outcome == {
        **DEPTH0,
        "cert_hash": delegation_cert_hash(bad),
        "cert_valid": False,
        "errors": errors,
    }


@pytest.mark.parametrize("signature", ["!!!not base64url!!!", "A" * 86, "", None, 7])
def test_a_garbage_signature_is_an_error_not_an_exception(signature: object) -> None:
    bad = {**cert(P1_SEED, R1), "signature": signature}
    assert delegation_cert_signature_verifies(bad) is False
    assert delegation_cert_errors(bad) == ["principal_signature_invalid"]


def test_a_signature_with_an_ignored_character_does_not_verify() -> None:
    good = cert(P1_SEED, R1)
    assert delegation_cert_errors(good) == []
    assert delegation_cert_errors({**good, "signature": good["signature"] + "!"}) == [
        "principal_signature_invalid"
    ]


@pytest.mark.parametrize("member", ["not_after", "principal_key", "run_pubkey", "signature"])
def test_a_missing_member_is_a_shape_error(member: str) -> None:
    bad = cert(P1_SEED, R1)
    del bad[member]
    assert delegation_cert_errors(bad) == ["cert_fields_invalid"]


@pytest.mark.parametrize("value", [None, [], "cert", 3])
def test_a_certificate_that_is_not_an_object_is_a_shape_error(value: object) -> None:
    assert delegation_cert_errors(value) == ["cert_fields_invalid"]


# ── Ambiguity, depth, window ─────────────────────────────────────────


def test_overlapping_certificates_from_two_principals_are_both_surfaced() -> None:
    a = cert(P1_SEED, R1, context_id=CTX, not_before=T0, scope={"tool_names": ["search"]})
    b = cert(P2_SEED, R1, not_after=T0 + 2 * HOUR, not_before=T0 + HOUR // 2)
    outcome = evaluate_delegation(run_record(R1, T0 + HOUR // 2 + 1_000), None, [a, b])
    assert outcome["delegation_ambiguous"] is True
    assert outcome["depth"] == 0
    assert outcome["principal_key"] is None
    assert outcome["errors"] == []
    first, second = outcome["candidates"]
    assert (first["principal_key"], second["principal_key"]) == (P1, P2)
    assert first["context_bound"] is True
    assert first["scope_check"] is not None and first["scope_check"]["in_scope"] is True
    assert second["context_bound"] is None
    assert second["scope_check"] is None


@pytest.mark.parametrize("renewing_seed", [P1_SEED, P2_SEED])
def test_the_certificate_whose_window_covers_the_record_is_chosen(renewing_seed: bytes) -> None:
    early = cert(P1_SEED, R1, not_before=T0)
    late = cert(renewing_seed, R1, not_after=T0 + 4 * HOUR, not_before=T0 + 2 * HOUR)
    outcome = evaluate_delegation(run_record(R1, T0 + 3 * HOUR), None, [early, late])
    assert "delegation_ambiguous" not in outcome
    assert outcome["depth"] == 1
    assert outcome["principal_key"] == pub(renewing_seed)
    assert outcome["cert_hash"] == delegation_cert_hash(late)
    assert outcome["in_window"] is True


def test_a_second_hop_is_rejected_but_the_first_still_resolves() -> None:
    a, b = cert(P1_SEED, R1), cert(R1_SEED, R2)
    assert evaluate_delegation(run_record(R2), None, [a, b]) == {
        **DEPTH0,
        "cert_hash": delegation_cert_hash(b),
        "cert_valid": False,
        "errors": ["delegation_depth_exceeded"],
    }
    assert evaluate_delegation(run_record(R1), None, [a, b])["principal_key"] == P1


def test_a_forged_certificate_over_the_principal_does_not_demote_it() -> None:
    forged = resign(cert(P2_SEED, P1), ROGUE_SEED)
    outcome = evaluate_delegation(run_record(R1), None, [cert(P1_SEED, R1), forged])
    assert outcome["depth"] == 1
    assert outcome["errors"] == []


def test_verifier_time_decides_expiry_and_signer_time_is_labelled() -> None:
    certs = [cert(P1_SEED, R1, context_id=CTX, not_before=T0)]
    claimed = evaluate_delegation(run_record(R1), None, certs)
    assert (claimed["in_window"], claimed["time_basis"], claimed["time_trusted"]) == (
        True,
        "record_timestamp_claim",
        False,
    )
    trusted = evaluate_delegation(run_record(R1), None, certs, trusted_time_ms=T0 + 2 * HOUR)
    assert (trusted["in_window"], trusted["time_basis"], trusted["time_trusted"]) == (
        False,
        "trusted_verifier_time",
        True,
    )
    for bad in (-1, 1.5, float("nan")):
        outcome = evaluate_delegation(run_record(R1), None, certs, trusted_time_ms=bad)
        assert (outcome["time_basis"], outcome["time_trusted"]) == ("invalid_trusted_time", False)


def test_only_the_signers_own_genesis_commitment_reports_unresolved() -> None:
    ref = "sha256:" + "ab" * 32
    other = run_record(P2, T0, delegation_cert_hash=ref)
    assert evaluate_delegation(run_record(R1), other, []) == DEPTH0
    own = run_record(R1, T0, delegation_cert_hash=ref)
    assert evaluate_delegation(own, own, []) == {**DEPTH0, "delegation_unresolved": True}


def test_the_walk_never_raises() -> None:
    record = run_record(R1)
    hostile: list[Any] = [
        {"cert_type": 1, "not_after": "soon", "principal_key": 7, "run_pubkey": R1, "signature": None},
        {"run_pubkey": R1},
    ]
    outcome = evaluate_delegation(record, record, hostile)
    assert (outcome["depth"], outcome["cert_valid"]) == (0, False)
    assert evaluate_delegation(record, record, [*hostile, None]) == DEPTH0  # type: ignore[list-item]


def test_a_scope_with_no_fields_is_checked_and_a_window_that_is_no_number_is_closed() -> None:
    odd = resign(cert(P1_SEED, R1), P1_SEED, scope={}, not_after="soon")
    outcome = evaluate_delegation(run_record(R1), None, [odd])
    assert outcome["in_window"] is False
    assert outcome["scope_check"] is not None
    assert outcome["scope_check"]["in_scope"] is True


# ── Revocation ───────────────────────────────────────────────────────


@pytest.mark.parametrize(("keys", "revoked"), [({R1}, True), ({P1}, True), ({P2}, False)])
def test_revoked_keys_name_the_run_key_or_the_principal(keys: set[str], revoked: bool) -> None:
    outcome = evaluate_delegation(run_record(R1), None, [cert(P1_SEED, R1)], revoked_keys=keys)
    assert outcome["revoked"] is revoked


def test_a_key_may_retire_itself_and_a_stranger_may_not() -> None:
    revocation = {"event_type": KEY_REVOCATION, "revoked_key": R1, "revocation_reason": "retirement"}
    assert evaluate_revoker_authorization(run_record(R1, **revocation), []) == {
        "authorized": True,
        "rule": "retired_key",
    }
    assert evaluate_revoker_authorization(run_record(P1, **revocation), []) == {
        "authorized": False,
        "reason": "no_authorization_path",
    }


def test_the_revoked_set_comes_only_from_signed_authorized_effective_evidence() -> None:
    certificate = cert(P1_SEED, R1)
    signed = build_run_key_revocation_record(
        P1_SEED,
        certificate=certificate,  # type: ignore[arg-type]
        context_id=CTX,
        revocation_reason="retirement",
        content_id=compute_content_id("atrib://identity", "rotate_run"),
        timestamp=T0 + 1_000,
    )
    before = resolve_delegation_revocations(
        [{"record": signed, "log_index": 12}], [certificate], at_log_index=11
    )
    assert before["revoked_keys"] == frozenset()
    assert before["rejected"][0]["reason"] == "not_effective_yet"
    bad_target = resolve_delegation_revocations(
        [{"record": signed, "log_index": 12}], [certificate], at_log_index=float("nan")
    )
    assert bad_target["rejected"][0]["reason"] == "invalid_target_log_index"

    current = resolve_delegation_revocations(
        [
            {"record": signed, "log_index": 12},
            {"record": {**signed, "revoked_key": R2}, "log_index": 13},
            {"record": signed, "log_index": -1},
        ],
        [certificate],
    )
    assert current["revoked_keys"] == {R1}
    assert current["accepted"] == [
        {
            "log_index": 12,
            "revoked_key": R1,
            "revocation_reason": "retirement",
            "rule": "principal_via_delegation_certificate",
        }
    ]
    assert [r["reason"] for r in current["rejected"]] == [
        "invalid_record_signature",
        "invalid_log_index",
    ]


def test_the_earliest_revocation_of_a_key_wins_and_keeps_its_own_state() -> None:
    def entry(index: object, reason: str = "retirement") -> dict[str, object]:
        return {
            "event_type": "key_revocation",
            "revoked_key": R1,
            "log_index": index,
            "revocation_reason": reason,
        }

    registry = build_revocation_registry(
        [entry(9), entry(5), entry(None), entry(True), entry(2, "whim"), {"event_type": "x"}]
    )
    assert registry[R1]["log_index"] == 5
    states = [apply_revocation(R1, i, "signature_valid", registry) for i in (4, 5, 6)]
    assert states == ["signature_valid", "signature_valid", "revoked_after_revocation"]
    assert apply_revocation(R2, 6, "signature_valid", registry) == "signature_valid"


# ── Scope ────────────────────────────────────────────────────────────


def test_missing_scope_facts_are_unverifiable_not_passed() -> None:
    record = run_record(R1)
    scope = {
        "tool_names": ["search"],
        "event_types": ["https://atrib.dev/v1/types/tool_call"],
        "max_amount": {"currency": "USD", "value": 1},
        "counterparties": ["merchant.example"],
        "expires_at": T0,
        "cost_policy": {"model_tiers": ["economy"], "max_tokens": 1},
    }
    assert check_delegation_scope(record, scope) == {
        "in_scope": True,
        "fully_evaluated": False,
        "attenuation_ok": None,
        "mismatches": [],
        "unverifiable": [
            "max_amount",
            "counterparties",
            "expires_at",
            "cost_policy.model_tiers",
            "cost_policy.max_tokens",
        ],
    }
    del record["tool_name"]
    assert check_delegation_scope(record, {"tool_names": ["other"]})["unverifiable"] == [
        "tool_names"
    ]


def test_supplied_scope_facts_are_evaluated() -> None:
    scope = {
        "max_amount": {"currency": "USD", "value": 10},
        "counterparties": ["merchant.example"],
        "expires_at": T0 + HOUR,
        "cost_policy": {"model_tiers": ["economy"], "max_tokens": 100},
    }
    inside = {
        "amount": {"currency": "USD", "value": 9},
        "counterparty_keys": ["merchant.example"],
        "trusted_time_ms": T0,
        "model_tier": "economy",
        "tokens_spent": 99,
    }
    check = check_delegation_scope(run_record(R1), scope, inside)
    assert check["in_scope"] and check["fully_evaluated"]
    outside = {
        "amount": {"currency": "USD", "value": 11},
        "counterparty_keys": ["merchant.example", "other"],
        "trusted_time_ms": T0 + 2 * HOUR,
        "model_tier": "premium",
        "tokens_spent": 101,
    }
    check = check_delegation_scope(run_record(R1), scope, outside)
    assert not check["in_scope"]
    assert check["mismatches"] == [
        "max_amount",
        "counterparties",
        "expires_at",
        "cost_policy.model_tiers",
        "cost_policy.max_tokens",
    ]


def test_an_empty_allowlist_allows_nothing() -> None:
    assert check_delegation_scope(run_record(R1), {"tool_names": []})["mismatches"] == [
        "tool_names"
    ]


@pytest.mark.parametrize(
    ("policy", "usage", "mismatches"),
    [
        (
            {"model_tiers": ["economy", "standard"], "max_tokens": 500},
            {"model_tier": "standard", "tokens_spent": 120},
            [],
        ),
        ({"model_tiers": ["economy"]}, {"model_tier": "premium"}, ["cost_policy.model_tiers"]),
        ({"max_tokens": 100}, {"tokens_spent": 101}, ["cost_policy.max_tokens"]),
        ({"max_tokens": 100}, {"tokens_spent": 100}, []),
        ({}, {"model_tier": "premium", "tokens_spent": 9e9}, []),
        ({"model_tiers": ["economy"], "max_tokens": 1}, {}, []),
        (
            {"model_tiers": ["economy"], "max_tokens": 10},
            {"model_tier": "premium", "tokens_spent": 11},
            ["cost_policy.model_tiers", "cost_policy.max_tokens"],
        ),
    ],
)
def test_cost_policy(
    policy: dict[str, object], usage: dict[str, object], mismatches: list[str]
) -> None:
    check = check_cost_policy(policy, usage)
    assert check == {"in_scope": not mismatches, "mismatches": mismatches}


# ── Producer refusals ────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"run_pubkey": P1}, "self-certificate"),
        ({"run_pubkey": "short"}, "run_pubkey"),
        ({"run_pubkey": R1 + "!"}, "run_pubkey"),
        ({"not_after": 0}, "not_after"),
        ({"not_after": 1.5}, "not_after"),
        ({"not_before": -1}, "not_before"),
        ({"not_before": T0 + 2 * HOUR}, "must not exceed"),
        ({"context_id": "C9" * 16}, "context_id"),
        ({"context_id": CTX + "\n"}, "context_id"),
    ],
)
def test_issuing_refuses_what_verifiers_reject(changes: dict[str, Any], message: str) -> None:
    with pytest.raises(ValueError, match=message):
        issue_delegation_certificate(
            P1_SEED, **{"run_pubkey": R1, "not_after": T0 + HOUR, **changes}
        )


def test_issuing_refuses_a_seed_that_is_not_32_bytes() -> None:
    with pytest.raises(ValueError, match="32-byte"):
        issue_delegation_certificate(P1_SEED + P1_SEED, run_pubkey=R1, not_after=T0)


def test_the_genesis_stamp_takes_a_certificate_or_its_hash() -> None:
    certificate = cert(P1_SEED, R1)
    record = run_record(R1)
    stamped = with_delegation_cert_hash(record, certificate)  # type: ignore[arg-type]
    assert stamped == {**record, "delegation_cert_hash": delegation_cert_hash(certificate)}
    assert with_delegation_cert_hash(record, delegation_cert_hash(certificate)) == stamped
    assert "delegation_cert_hash" not in record
    text = canonical_signing_input(stamped).decode()
    assert (
        text.index('"creator_key"')
        < text.index('"delegation_cert_hash"')
        < text.index('"event_type"')
    )


@pytest.mark.parametrize(
    ("record", "certificate"),
    [
        (run_record(R1, chain_root="sha256:" + "0" * 64), cert(P1_SEED, R1)),
        (run_record(R1), "sha256:XYZ"),
        (run_record(R1), "sha256:" + "0" * 64 + "\n"),
        (run_record(R2), cert(P1_SEED, R1)),
        (run_record(R1, T0 + 2 * HOUR), cert(P1_SEED, R1)),
        (run_record(R1), {}),
        (run_record(R1), None),
    ],
)
def test_a_stamp_that_does_not_fit_warns_and_leaves_the_record(
    record: dict[str, Any], certificate: Any, capsys: pytest.CaptureFixture[str]
) -> None:
    assert with_delegation_cert_hash(record, certificate) == record
    assert capsys.readouterr().err.startswith("atrib: ")


def test_stamping_garbage_never_raises(capsys: pytest.CaptureFixture[str]) -> None:
    assert with_delegation_cert_hash(None, "x") == {}  # type: ignore[arg-type]
    assert capsys.readouterr().err.startswith("atrib: ")


@pytest.mark.parametrize(
    ("seed", "changes", "message"),
    [
        (P2_SEED, {}, "not the certificate principal"),
        (P1_SEED, {"certificate": {**cert(P1_SEED, R1), "signature": "A" * 86}}, "invalid"),
        (P1_SEED, {"revocation_reason": "rotation"}, "revocation_reason"),
        (P1_SEED, {"context_id": "nope"}, "context_id"),
    ],
)
def test_building_a_revocation_refuses_what_verifiers_reject(
    seed: bytes, changes: dict[str, Any], message: str
) -> None:
    options: dict[str, Any] = {
        "certificate": cert(P1_SEED, R1),
        "context_id": CTX,
        "revocation_reason": "retirement",
        "content_id": "sha256:" + "aa" * 32,
        **changes,
    }
    with pytest.raises(ValueError, match=message):
        build_run_key_revocation_record(seed, **options)


def test_a_window_bound_that_is_an_array_compares_as_in_the_reference() -> None:
    """JavaScript compares an array as its joined members, so ``[]`` is 0."""
    other = cert(P2_SEED, R1)
    for bound in ([], [5], [[None]]):
        odd = resign(cert(P1_SEED, R1), P1_SEED, not_before=bound)
        outcome = evaluate_delegation(run_record(R1), None, [odd, other])
        assert outcome.get("delegation_ambiguous") is True
    odd = resign(cert(P1_SEED, R1), P1_SEED, not_before=["a", "a"])
    outcome = evaluate_delegation(run_record(R1), None, [odd, other])
    assert outcome["principal_key"] == P2


# ── §1.9.2 rule 2: emergency keys ─────────────────────────────────────
#
# The real AKD proof check runs against the corpus in
# tests/cross_impl/test_emergency_key_corpus.py, through node. These use a
# stand-in proof check, so the rest of the evidence handling runs anywhere.

_EMERGENCY_CASE = (
    Path(__file__).resolve().parents[2]
    / "spec"
    / "conformance"
    / "1.9"
    / "cases"
    / "valid-compromise-emergency.json"
)


def _emergency_inputs(
    proves: Callable[[bytes, bytes, int, str, bytes], VerifiedLookup | None] | None = None,
) -> tuple[dict[str, Any], int, dict[str, Any], EmergencyKeyTrust]:
    inputs = json.loads(_EMERGENCY_CASE.read_text(encoding="utf-8"))["input"]
    claim = inputs["emergency_registration"]["lookup"]["claim"]

    def stand_in(vrf: bytes, root: bytes, epoch: int, label: str, proof: bytes) -> VerifiedLookup | None:
        return {"value": jcs(claim), "version": 1} if label == claim["creator_key"] else None

    trust_in = inputs["trust"]
    trust = EmergencyKeyTrust(
        directory_operator_key=trust_in["directory_operator_key"],
        directory_origin=trust_in["directory_origin"],
        log_checkpoint_key=TrustedCheckpointKey(
            trust_in["log_checkpoint_key"]["name"],
            trust_in["log_checkpoint_key"]["public_key_b64u"],
        ),
        directory_vrf_public_key=base64url_decode(trust_in["directory_vrf_public_key_b64u"]),
        verify_lookup_proof_value=proves or stand_in,
    )
    return (
        inputs["revocation"],
        inputs["revocation_log_index"],
        inputs["emergency_registration"],
        trust,
    )


def _emergency(index: object, evidence: object, trust: EmergencyKeyTrust) -> EmergencyRevokerContext:
    return EmergencyRevokerContext(revocation_log_index=index, evidence=evidence, trust=trust)


def test_a_registered_emergency_key_may_revoke_for_a_compromise() -> None:
    revocation, index, evidence, trust = _emergency_inputs()
    assert evaluate_revoker_authorization(revocation, [], [], _emergency(index, evidence, trust)) == {
        "authorized": True,
        "rule": "emergency_key",
    }
    assert verify_emergency_key_registration(revocation, index, evidence, trust) == {
        "registered": True,
        "anchor_log_index": evidence["anchor_proof"]["log_index"],
        "directory_epoch": evidence["anchor"]["metadata"]["directory_epoch"],
    }


def test_an_emergency_revocation_without_evidence_or_trust_is_not_authorized() -> None:
    revocation, index, evidence, trust = _emergency_inputs()
    not_resolved = {"authorized": False, "reason": "emergency_registration_not_resolved"}
    assert evaluate_revoker_authorization(revocation, []) == not_resolved
    assert evaluate_revoker_authorization(revocation, [], [], _emergency(index, None, trust)) == not_resolved
    assert (
        evaluate_revoker_authorization(
            revocation, [], [], EmergencyRevokerContext(revocation_log_index=index, evidence=evidence, trust=None)
        )
        == not_resolved
    )


@pytest.mark.parametrize(
    "extra",
    [{"emergency_signed_by": 7}, {"delegation_cert_hash": "sha256:" + "0" * 64}, {"machine_statement_hash": "x"}],
)
def test_an_emergency_field_with_another_rule_or_the_wrong_type_is_malformed(extra: dict[str, Any]) -> None:
    revocation, index, evidence, trust = _emergency_inputs()
    result = evaluate_revoker_authorization({**revocation, **extra}, [], [], _emergency(index, evidence, trust))
    assert result == {"authorized": False, "reason": "record_malformed"}


def _reason(revocation: dict[str, Any], index: object, evidence: object, trust: EmergencyKeyTrust) -> object:
    return verify_emergency_key_registration(revocation, index, evidence, trust).get("reason")


def test_emergency_evidence_failures_name_their_reason() -> None:
    revocation, index, evidence, trust = _emergency_inputs()
    lookup = evidence["lookup"]
    anchor = evidence["anchor"]
    claim = lookup["claim"]
    assert _reason(revocation, -1, evidence, trust) == "revocation_log_index_invalid"
    assert _reason(revocation, float("nan"), evidence, trust) == "revocation_log_index_invalid"
    assert _reason(revocation, index, [], trust) == "evidence_malformed"
    assert _reason(revocation, index, {**evidence, "lookup": {**lookup, "proof": 5}}, trust) == "evidence_malformed"
    assert (
        _reason({**revocation, "revocation_reason": "retirement"}, index, evidence, trust) == "reason_not_permitted"
    )
    assert (
        _reason({**revocation, "emergency_signed_by": R1}, index, evidence, trust) == "emergency_signed_by_mismatch"
    )
    assert _reason(revocation, index, {**evidence, "anchor": {**anchor, "timestamp": 1}}, trust) == "anchor_invalid"
    # A whole-number float has the same JCS bytes, so it still counts, as in TypeScript.
    float_time = {**evidence, "anchor": {**anchor, "timestamp": float(anchor["timestamp"])}}
    assert verify_emergency_key_registration(revocation, index, float_time, trust)["registered"] is True
    assert _reason(revocation, index, {**evidence, "anchor": {**anchor, "timestamp": 1.5}}, trust) == "anchor_invalid"
    assert (
        _reason(revocation, index, evidence, replace(trust, directory_origin="elsewhere.example/v6"))
        == "anchor_invalid"
    )
    assert _reason(revocation, evidence["anchor_proof"]["log_index"], evidence, trust) == (
        "anchor_not_before_revocation"
    )
    assert _reason(revocation, index, {**evidence, "lookup": {**lookup, "epoch": 999}}, trust) == (
        "lookup_epoch_mismatch"
    )
    assert _reason(revocation, index, {**evidence, "lookup": {**lookup, "epoch": True}}, trust) == (
        "lookup_epoch_mismatch"
    )
    assert _reason(revocation, index, {**evidence, "lookup": {**lookup, "proof": "!!"}}, trust) == (
        "lookup_proof_invalid"
    )
    _, _, _, refusing = _emergency_inputs(lambda *_: None)
    assert _reason(revocation, index, evidence, refusing) == "lookup_proof_invalid"
    _, _, _, odd_value = _emergency_inputs(lambda *_: {"value": 10, "version": 1})  # type: ignore[typeddict-item]
    assert _reason(revocation, index, evidence, odd_value) == "claim_not_proved"

    def raising(*_: object) -> VerifiedLookup | None:
        raise RuntimeError("bad proof")

    _, _, _, throwing = _emergency_inputs(raising)
    assert _reason(revocation, index, evidence, throwing) == "lookup_proof_invalid"
    tampered = {**claim, "emergency_keys": [R1]}
    assert _reason(revocation, index, {**evidence, "lookup": {**lookup, "claim": tampered}}, trust) == (
        "claim_not_proved"
    )


def test_a_proved_claim_must_be_the_revoked_keys_own_signed_one_listing_the_emergency_key() -> None:
    revocation, index, evidence, _ = _emergency_inputs()
    claim = evidence["lookup"]["claim"]

    def with_claim(served: dict[str, Any]) -> object:
        def proves(*_: object) -> VerifiedLookup | None:
            return {"value": jcs(served), "version": 1}

        _, _, _, trust = _emergency_inputs(proves)
        return _reason(revocation, index, {**evidence, "lookup": {**evidence["lookup"], "claim": served}}, trust)

    assert with_claim({**claim, "creator_key": R1}) == "claim_not_for_revoked_key"
    assert with_claim({**claim, "display_name": "changed"}) == "claim_signature_invalid"


def test_resolve_delegation_revocations_applies_an_emergency_revocation_with_its_evidence() -> None:
    revocation, index, evidence, trust = _emergency_inputs()
    entry = {"record": revocation, "log_index": index, "emergency_registration": evidence}
    applied = resolve_delegation_revocations([entry], [], emergency_key_trust=trust)  # type: ignore[list-item]
    assert applied["revoked_keys"] == {revocation["revoked_key"]}
    assert applied["accepted"][0]["rule"] == "emergency_key"
    refused = resolve_delegation_revocations([entry], [])  # type: ignore[list-item]
    assert refused["revoked_keys"] == frozenset()
    assert refused["rejected"][0]["reason"] == "unauthorized_revoker"
