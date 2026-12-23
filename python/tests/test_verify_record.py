# SPDX-License-Identifier: Apache-2.0
"""Port of the in-scope parts of ``packages/verify/test/verify-record.test.ts``.
The AP2/VI, OAuth evidence and anchor plurality cases belong to checks this
port does not run."""

from __future__ import annotations

from typing import Any

import pytest

from atrib import (
    base64url_encode,
    derive_provenance_token,
    get_public_key,
    record_hash_ref,
    sign_record,
    sign_transaction_attestation,
    sign_transaction_record,
)
from atrib.verify import ResolvedCapabilityFacts, verify_record

SEED, OTHER = bytes([1]) * 32, bytes([2]) * 32
TOOL_CALL = "https://atrib.dev/v1/types/tool_call"
OBSERVATION = "https://atrib.dev/v1/types/observation"
TRANSACTION = "https://atrib.dev/v1/types/transaction"
TS = 1_767_225_600_000


def base(**extra: object) -> dict[str, object]:
    return {
        "spec_version": "atrib/1.0",
        "content_id": "sha256:" + "0" * 64,
        "creator_key": base64url_encode(get_public_key(SEED)),
        "chain_root": "sha256:" + "1" * 64,
        "event_type": TOOL_CALL,
        "context_id": "a" * 32,
        "timestamp": TS,
        **extra,
    }


def signed(**extra: object) -> dict[str, object]:
    return dict(sign_record(base(**extra), SEED))


def test_signature_and_tampering() -> None:
    record = signed()
    assert verify_record(record)["valid"]
    tampered = verify_record({**record, "timestamp": TS + 1})
    assert not tampered["signatureOk"] and not tampered["valid"]
    assert tampered["warnings"] == ["signature verification failed"]


def test_non_alphabet_signature_characters_are_rejected() -> None:
    record = signed()
    assert not verify_record({**record, "signature": f"{record['signature']}!!!!"})["signatureOk"]


@pytest.mark.parametrize("hostile", [{}, {"signature": 3}, {"timestamp": "x"}])
def test_hostile_input_returns_a_result(hostile: dict[str, object]) -> None:
    assert verify_record(hostile)["valid"] is False


def test_provenance() -> None:
    upstream = signed()
    token = derive_provenance_token(upstream)
    record = signed(provenance_token=token, context_id="b" * 32)
    assert verify_record(record)["provenance"]["upstream_resolved"] is False
    matched = verify_record(record, upstream_candidate=upstream)["provenance"]
    assert matched["upstream_record_hash"] == record_hash_ref(upstream)
    other = signed(timestamp=TS + 1)
    assert not verify_record(record, upstream_candidate=other)["provenance"]["upstream_resolved"]
    bad = verify_record(signed(provenance_token="short"))
    assert "provenance" not in bad and not bad["valid"]


def test_informed_by_resolution() -> None:
    upstream = signed()
    known, unknown = record_hash_ref(upstream), "sha256:" + "f" * 64
    assert "informed_by_resolution" not in verify_record(signed())
    assert "informed_by_resolution" not in verify_record(signed(informed_by=[]))
    record = signed(informed_by=sorted([known, unknown]))
    dangling = verify_record(record)
    assert dangling["valid"]
    assert dangling["informed_by_resolution"]["resolved"] == []
    assert verify_record(record, informed_by_candidates=[upstream])[
        "informed_by_resolution"
    ] == {"resolved": [known], "dangling": [unknown]}


@pytest.mark.parametrize(
    ("granularity", "step"),
    [("ms", 1), ("s", 1000), ("min", 60_000), ("h", 3_600_000), ("d", 86_400_000)],
)
def test_timestamp_granularity(granularity: str, step: int) -> None:
    aligned = TS - TS % 86_400_000
    good = verify_record(signed(timestamp=aligned, timestamp_granularity=granularity))
    assert good["posture"]["timestamp_consistent"]
    assert good["posture"]["timestamp_granularity_explicit"]
    if step > 1:
        bad = verify_record(signed(timestamp=aligned + 1, timestamp_granularity=granularity))
        assert not bad["posture"]["timestamp_consistent"] and not bad["valid"]


