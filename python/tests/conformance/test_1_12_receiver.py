# SPDX-License-Identifier: Apache-2.0
"""Receiver behavior the §1.12 corpus does not pin.

Ports ``evidence-statements.test.ts``, ``evidence-publication.test.ts`` and
``evidence-receiver-regressions.test.ts`` from ``packages/verify/test``. The
last section covers hostile input as Python presents it.
"""

from __future__ import annotations

import base64
import copy
import json
from dataclasses import replace
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from source_bound_corpus import CORPUS, digest
from source_bound_reference import (
    SNAPSHOT_METHOD,
    SNAPSHOT_VERIFIER,
    Fixture,
    authority_of,
    claim_of,
    matches,
    refs,
    statement,
    verify_snapshot,
)

from atrib import (
    DECLARED_METHOD,
    EVIDENCE_PREFIX,
    EvidenceResourceLimitError,
    EvidenceSchemaError,
    EvidenceSetResult,
    EvidenceSourceInput,
    EvidenceSourceResult,
    base64url_encode,
    commit_evidence_body,
    get_public_key,
    jcs,
    sha256,
    verify_anchor_proof_element,
    verify_evidence_set,
)


def verify_anything(source: EvidenceSourceInput) -> EvidenceSourceResult:
    """An adapter that vouches for whatever it is shown."""
    return {
        "state": "supported",
        "reasons": [],
        "basis": [ref["hash"] for ref in refs(source.body, "source")],
        "facts": {
            "claim": claim_of(source.body),
            "authority": authority_of(source.body),
            "cursor": "5",
        },
    }


LAX_VERIFIER = replace(SNAPSHOT_VERIFIER, verify=verify_anything)


def dimension(result: EvidenceSetResult, name: str) -> dict:
    assert result["request"] is not None
    return result["request"]["dimensions"][name]


def outcome(value: dict) -> tuple[str, list[str]]:
    return value["state"], value["reasons"]


def nested(levels: int) -> object:
    value: object = None
    for _ in range(levels):
        value = {"nested": value}
    return value


# ── Exported receiver API ────────────────────────────────────────────────


def test_a_withheld_rogue_artifact_keeps_source_trust_rejected() -> None:
    fixture = Fixture.load("C10-untrusted-injection")
    trusted = {key for rule in fixture.policy["rules"] for key in rule["signer_keys"]}
    rogue = next(r for r in fixture.records if r["creator_key"] not in trusted)
    for ref in refs(fixture.body(rogue), "source"):
        fixture.artifacts.pop(ref["hash"], None)
    source = statement(fixture.evaluate(), rogue)["source"]
    assert outcome(source) == ("rejected", ["dependency_missing", "source_untrusted"])


@pytest.mark.parametrize("kind", ["authorization", "observation", "effect", "coverage"])
def test_each_kind_requires_its_basis(kind: str) -> None:
    case = "C13-expected-set-missing" if kind == "coverage" else "C01-complete"
    fixture = Fixture.load(case)
    body = fixture.body(fixture.find(kind))
    needed = "authority" if kind == "authorization" else "source"
    body["basis"] = [ref for ref in body["basis"] if ref["relation"] != needed]
    with pytest.raises(EvidenceSchemaError, match="basis"):
        commit_evidence_body(kind, body)


def test_cyclic_and_oversized_input_raises() -> None:
    fixture = Fixture.load()
    cycle: dict = {}
    cycle["self"] = cycle
    fixture.openings["unused"] = cycle
    with pytest.raises(TypeError, match="cyclic JSON"):
        fixture.evaluate()
    del fixture.openings["unused"]
    fixture.records.append(cycle)
    with pytest.raises(TypeError, match="cyclic JSON"):
        fixture.evaluate()
    fixture.records.pop()
    fixture.policy = nested(70)
    with pytest.raises(EvidenceResourceLimitError):
        fixture.evaluate()
    fixture.policy = {}
    fixture.records = [{}] * 4097
    with pytest.raises(EvidenceResourceLimitError):
        fixture.evaluate()


def test_an_empty_set_has_no_conclusions() -> None:
    result = verify_evidence_set(
        records=[],
        openings={},
        artifacts={},
        policy={"id": "empty", "rules": [], "required": []},
        evaluation={"purpose": "current", "evaluated_at": 1},
        source_verifiers={},
    )
    assert result["request"] is None
    assert result["statements"] == []


