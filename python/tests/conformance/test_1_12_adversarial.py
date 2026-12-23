# SPDX-License-Identifier: Apache-2.0
"""Adversarial receiver tests for source-bound evidence (§1.12).

Port of ``packages/verify/test/source-bound-adversarial.test.ts``. Each test
changes one statement, signs it and its source proof again, and checks that
the receiver still refuses the false conclusion.
"""

from __future__ import annotations

import pytest
from source_bound_corpus import digest
from source_bound_reference import Fixture, refs, statement

from atrib import DECLARED_METHOD, EvidenceSetResult

MISSING = "sha256:" + "0" * 64


def state_of(result: EvidenceSetResult, dimension: str) -> str:
    assert result["request"] is not None
    return result["request"]["dimensions"][dimension]["state"]


def cite_allow(fixture: Fixture, allow: dict) -> None:
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    next(ref for ref in body["basis"] if ref["relation"] == "authority")["hash"] = digest(allow)
    fixture.historical(fixture.seal(dispatch, body))


def refused(fixture: Fixture) -> EvidenceSetResult:
    result = fixture.evaluate()
    assert result["request"] is not None
    assert result["request"]["reliance"]["accepted"] is False
    return result


@pytest.mark.parametrize("opening", [None, []])
def test_a_signed_non_object_opening_is_rejected(opening: object) -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    fixture.records, fixture.openings = [], {}
    signed = fixture.sign(request, opening)
    fixture.request_hash = digest(signed)
    dimensions = statement(fixture.evaluate(), signed)
    assert dimensions["integrity"]["body"]["state"] == "rejected"
    assert dimensions["source"]["state"] == "rejected"


def test_an_allow_for_another_request_does_not_count() -> None:
    fixture = Fixture.load()
    request = fixture.find("request")
    other = {**fixture.body(request), "nonce": "AQEBAQEBAQEBAQEBAQEBAQ"}
    other_request = fixture.seal(request, other, replace_record=False)
    allow = fixture.find("authorization")
    body = fixture.body(allow)
    body["target"]["record_hash"] = digest(other_request)
    cite_allow(fixture, fixture.seal(allow, body))
    assert state_of(refused(fixture), "authority") != "supported"


def test_a_missing_authority_dependency_stays_unresolved() -> None:
    fixture = Fixture.load()
    allow = fixture.find("authorization")
    body = fixture.body(allow)
    body["basis"].append({"relation": "authority", "kind": "artifact", "hash": MISSING})
    cite_allow(fixture, fixture.seal(allow, body))
    assert state_of(refused(fixture), "authority") == "unresolved"


def test_an_effect_with_another_subject_does_not_join() -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = fixture.body(effect)
    body["subject"]["id"] = "other-invocation"
    changed = fixture.seal(effect, body)
    result = refused(fixture)
    assert statement(result, changed)["binding"]["state"] == "rejected"
    assert state_of(result, "effect") != "supported"


@pytest.mark.parametrize("valid", [True, False])
def test_a_snapshot_version_must_be_the_payload_hash(valid: bool) -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = fixture.body(effect)
    assertion = body["assertion"]
    payload = fixture.artifact({"object": assertion["object"], "state": assertion["state"]})
    assertion["payload_hash"] = payload
    assertion["version"] = {"kind": "snapshot", "value": payload if valid else "arbitrary"}
    body["basis"].append({"relation": "source", "kind": "artifact", "hash": payload})
    fixture.seal(effect, body)
    assert (state_of(fixture.evaluate(), "effect") == "supported") is valid


def test_a_declared_effect_is_not_destination_evidence() -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = fixture.body(effect)
    body["source"].update(kind="declared", method=DECLARED_METHOD)
    del body["source"]["observed_at"]
    body["basis"] = []
    fixture.rule("effect")["methods"] = [DECLARED_METHOD]
    fixture.seal(effect, body)
    assert state_of(refused(fixture), "effect") != "supported"


def test_native_state_must_agree_with_the_payload() -> None:
    fixture = Fixture.load()
    effect = fixture.find("effect")
    body = fixture.body(effect)
    body["assertion"]["state"] = {"invented": True}
    fixture.seal(effect, body)
    result = fixture.evaluate()
    assert result["request"] is not None
    assert result["request"]["destination_states"] == []
    assert state_of(result, "effect") != "supported"


def test_complete_coverage_needs_captured_basis() -> None:
    fixture = Fixture.load("coverage-complete")
    coverage = fixture.find("coverage")
    body = fixture.body(coverage)
    body["basis"] = [ref for ref in body["basis"] if ref["relation"] != "captured"]
    fixture.seal(coverage, body)
    assert refs(body, "captured") == []
    assert state_of(refused(fixture), "coverage") != "supported"


def test_conflicting_descriptors_for_one_delivery_are_reported() -> None:
    fixture = Fixture.load()
    response = fixture.find("observation", "response")
    body = fixture.body(response)
    body["assertion"]["descriptor"]["resource"]["id"] = "production"
    fixture.seal(response, body, replace_record=False)
    assert state_of(refused(fixture), "binding") == "conflict"


def test_an_authorization_cannot_be_selected_as_the_request() -> None:
    fixture = Fixture.load()
    fixture.request_hash = digest(fixture.find("authorization"))
    fixture.current()
    fixture.policy["required"] = ["source"]
    assert fixture.evaluate()["request"] is None


def test_a_missing_binding_dependency_stays_unresolved() -> None:
    fixture = Fixture.load()
    dispatch = fixture.find("observation", "dispatch")
    body = fixture.body(dispatch)
    body["basis"].append({"relation": "binding", "kind": "artifact", "hash": MISSING})
    fixture.historical(fixture.seal(dispatch, body))
    assert state_of(refused(fixture), "binding") == "unresolved"


@pytest.mark.parametrize("reverse", [False, True])
def test_an_extra_expected_dependency_is_not_ignored(reverse: bool) -> None:
    fixture = Fixture.load("coverage-complete")
    coverage = fixture.find("coverage")
    body = fixture.body(coverage)
    body["basis"].append({"relation": "expected", "kind": "artifact", "hash": MISSING})
    if reverse:
        body["basis"].reverse()
    fixture.seal(coverage, body)
    assert state_of(refused(fixture), "coverage") == "unresolved"


@pytest.mark.parametrize(
    ("case", "kind", "relation", "dimension"),
    [
        ("C01-complete", "authorization", "authority", "authority"),
        ("coverage-complete", "coverage", "expected", "coverage"),
    ],
)
def test_the_artifact_size_limit_applies_before_parsing(
    case: str, kind: str, relation: str, dimension: str
) -> None:
    fixture = Fixture.load(case)
    record = fixture.find(kind)
    body = fixture.body(record)
    oversized = fixture.artifact({"padding": "x" * 1_048_576})
    body["basis"].append({"relation": relation, "kind": "artifact", "hash": oversized})
    signed = fixture.seal(record, body)
    if kind == "authorization":
        cite_allow(fixture, signed)
    result = fixture.evaluate()
    assert state_of(result, dimension) == "unresolved"
    assert "resource_limit" in statement(result, signed)[dimension]["reasons"]
