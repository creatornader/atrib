# SPDX-License-Identifier: Apache-2.0
"""Evidence body schemas, locators, commitments and producer helpers (§1.12).

Ports ``packages/verify/test/source-bound-schemas.test.ts`` and
``packages/mcp/test/commitment.test.ts``. The hashes in ``TS_COMMITMENTS``
were printed by ``commitEvidenceBody`` in ``@atrib/mcp``.
"""

from __future__ import annotations

import copy
import datetime
import json
import re

import pytest

from atrib import (
    DECLARED_METHOD,
    EVIDENCE_TYPES,
    EvidenceResourceLimitError,
    EvidenceSchemaError,
    base64url_decode,
    build_and_sign_evidence_record,
    build_evidence_body,
    commit_evidence_body,
    create_evidence_nonce,
    create_json_commitment,
    create_tool_name_commitment,
    genesis_chain_root,
    is_evidence_locator,
    jcs,
    record_hash_ref,
    sha256,
    valid_evidence_carrier,
    validate_evidence_body,
    validate_evidence_evaluation,
    validate_evidence_policy,
    verify_evidence_set,
    verify_json_commitment,
    verify_record,
)

ID = {"namespace": "https://example.test/objects", "id": "one"}
HASH = "sha256:" + "1" * 64
NONCE = "A" * 22
USERINFO = ":".join(("reader", "secret"))


def make_body(kind: str, value: object) -> dict:
    if kind == "request":
        return {
            "nonce": NONCE,
            "subject": ID,
            "source": {
                "kind": "declared",
                "identity": ID,
                "method": "https://example.test/method/v1",
            },
            "basis": [],
            "assertion": {
                "descriptor": {
                    "service": "https://example.test",
                    "operation": "write",
                    "resource": ID,
                    "parameters": value,
                },
                "execution": ID,
            },
        }
    return {
        "nonce": NONCE,
        "subject": ID,
        "source": {
            "kind": "query",
            "identity": ID,
            "method": "https://example.test/method/v1",
            "observed_at": 1,
        },
        "target": {"record_hash": HASH},
        "basis": [{"relation": "source", "kind": "artifact", "hash": HASH}],
        "assertion": {
            "object": ID,
            "payload_hash": HASH,
            "version": {"kind": "native", "value": "1"},
            "state": value,
        },
    }


@pytest.mark.parametrize(
    "value",
    [
        "https://example.test:bad/path",
        f"https://{USERINFO}@example.test:bad/path",
        "https://example.test:bad/path?token=secret",
        "https://[::1/path",
        f"https://{USERINFO}@example.test/path",
        "//reader@example.test/path",
        "https://example.test/path?token=secret",
        "https://example.test/path#api_key=secret",
        "https://example.test/path#?sig=secret",
        "https://example.test/path?%73ig=secret",
        "https://example.test:99999/",
        "https://1.2.3.256/",
        "https:///",
        "foo://:80/",
        "Bearer fixture",
        "bearer\u00a0fixture",
        "bearer%20fixture",
        "BEARER%09fixture",
        "%42earer%20fixture",
        "https://example.test/items/bearer%20fixture",
        "bearer%20fixture%zz",
        "%42earer%20fixture%FF",
        "",
        None,
        42,
    ],
)
def test_rejects_locator(value: object) -> None:
    assert is_evidence_locator(value) is False


@pytest.mark.parametrize(
    "value",
    [
        "artifacts/receipt.json",
        "../receipts/one",
        "/artifacts/one?revision=2",
        "https://example.test/receipt#section",
        "artifacts/receipt%20one.json",
        "https://example.test/items/receipt%20one",
        "artifacts/100%complete.json",
        "artifacts/receipt%2.json",
        "https://[::1]:8080/path",
        "urn:example:receipt",
        "https://example.test/?signal=1",
    ],
)
def test_accepts_locator(value: str) -> None:
    assert is_evidence_locator(value) is True