def test_a_source_method_without_an_adapter_stays_unresolved() -> None:
    fixture = Fixture.load()
    fixture.verifiers = {}
    result = fixture.evaluate()
    assert dimension(result, "source")["state"] == "unresolved"
    assert result["request"]["reliance"]["accepted"] is False
    assert all(
        item["dimensions"]["integrity"]["state"] == "supported" for item in result["statements"]
    )


@pytest.mark.parametrize("junk", ["raise", None, {}, {"state": "sure", "basis": [], "reasons": []}])
def test_a_broken_adapter_rejects_only_the_source(junk: object) -> None:
    def broken(_source: EvidenceSourceInput) -> EvidenceSourceResult:
        if junk == "raise":
            raise RuntimeError("invalid native receipt")
        return junk

    fixture = Fixture.load()
    fixture.verifiers[SNAPSHOT_METHOD] = replace(SNAPSHOT_VERIFIER, verify=broken)
    result = fixture.evaluate()
    assert outcome(dimension(result, "source")) == ("rejected", ["dependency_invalid"])
    assert all(
        item["dimensions"]["integrity"]["record"]["state"] == "supported"
        for item in result["statements"]
    )


def test_an_adapter_cannot_change_the_caller_or_later_checks() -> None:
    def meddle(source: EvidenceSourceInput) -> EvidenceSourceResult:
        result = verify_snapshot(source)
        source.artifacts.clear()
        source.body.clear()
        source.record.clear()
        source.source_keys.clear()
        return result

    fixture = Fixture.load()
    before = copy.deepcopy((fixture.records, fixture.openings, fixture.artifacts, fixture.policy))
    fixture.verifiers[SNAPSHOT_METHOD] = replace(SNAPSHOT_VERIFIER, verify=meddle)
    assert fixture.evaluate()["request"]["reliance"]["accepted"] is True
    after = (fixture.records, fixture.openings, fixture.artifacts, fixture.policy)
    assert after == before


@pytest.mark.parametrize("case", ["C05-dispatch-substitution", "C06-execution-substitution"])
def test_a_substituted_dispatch_fails_authority_only_reliance(case: str) -> None:
    fixture = Fixture.load(case)
    fixture.policy["required"] = ["authority"]
    result = fixture.evaluate()
    assert dimension(result, "binding")["state"] == "rejected"
    assert dimension(result, "authority")["state"] == "rejected"
    assert result["request"]["reliance"]["accepted"] is False


@pytest.mark.parametrize(
    "extra",
    [
        {"content_id": None},
        {"session_token": None},
        {"informed_by": None},
        {"timestamp_granularity": "unrecognized"},
        {"timestamp_granularity": "d"},
        {"provenance_token": "A" * 22, "chain_root": "sha256:" + "0" * 64},
        {"result_hash": "sha256:" + "0" * 64},
    ],
)
def test_a_malformed_carrier_field_is_rejected(extra: dict) -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    signed = fixture.sign({**request, **extra}, fixture.body(request))
    fixture.request_hash = digest(signed)
    fixture.current()
    integrity = statement(fixture.evaluate(), signed)["integrity"]
    assert integrity["record"]["state"] == "supported"
    assert outcome(integrity["body"]) == ("rejected", ["schema_invalid"])


# ── Publication ──────────────────────────────────────────────────────────