def test_default_posture() -> None:
    assert verify_record(signed())["posture"] == {
        "timestamp_granularity": "ms",
        "timestamp_consistent": True,
        "timestamp_granularity_explicit": False,
        "args_commitment_form": "plain-sha256",
        "result_commitment_form": "plain-sha256",
        "tool_name_form": None,
    }
    short_hash = verify_record(signed(tool_name="sha256:abc"))["posture"]
    assert short_hash["tool_name_form"] == "plain"


def transaction() -> dict[str, object]:
    return dict(sign_transaction_record(base(event_type=TRANSACTION), SEED))


def test_cross_attestation() -> None:
    assert "cross_attestation" not in verify_record(signed())
    single = transaction()
    assert verify_record(single)["cross_attestation"]["missing"]
    other = sign_transaction_attestation(single, OTHER)
    mine = single["signers"][0]  # type: ignore[index]
    both = {**single, "signers": [mine, other]}
    assert not verify_record(both)["cross_attestation"]["missing"]
    duplicated = verify_record({**single, "signers": [mine, mine]})["cross_attestation"]
    assert (duplicated["signers_count"], duplicated["signers_valid"]) == (2, 1)
    broken = {**mine, "signature": other["signature"]}
    later = verify_record({**single, "signers": [broken, mine]})
    assert later["signatureOk"] and later["valid"]
    assert not verify_record({**single, "signers": [broken, other]})["signatureOk"]
    stranger = verify_record({**single, "signers": [other]})
    assert not stranger["signatureOk"] and stranger["cross_attestation"]["signers_valid"] == 1


def check(record: dict[str, object], envelope: Any, facts: ResolvedCapabilityFacts | None = None) -> Any:
    claim: Any = {"creator_key": record["creator_key"]}
    if envelope is not None:
        claim["capabilities"] = envelope
    result = verify_record(record, identity_claim=claim, resolved_facts=facts)
    assert result["valid"]  # §6.7.3: a mismatch never invalidates
    return result["capability_check"]


def test_capability_trivial_and_expiry() -> None:
    record = signed()
    assert "capability_check" not in verify_record(record)
    assert check(record, None)["in_envelope"] and check(record, {})["in_envelope"]
    assert check(record, {"expires_at": TS + 1})["in_envelope"]
    both = check(record, {"expires_at": TS - 1, "event_types": [OBSERVATION]})
    assert len(both["mismatches"]) == 2 and not both["in_envelope"]


def test_capability_tool_names() -> None:
    record, envelope = signed(), {"tool_names": ["search"]}
    assert check(record, envelope)["unresolvable"]
    ok = check(record, envelope, {"tool_name": "search"})
    assert ok["in_envelope"] and not ok["unresolvable"]
    assert check(record, envelope, {"tool_name": "pay"})["mismatches"] == [
        "tool_name 'pay' not in allowlist"
    ]
    assert not check(signed(event_type=OBSERVATION), envelope)["unresolvable"]


def test_capability_transaction_facts() -> None:
    record = transaction()
    envelope = {"max_amount": {"currency": "USD", "value": 10}, "counterparties": ["shop"]}
    assert check(record, envelope)["unresolvable"]
    fits: ResolvedCapabilityFacts = {
        "transaction_amount": {"currency": "USD", "value": 9},
        "transaction_counterparty": "shop",
    }
    assert check(record, envelope, fits)["in_envelope"]
    over = check(
        record,
        envelope,
        {
            "transaction_amount": {"currency": "USD", "value": 11.0},
            "transaction_counterparty": "else",
        },
    )
    assert over["mismatches"] == [
        "transaction amount 11 exceeds envelope max 10",
        "counterparty 'else' not in allowlist",
    ]