def test_json_commitments() -> None:
    first = create_json_commitment({"b": 2, "a": 1}, "plain-sha256")
    assert first == create_json_commitment({"a": 1, "b": 2}, "plain-sha256")
    assert "salt" not in first

    salted = create_json_commitment({"a": 1}, "salted-sha256", lambda n: b"\x07" * n)
    salt = base64url_decode(salted["salt"])
    assert salt == b"\x07" * 16
    assert salted["hash"] == "sha256:" + sha256(salt + b'{"a":1}').hex()
    assert verify_json_commitment({"a": 1}, salted)
    assert not verify_json_commitment({"a": 2}, salted)
    assert not verify_json_commitment({"a": 1}, {**salted, "salt": salted["salt"] + "!"})
    assert not verify_json_commitment({"a": 2**60}, salted)
    with pytest.raises(TypeError):
        create_json_commitment({}, "salted-sha256", lambda _n: b"short")
    assert create_tool_name_commitment("read_file") == "sha256:" + sha256(b"read_file").hex()


PROTO = json.loads('{"__proto__":{"allowed":true},"constructor":1,"prototype":2}')
TS_COMMITMENTS = [
    ("request", {}, "sha256:622633d490b2bd76b259963424277df9f48fe489524b3d45bbacdd328218a780"),
    ("request", PROTO, "sha256:a7c1ae7684ff174320b203daf754e60063f046de0995605e84e3563afb0da3c7"),
    ("effect", PROTO, "sha256:6d2396bf89aa34c2bcdc0cbf0b4d08fe484f3202d61aa189d44ef4b3902dead7"),
    ("request", [1.5e300, 1e-7, 1e21, -0.0, 5.0, None, True], "sha256:7f16c0177347c3b36453470a1ceccbf04bfa4e2ccc3df54a280e211e54f9baad"),
    ("effect", {"é": "\u2028😀", "\ue000": 1, "😀": 2}, "sha256:43862441219bcafc891c796450fc467c47c90d026307d0fdfabd702a535e1dea"),
]


@pytest.mark.parametrize(("kind", "value", "expected"), TS_COMMITMENTS)
def test_commits_the_same_bytes_as_typescript(kind: str, value: object, expected: str) -> None:
    body = make_body(kind, value)
    assert commit_evidence_body(kind, body) == expected
    assert verify_json_commitment(body, {"hash": expected})
    assert not verify_json_commitment(make_body(kind, {"other": 1}), {"hash": expected})


@pytest.mark.parametrize(
    "value",
    [float("nan"), float("inf"), datetime.datetime(2026, 1, 1), {1, 2}, (1,), b"x", {1: 2}],
)
def test_rejects_non_json_parameters(value: object) -> None:
    with pytest.raises(TypeError):
        commit_evidence_body("request", make_body("request", value))


def test_rejects_cyclic_and_excessive_json_before_schema_checks() -> None:
    cycle: list[object] = []
    cycle.append(cycle)
    for value in (cycle, [None] * 100_001):
        with pytest.raises(EvidenceResourceLimitError, match="^resource_limit$"):
            commit_evidence_body("request", make_body("request", value))


def test_locator_hint_is_committed_as_written() -> None:
    body = make_body("request", {})
    body["source"] = {**body["source"], "locator": "artifacts/receipt%20one.json"}
    before = copy.deepcopy(body)
    assert commit_evidence_body("request", body) == "sha256:" + sha256(jcs(body)).hex()
    assert body == before
    body["source"]["locator"] = "https://example.test?X-Amz-Signature=secret"
    with pytest.raises(EvidenceSchemaError, match="source.locator"):
        commit_evidence_body("request", body)


@pytest.mark.parametrize(
    "change",
    [
        {"target": None},
        {"target": {"record_hash": HASH}},
        {"nonce": "A" * 21 + "B"},
        {"nonce": "A" * 21},
        {"nonce": "A" * 25},
        {"nonce": "A" * 21 + "\n"},
        {"subject": {**ID, "extra": 1}},
        {"subject": {**ID, "namespace": "\u017f:x"}},
        {"subject": {**ID, "id": ""}},
        {"__proto__": 1},
    ],
)
def test_request_schema_is_closed(change: dict) -> None:
    body = make_body("request", {})
    validate_evidence_body("request", body)
    with pytest.raises(EvidenceSchemaError):
        validate_evidence_body("request", {**body, **change})