def test_publication_checks_inclusion_under_the_pinned_key() -> None:
    fixture = Fixture.load()
    record = fixture.find("request")
    record_hash = digest(record)
    seed = Ed25519PrivateKey.from_private_bytes(b"\x4d" * 32)
    public_key = get_public_key(b"\x4d" * 32)
    origin = "offline.test/v1"

    def b64(data: bytes) -> str:
        return base64.b64encode(data).decode()

    # Only bytes [1..33] of the 90-byte entry matter here: the record hash.
    entry = b"\x01" + bytes.fromhex(record_hash[7:]) + b"\0" * 57
    other_leaf = sha256(b"\x00other")
    leaf = sha256(b"\x00" + entry)

    def element(size: int, root: bytes, index: int, path: list[bytes]) -> dict:
        note = f"{origin}\n{size}\n{b64(root)}\n"
        key_id = sha256(origin.encode() + b"\n\x01" + public_key)[:4]
        return {
            "log_id": "offline",
            "log_index": index,
            "checkpoint": f"{note}\n\u2014 {origin} {b64(key_id + seed.sign(note.encode()))}\n",
            "inclusion_proof": [b64(item) for item in path],
            "entry_bytes_b64": b64(entry),
        }

    root = sha256(b"\x01" + sha256(b"\x01" + other_leaf + leaf) + other_leaf)
    good = element(3, root, 1, [other_leaf, other_leaf])
    trust = {
        "trust_material": {"logs": {"offline": {"origin": origin, "pubkey_b64": b64(public_key)}}}
    }

    def publish(proof: object, pinned: dict = trust) -> tuple[str, list[str]]:
        result = verify_evidence_set(
            records=[record],
            openings={},
            artifacts={},
            policy={"id": "publication", "rules": [], "required": []},
            evaluation={"purpose": "current", "evaluated_at": record["timestamp"]},
            source_verifiers={},
            publication={"proofs": {record_hash: proof}, "trust": pinned},
        )
        return outcome(result["statements"][0]["dimensions"]["publication"])

    def bundle(*elements: object) -> dict:
        return {"record_hash": record_hash, "log_proofs": list(elements)}

    supported = ("supported", [])
    rejected = ("rejected", ["dependency_invalid"])
    forged = {"log_id": "offline", "checkpoint": "forged", "inclusion_proof": []}
    assert publish(bundle(good)) == supported
    assert publish(bundle(element(1, leaf, 0, []))) == supported
    assert publish(bundle(forged, good)) == supported
    assert publish(bundle(good, forged)) == supported
    zero_key = {"origin": origin, "pubkey_b64": b64(b"\0" * 32)}
    assert publish(bundle(good), {"trust_material": {"logs": {"offline": zero_key}}}) == rejected
    assert publish(bundle(good), {"trust_material": {"logs": {}}}) == rejected
    for bad in (
        None,
        42,
        bundle(),
        bundle(None, 42),
        bundle(forged),
        bundle({**good, "log_index": 0}),
        bundle({**good, "log_index": 1.5}),
        bundle({**good, "inclusion_proof": good["inclusion_proof"][:1]}),
        bundle({**good, "inclusion_proof": [1, 2]}),
        {**bundle(good), "record_hash": "sha256:" + "0" * 64},
    ):
        assert publish(bad) == rejected
    external = {
        "anchor_type": "https://example.test/anchor/v1",
        "anchor_id": "external",
        "proof": {},
    }
    unsupported = f"{EVIDENCE_PREFIX}reason/publication-anchor-unsupported"
    assert publish(bundle(external)) == ("unresolved", [unsupported])


ANCHOR_CASES = sorted((CORPUS.parent / "2.11" / "anchors" / "cases").glob("*.json"))


@pytest.mark.parametrize("path", ANCHOR_CASES, ids=lambda path: path.stem)
def test_anchor_elements_match_the_plurality_corpus(path: Path) -> None:
    """Element statuses only; the plurality verdict is not part of this SDK."""
    case = json.loads(path.read_text(encoding="utf-8"))
    data, expected = case["input"], case["expected"]
    pairs = [
        (data[bundle], expected.get(key, {}) if key else expected)
        for bundle, key in (
            ("bundle", None),
            ("bundle_pending", "pending"),
            ("bundle_upgraded", "upgraded"),
        )
        if bundle in data
    ]
    trust = data.get("trust") or data.get("trust_default_grouping")
    for bundle, wanted in pairs:
        statuses = [
            verify_anchor_proof_element(item, bundle["record_hash"], trust).status
            for item in bundle["log_proofs"]
        ]
        counts = wanted.get("anchor_plurality", {})
        for status in ("verified", "pending", "malformed"):
            if f"{status}_count" in counts:
                assert statuses.count(status) == counts[f"{status}_count"]
        for status in ("invalid", "malformed"):
            if f"{status}_indices" in wanted:
                found = [index for index, value in enumerate(statuses) if value == status]
                assert found == wanted[f"{status}_indices"]


# ── Receiver regressions ─────────────────────────────────────────────────


def test_a_proto_key_in_policy_scope_is_compared_and_hashed() -> None:
    fixture = Fixture.load()
    descriptor = fixture.rule("authorization")["authorized_descriptors"][0]
    descriptor["parameters"]["__proto__"] = {"requiredFlag": True}
    result = fixture.evaluate()
    assert outcome(dimension(result, "authority")) == ("rejected", ["authority_invalid"])
    assert result["policy"]["hash"] == digest(fixture.policy)


def test_an_overdeep_opening_limits_only_its_own_body() -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    fixture.openings[digest(effect)] = nested(70)
    result = fixture.evaluate()
    for item in result["statements"]:
        integrity = item["dimensions"]["integrity"]
        if item["record_hash"] == digest(effect):
            assert outcome(integrity["body"]) == ("unresolved", ["resource_limit"])
        else:
            assert integrity["state"] == "supported"
    for name in ("source", "binding", "authority"):
        assert dimension(result, name)["state"] == "supported"


def test_an_invalid_evaluation_raises() -> None:
    fixture = Fixture.load()
    fixture.evaluation = {"purpose": "current", "evaluated_at": -1}
    with pytest.raises(EvidenceSchemaError):
        fixture.evaluate()


@pytest.mark.parametrize(
    "change", [{"authority_versions": ["different-version"]}, {"authority_basis": []}]
)
def test_authority_outside_the_policy_is_rejected(change: dict) -> None:
    fixture = Fixture.load()
    fixture.rule("authorization").update(change)
    authority = dimension(fixture.evaluate(), "authority")
    assert outcome(authority) == ("rejected", ["authority_invalid"])


@pytest.mark.parametrize("decision", ["deny", "escalate"])
def test_a_lone_refusal_confers_no_permission(decision: str) -> None:
    fixture = Fixture.load()
    fixture.drop("observation", "effect")
    allow = fixture.find("authorization")
    body = fixture.body(allow)
    body["assertion"]["decision"] = decision
    fixture.sign(allow, body, replace_record=True)
    fixture.current()
    authority = dimension(fixture.evaluate(), "authority")
    assert outcome(authority) == ("rejected", ["authority_invalid"])


def test_the_pinned_snapshot_version_must_match() -> None:
    fixture = Fixture.load()
    fixture.drop("observation", "effect")
    allow = fixture.find("authorization")
    body = fixture.body(allow)
    body["assertion"]["authority_version"] = "different-snapshot-version"
    fixture.rule("authorization")["authority_versions"] = ["different-snapshot-version"]
    changed = fixture.sign(allow, body, replace_record=True)
    fixture.current()
    authority = statement(fixture.evaluate(), changed)["authority"]
    assert outcome(authority) == ("rejected", ["authority_invalid"])


@pytest.mark.parametrize(
    "change",
    [
        {"methods": ["https://example.test/other-method/v1"]},
        {"subject_namespace": "https://example.test/other-subject"},
    ],
)
def test_the_source_rule_must_match_exactly(change: dict) -> None:
    fixture = Fixture.load()
    fixture.rule("observation").update(change)
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("rejected", ["source_untrusted"])


def test_evidence_from_the_future_stays_unresolved() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    body["source"]["observed_at"] = fixture.evaluation["evaluated_at"] + 1
    fixture.verifiers[SNAPSHOT_METHOD] = LAX_VERIFIER
    fixture.historical(fixture.sign(dispatch, body))
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("unresolved", ["freshness_unknown"])


@pytest.mark.parametrize("field", ["authority", "claim"])
def test_facts_must_restate_the_opened_body(field: str) -> None:
    def misstate(source: EvidenceSourceInput) -> EvidenceSourceResult:
        result = verify_anything(source)
        result["facts"][field] = {} if field == "claim" else []
        return result

    fixture = Fixture.load()
    fixture.verifiers[SNAPSHOT_METHOD] = replace(LAX_VERIFIER, verify=misstate)
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("rejected", ["source_untrusted"])


def test_support_must_cite_a_source_artifact() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    binding = fixture.artifact({"transport": "binding-only"})
    body["basis"].append({"relation": "binding", "kind": "artifact", "hash": binding})
    fixture.historical(fixture.sign(dispatch, body))
    fixture.verifiers[SNAPSHOT_METHOD] = replace(
        LAX_VERIFIER, verify=lambda source: {**verify_anything(source), "basis": [binding]}
    )
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("rejected", ["source_untrusted"])


def test_the_receiver_checks_a_snapshot_version_itself() -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = fixture.body(effect)
    body["assertion"]["version"] = {"kind": "snapshot", "value": "sha256:" + "f" * 64}
    changed = fixture.sign(effect, body, replace_record=True)
    fixture.verifiers[SNAPSHOT_METHOD] = LAX_VERIFIER
    result = fixture.evaluate()
    source = statement(result, changed)["source"]
    assert outcome(source) == ("rejected", ["dependency_invalid"])
    assert dimension(result, "effect")["state"] == "unresolved"