def test_a_declared_source_has_no_observed_at() -> None:
    identity = {"namespace": "urn:test", "id": "request"}
    body = {
        "nonce": NONCE,
        "subject": identity,
        "target": {"record_hash": HASH},
        "assertion": {"status": "success", "text": "Reported success"},
        "source": {"kind": "declared", "identity": identity, "method": DECLARED_METHOD},
        "basis": [],
    }
    validate_evidence_body("report", body)
    body["source"] = {**body["source"], "observed_at": 1}
    with pytest.raises(EvidenceSchemaError, match="observed_at"):
        validate_evidence_body("report", body)


def test_a_capture_has_no_target_and_history_needs_a_dispatch() -> None:
    identity = {"namespace": "urn:test", "id": "message"}
    body = {
        "nonce": NONCE,
        "subject": identity,
        "assertion": {"phase": "capture", "occurrence": identity, "artifact_hash": HASH},
        "source": {
            "kind": "boundary",
            "identity": identity,
            "method": "urn:test:source",
            "observed_at": 1,
        },
        "basis": [{"relation": "source", "kind": "artifact", "hash": HASH}],
    }
    validate_evidence_body("observation", body)
    with pytest.raises(EvidenceSchemaError):
        validate_evidence_body("observation", {**body, "target": {"record_hash": HASH}})
    with pytest.raises(EvidenceSchemaError):
        validate_evidence_evaluation({"purpose": "historical", "evaluated_at": 1})
    with pytest.raises(EvidenceSchemaError):
        validate_evidence_policy({"id": "x", "rules": [], "required": ["source", "source"]})


def test_nonces_are_random_and_well_formed() -> None:
    nonces = {create_evidence_nonce() for _ in range(100)}
    assert len(nonces) == 100
    assert all(re.fullmatch(r"[A-Za-z0-9_-]{22}", nonce) for nonce in nonces)


# ── Producer helpers (Python only) ───────────────────────────────────────

SEED = b"\x07" * 32
CONTEXT = "a" * 32


def test_builds_a_statement_a_receiver_supports() -> None:
    body = build_evidence_body(
        "request",
        subject=ID,
        assertion=make_body("request", {"path": "/tmp/x"})["assertion"],
        source={"kind": "declared", "identity": ID, "method": DECLARED_METHOD},
    )
    assert "target" not in body
    signed = build_and_sign_evidence_record(
        "request",
        body,
        private_key=SEED,
        context_id=CONTEXT,
        chain_root=genesis_chain_root(CONTEXT),
        timestamp_ms=1_700_000_000_000,
    )
    assert signed.record["event_type"] == EVIDENCE_TYPES["request"]
    assert signed.record["args_hash"] == commit_evidence_body("request", body)
    assert signed.record_hash == record_hash_ref(signed.record)
    assert valid_evidence_carrier(signed.record)
    assert verify_record(signed.record)
    rule = {
        "type": EVIDENCE_TYPES["request"],
        "signer_keys": [signed.record["creator_key"]],
        "source_keys": [],
        "source": ID,
        "methods": [DECLARED_METHOD],
        "subject_namespace": ID["namespace"],
        "max_age_ms": 1000,
        "authority_versions": [],
        "authorized_descriptors": [],
        "authority_basis": [],
    }
    result = verify_evidence_set(
        records=[signed.record],
        openings={signed.record_hash: body},
        artifacts={},
        policy={"id": "p", "rules": [rule], "required": ["source"]},
        evaluation={"purpose": "current", "evaluated_at": 1_700_000_000_500},
        source_verifiers={},
        request_hash=signed.record_hash,
    )
    assert result["request"] is not None
    assert result["request"]["reliance"] == {"accepted": True, "deficient": []}


def test_producer_helpers_refuse_what_a_receiver_would_reject() -> None:
    assertion = {"status": "success", "text": "done"}
    source = {"kind": "declared", "identity": ID, "method": DECLARED_METHOD}
    with pytest.raises(EvidenceSchemaError, match="target"):
        build_evidence_body("report", subject=ID, assertion=assertion, source=source)
    body = build_evidence_body(
        "report", subject=ID, assertion=assertion, source=source, target_record_hash=HASH
    )
    common = {
        "private_key": SEED,
        "context_id": CONTEXT,
        "chain_root": genesis_chain_root(CONTEXT),
    }
    with pytest.raises(EvidenceSchemaError):
        build_and_sign_evidence_record("request", body, **common)
    with pytest.raises(ValueError, match="record fields"):
        build_and_sign_evidence_record("report", body, informed_by=["not-a-hash"], **common)