def test_a_declared_source_uses_the_declared_method() -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    body = fixture.body(request)
    body["source"]["method"] = "https://example.test/custom-declared/v1"
    fixture.rule("request")["methods"] = [body["source"]["method"]]
    fixture.request_hash = digest(fixture.sign(request, body))
    fixture.current()
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("rejected", ["schema_invalid"])


def test_an_effect_must_join_the_selected_delivery() -> None:
    fixture = Fixture.load()
    fixture.verifiers[SNAPSHOT_METHOD] = LAX_VERIFIER
    response = fixture.find("observation", "response")
    response_body = fixture.body(response)
    response_body["assertion"]["delivery"]["id"] = "another-delivery"
    changed = fixture.sign(response, response_body)
    effect = fixture.find("effect")
    body = fixture.body(effect)
    body["assertion"]["binding"]["observation_record"] = digest(changed)
    fixture.sign(effect, body, replace_record=True)
    result = fixture.evaluate()
    (destination,) = result["request"]["destination_states"]
    assert destination["source"]["state"] == "supported"
    assert outcome(dimension(result, "effect")) == ("unresolved", ["effect_unbound"])


@pytest.mark.parametrize(
    ("condition", "reason"),
    [
        ("explicit-gap", "coverage_gap"),
        ("missing-invocation", "target_mismatch"),
        ("exclusive-start", "target_mismatch"),
    ],
)
def test_the_receiver_checks_coverage_itself(condition: str, reason: str) -> None:
    fixture = Fixture.load("coverage-complete")
    fixture.verifiers[SNAPSHOT_METHOD] = LAX_VERIFIER
    coverage = fixture.find("coverage")
    body = fixture.body(coverage)
    assertion = body["assertion"]
    if condition == "explicit-gap":
        assertion["gaps"].append({"reason": "known omission"})
    elif condition == "missing-invocation":
        other = {**assertion["expected"][0], "id": "unrelated-event"}
        assertion["expected"] = assertion["captured"] = [other]
    else:
        assertion["start"] = "5"
    changed = fixture.sign(coverage, body, replace_record=True)
    result = fixture.evaluate()
    assert outcome(statement(result, changed)["coverage"]) == ("rejected", [reason])
    assert result["request"]["reliance"]["accepted"] is False


@pytest.mark.parametrize(("policy", "reason"), [(None, "policy_missing"), ({}, "policy_invalid")])
def test_without_a_valid_policy_nothing_is_trusted(policy: object, reason: str) -> None:
    fixture = Fixture.load()
    fixture.policy = policy
    result = fixture.evaluate()
    assert result["policy"] is None
    assert outcome(dimension(result, "source")) == ("unresolved", [reason])
    assert result["request"]["reliance"] == {"accepted": False, "deficient": ["source"]}


@pytest.mark.parametrize("known", ["raises", "unknown"])
def test_an_unusable_cursor_order_only_affects_coverage(known: str) -> None:
    def compare(_a: str, _b: str) -> int | None:
        if known == "raises":
            raise RuntimeError("native cursor unavailable")
        return None

    fixture = Fixture.load("coverage-complete")
    assert dimension(fixture.evaluate(), "coverage")["state"] == "supported"
    fixture.verifiers[SNAPSHOT_METHOD] = replace(SNAPSHOT_VERIFIER, compare_cursors=compare)
    result = fixture.evaluate()
    assert outcome(dimension(result, "coverage")) == ("unresolved", ["dependency_missing"])
    for name in ("source", "binding", "authority", "effect"):
        assert dimension(result, name)["state"] == "supported"


def test_a_window_from_another_cursor_contract_is_unresolved() -> None:
    fixture = Fixture.load("coverage-complete")
    method = "https://atrib.dev/conformance/method/other-cursor-contract-v1"
    coverage = fixture.find("coverage")
    body = fixture.body(coverage)
    body["source"]["method"] = method
    fixture.rule("coverage")["methods"] = [method]
    fixture.verifiers[method] = SNAPSHOT_VERIFIER
    changed = fixture.seal(coverage, body)
    result = statement(fixture.evaluate(), changed)["coverage"]
    assert outcome(result) == ("unresolved", ["dependency_missing"])


def test_a_source_key_may_differ_from_the_signer_if_pinned() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    seed = b"\x08" * 32
    ref = refs(body, "source")[0]
    wrapper = json.loads(fixture.artifacts[ref["hash"]])
    wrapper["signer_key"] = base64url_encode(get_public_key(seed))
    signature = Ed25519PrivateKey.from_private_bytes(seed).sign(jcs(wrapper["payload"]))
    wrapper["signature"] = base64url_encode(signature)
    ref["hash"] = fixture.artifact(wrapper)
    rule = fixture.rule("observation")
    rule["source_keys"].append(wrapper["signer_key"])
    fixture.historical(fixture.sign(dispatch, body, replace_record=True))
    assert fixture.evaluate()["request"]["reliance"]["accepted"] is True
    rule["source_keys"].remove(wrapper["signer_key"])
    assert dimension(fixture.evaluate(), "source")["state"] == "rejected"


@pytest.mark.parametrize("reason", ["signature_invalid", "opening_mismatch"])
def test_the_selected_dispatch_reports_its_integrity_failure(reason: str) -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    if reason == "signature_invalid":
        fixture.records.remove(dispatch)
        forged = {**dispatch, "signature": base64url_encode(b"\x09" * 64)}
        fixture.records.append(forged)
        fixture.openings[digest(forged)] = body
        fixture.historical(forged)
    else:
        body["assertion"]["descriptor"]["operation"] = "changed"
        fixture.openings[digest(dispatch)] = body
    assert outcome(dimension(fixture.evaluate(), "source")) == ("rejected", [reason])


def test_an_untrusted_or_missing_dispatch_is_told_apart() -> None:
    fixture = Fixture.load()
    fixture.policy["rules"].remove(fixture.rule("observation"))
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("rejected", ["source_untrusted"])
    fixture = Fixture.load()
    fixture.evaluation["dispatch_record"] = "sha256:" + "f" * 64
    source = dimension(fixture.evaluate(), "source")
    assert outcome(source) == ("unresolved", ["dependency_missing"])


@pytest.mark.parametrize("condition", ["missing", "invalid", "invalid-undisclosed"])
def test_binding_artifacts_are_checked_before_the_adapter(condition: str) -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    binding = digest({"native_binding": "required"})
    disclosure = digest({"disclosure": "optional"})
    body["basis"] += [
        {"relation": "binding", "kind": "artifact", "hash": binding},
        {"relation": "captured", "kind": "artifact", "hash": disclosure},
    ]
    changed = fixture.seal(dispatch, body)
    fixture.historical(changed)

    def needs_binding(source: EvidenceSourceInput) -> EvidenceSourceResult:
        if binding in source.artifacts:
            return verify_snapshot(source)
        return {"state": "unresolved", "reasons": ["dependency_missing"], "basis": []}

    fixture.verifiers[SNAPSHOT_METHOD] = replace(SNAPSHOT_VERIFIER, verify=needs_binding)
    if condition != "missing":
        fixture.artifacts[binding] = b"malformed"
    if condition != "invalid-undisclosed":
        fixture.artifact({"disclosure": "optional"})
    result = fixture.evaluate()
    source = statement(result, changed)["source"]
    missing = condition == "missing"
    assert source["state"] == ("unresolved" if missing else "rejected")
    assert ("dependency_missing" if missing else "dependency_invalid") in source["reasons"]
    assert result["request"]["reliance"]["accepted"] is False


@pytest.mark.parametrize(
    ("allow_state", "expected"),
    [("applicable", "conflict"), ("expired", "rejected"), ("out-of-scope", "rejected")],
)
def test_only_an_applicable_allow_contradicts_a_deny(allow_state: str, expected: str) -> None:
    fixture = Fixture.load()
    fixture.drop("observation", "effect")
    fixture.current()
    allow = fixture.find("authorization")
    deny = fixture.body(allow)
    deny["assertion"]["decision"] = "deny"
    fixture.sign(allow, deny)
    body = fixture.body(allow)
    issuer = allow
    if allow_state == "expired":
        body["assertion"]["expires_at"] = fixture.evaluation["evaluated_at"]
    if allow_state == "out-of-scope":
        key = base64url_encode(get_public_key(b"\x08" * 32))
        issuer = {**allow, "creator_key": key}
        rule = copy.deepcopy(fixture.rule("authorization"))
        rule["signer_keys"] = [key]
        rule["authorized_descriptors"][0]["operation"] = "outside-approved-scope"
        fixture.policy["rules"].append(rule)
    fixture.records.remove(allow)
    fixture.sign(issuer, body)
    assert dimension(fixture.evaluate(), "authority")["state"] == expected


@pytest.mark.parametrize("kind", ["request", "authorization", "report"])
def test_a_declared_timestamp_is_rejected_on_both_sides(kind: str) -> None:
    fixture = Fixture.load()
    record = fixture.find(kind)
    body = fixture.body(record)
    body["source"]["observed_at"] = fixture.evaluation["evaluated_at"]
    signed = fixture.sign(record, body)
    integrity = statement(fixture.evaluate(), signed)["integrity"]
    assert outcome(integrity["body"]) == ("rejected", ["schema_invalid"])
    with pytest.raises(EvidenceSchemaError):
        commit_evidence_body(kind, body)


def test_a_policy_may_ask_for_integrity_alone() -> None:
    fixture = Fixture.load()
    fixture.policy = {"id": "integrity-only", "rules": [], "required": []}
    result = fixture.evaluate()
    assert dimension(result, "source")["state"] == "rejected"
    assert dimension(result, "authority")["state"] != "supported"
    assert result["request"]["reliance"] == {"accepted": True, "deficient": []}


@pytest.mark.parametrize(
    ("changes", "expected"),
    [
        ({"native_invocation": "different"}, ("conflict", ["source_conflict"])),
        ({"delivery": "other", "execution": "other"}, ("conflict", ["execution_mismatch"])),
        ({"delivery": "redelivery"}, ("supported", [])),
    ],
)
def test_other_accounts_of_the_same_occurrence(changes: dict, expected: tuple) -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    for name, value in changes.items():
        body["assertion"][name]["id"] = value
    fixture.seal(dispatch, body, replace_record=False)
    result = fixture.evaluate()
    assert outcome(dimension(result, "binding")) == expected
    if changes == {"delivery": "redelivery"}:
        assert len(result["request"]["execution"]["deliveries"]) == 2


def test_the_same_ids_from_another_source_do_not_conflict() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    rule = next(
        copy.deepcopy(rule)
        for rule in fixture.policy["rules"]
        if rule["type"] == dispatch["event_type"] and rule["source"] == body["source"]["identity"]
    )
    body["source"]["identity"]["id"] = "other-source"
    body["assertion"]["execution"]["id"] = "other-execution"
    fixture.policy["rules"].append({**rule, "source": body["source"]["identity"]})
    fixture.seal(dispatch, body, replace_record=False)
    assert dimension(fixture.evaluate(), "binding")["state"] == "supported"


@pytest.mark.parametrize("single", [True, False])
def test_the_observation_method_decides_destination_conflicts(single: bool) -> None:
    fixture = Fixture.load()
    query = "https://atrib.dev/conformance/method/destination-query-v1"
    fixture.verifiers[SNAPSHOT_METHOD] = replace(
        SNAPSHOT_VERIFIER, single_destination_per_delivery=single
    )
    fixture.verifiers[query] = replace(
        SNAPSHOT_VERIFIER, single_destination_per_delivery=not single
    )
    effect = fixture.find("effect")
    first = fixture.body(effect)
    first["source"]["method"] = query
    fixture.rule("effect")["methods"] = [query]
    changed_effect = fixture.seal(effect, first)
    response = fixture.find("observation", "response")
    other = fixture.body(response)
    other["assertion"]["destination_request"]["id"] = "second-destination-request"
    other_response = fixture.seal(response, other, replace_record=False)
    second = fixture.body(changed_effect)
    second["assertion"]["binding"] = {
        "observation_record": digest(other_response),
        "destination_request": other["assertion"]["destination_request"],
    }
    fixture.seal(changed_effect, second, replace_record=False)
    result = fixture.evaluate()
    expected = "conflict" if single else "supported"
    assert dimension(result, "binding")["state"] == expected
    assert dimension(result, "effect")["state"] == expected


@pytest.mark.parametrize("single", [True, False])
def test_response_destinations_conflict_without_a_dispatch_id(single: bool) -> None:
    fixture = Fixture.load("F11-single-destination-without-dispatch-id")
    dispatch = fixture.find("observation", "dispatch")
    assert "destination_request" not in fixture.body(dispatch)["assertion"]
    for method in {method for rule in fixture.policy["rules"] for method in rule["methods"]}:
        if method != DECLARED_METHOD:
            fixture.verifiers[method] = replace(
                SNAPSHOT_VERIFIER,
                single_destination_per_delivery=method == SNAPSHOT_METHOD and single,
            )
    result = fixture.evaluate()
    expected = ("conflict", ["source_conflict"]) if single else ("supported", [])
    assert outcome(dimension(result, "binding")) == expected
    assert dimension(result, "effect")["state"] == expected[0]


@pytest.mark.parametrize(
    ("change", "record_outcome", "body_outcome"),
    [
        ({"timestamp": 1_700_000_500_000}, ("rejected", ["schema_invalid"]), None),
        (
            {"event_type": "not-an-absolute-uri"},
            ("rejected", ["schema_invalid"]),
            ("unresolved", ["unknown_type"]),
        ),
        (
            {"event_type": "urn:example:unknown-evidence"},
            ("supported", []),
            ("unresolved", ["unknown_type"]),
        ),
    ],
)
def test_record_shape_is_reported_apart_from_its_signature(
    change: dict, record_outcome: tuple, body_outcome: tuple | None
) -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    signed = fixture.sign({**request, **change}, fixture.body(request))
    integrity = statement(fixture.evaluate(), signed)["integrity"]
    assert outcome(integrity["record"]) == record_outcome
    if body_outcome is not None:
        assert outcome(integrity["body"]) == body_outcome


def test_repeated_records_count_once() -> None:
    fixture = Fixture.load()
    expected = fixture.evaluate()
    fixture.records += [dict(reversed(record.items())) for record in fixture.records]
    assert fixture.evaluate() == expected


def test_a_tampered_copy_does_not_taint_the_original() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    tampered = {**dispatch, "signature": base64url_encode(b"\x04" * 64)}
    fixture.records.append(tampered)
    fixture.openings[digest(tampered)] = fixture.body(dispatch)
    forward = fixture.evaluate()
    fixture.records.reverse()
    assert fixture.evaluate() == forward
    good = statement(forward, dispatch)["integrity"]["record"]
    bad = statement(forward, tampered)["integrity"]["record"]
    assert good["state"] == "supported"
    assert outcome(bad) == ("rejected", ["signature_invalid"])


def test_history_must_cite_an_authorization() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    for ref in refs(body, "authority", "record"):
        ref["hash"] = fixture.request_hash
    fixture.historical(fixture.seal(dispatch, body, replace_record=False))
    authority = dimension(fixture.evaluate(), "authority")
    assert outcome(authority) == ("rejected", ["dependency_invalid"])


# ── Python-specific input ────────────────────────────────────────────────


def test_numbers_are_read_as_doubles_like_the_typescript_receiver() -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    body = fixture.body(request)
    body["assertion"]["descriptor"]["parameters"] = 12345678901234567000.0
    signed = fixture.sign(request, body)
    # A sender's JSON spells the same double as a long integer.
    body["assertion"]["descriptor"]["parameters"] = 12345678901234567890
    fixture.openings[digest(signed)] = body
    integrity = statement(fixture.evaluate(), signed)["integrity"]
    assert integrity["state"] == "supported"
    fixture.records.append({**signed, "timestamp": 2**70})
    assert len(fixture.evaluate()["statements"]) == len(fixture.records)


@pytest.mark.parametrize("value", [float("nan"), 10**400, (1, 2), b"x", {1: 2}])
def test_values_outside_json_raise(value: object) -> None:
    fixture = Fixture.load()
    fixture.openings["unused"] = value
    with pytest.raises(TypeError, match="JSON values required"):
        fixture.evaluate()


@pytest.mark.parametrize(
    "basis",
    [
        [None, 1, "x"],
        [{"relation": "source"}, {"relation": "source", "kind": "record", "hash": []}],
        [{"relation": "source", "hash": "\ud800"}, {"relation": "source", "hash": "\udfff"}],
        {"relation": "source"},
    ],
)
def test_a_garbled_body_is_rejected_without_raising(basis: object) -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = {**fixture.body(effect), "basis": basis}
    fixture.openings[digest(effect)] = body
    integrity = statement(fixture.evaluate(), effect)["integrity"]
    assert outcome(integrity["body"]) == ("rejected", ["schema_invalid"])


def test_matches_is_a_partial_comparison() -> None:
    assert matches({"a": [{"b": 1, "c": 2}]}, {"a": [{"b": 1}]})
    assert not matches({"a": [1, 2]}, {"a": [1]})
    assert not matches({"a": True}, {"a": 1})
    assert not matches({}, {"a": None})
