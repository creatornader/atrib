# SPDX-License-Identifier: Apache-2.0
"""Conformance tests for spec/conformance/person-machine (§1.13, D193 to D195).

Port of ``packages/verify/test/conformance-person-machine.test.ts``. Every
case in the manifest runs: statement validity, the person walk, rule 4
revoker authorization, the join code and the approval walk, except the device
bindings (§1.13.13, D198), which this package does not check yet. The corpus
files are fixtures and are never modified.
"""

from __future__ import annotations

import copy
import json
import random
from pathlib import Path
from typing import Any

import pytest

from atrib import (
    evaluate_approval_keys,
    evaluate_delegation,
    evaluate_person,
    evaluate_revoker_authorization,
    join_code,
    join_commitment,
    normalize_join_code,
    resolve_delegation_revocations,
    statement_errors,
    statement_hash,
)
from atrib.encoding import base64url_decode

ROOT = Path(__file__).resolve().parents[3] / "spec" / "conformance" / "person-machine"
MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))
CASES: list[dict[str, Any]] = [
    json.loads((ROOT / entry["file"]).read_text(encoding="utf-8")) for entry in MANIFEST["cases"]
]
BY_NAME = {case["name"]: case for case in CASES}
FAMILIES = ("statement", "walk", "revoker", "join", "approval")
# In the README's "Not built yet" table; the port moves it to FAMILIES.
NOT_BUILT = ("binding",)


def family(name: str) -> list[Any]:
    return [pytest.param(case, id=case["name"]) for case in CASES if case["family"] == name]


def test_every_case_belongs_to_a_named_family() -> None:
    assert len(CASES) == len(list((ROOT / "cases").glob("*.json")))
    assert {case["family"] for case in CASES} == {*FAMILIES, *NOT_BUILT}


def respelled(revocation: dict[str, Any]) -> dict[str, Any]:
    """The same revocation with another base64url spelling of its revoked_key."""
    alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    key = revocation["revoked_key"]
    alias = key[:-1] + alphabet[alphabet.index(key[-1]) + 1]
    assert base64url_decode(alias) == base64url_decode(key)
    return {**revocation, "revoked_key": alias}


def shuffled(case: dict[str, Any], rounds: int) -> list[list[object]]:
    """The statements reversed, then doubled with copies and shuffled."""
    base = case["input"]["statements"]
    rng = random.Random(case["name"])
    orders = [list(reversed(base))]
    for _ in range(rounds):
        doubled = [*base, *copy.deepcopy(base)]
        rng.shuffle(doubled)
        orders.append(doubled)
    return orders


@pytest.mark.parametrize("case", family("statement"))
def test_statement(case: dict[str, Any]) -> None:
    statement, expected = case["input"]["statement"], case["expected"]
    if expected["payload_utf8"] is None:
        with pytest.raises(ValueError):
            statement_hash(statement)
    else:
        payload = base64url_decode(statement["payload"])
        # The corpus text has no byte order mark, as TextDecoder drops one.
        assert payload.decode("utf-8-sig") == expected["payload_utf8"]
        assert statement_hash(statement) == expected["statement_hash"]
    assert statement_errors(statement) == expected["errors"]


@pytest.mark.parametrize("case", family("walk"))
def test_person_walk(case: dict[str, Any]) -> None:
    given = case["input"]
    # The base order, then orders and repeats that must not change the result.
    for statements in [given["statements"], *shuffled(case, 5)]:
        outcome = evaluate_person(
            given["record"],
            given["genesis_record"],
            given["certificates"],
            statements,
            anchors=given["anchors"],
            revocations=given["revocations"],
            record_log_index=given["record_log_index"],
            trusted_time_ms=given["trusted_time_ms"],
        )
        assert outcome == case["expected"]["person"]
    outcome = evaluate_person(
        given["record"],
        given["genesis_record"],
        given["certificates"],
        given["statements"],
        anchors=given["anchors"],
        revocations=[respelled(r) for r in given["revocations"]],
        record_log_index=given["record_log_index"],
        trusted_time_ms=given["trusted_time_ms"],
    )
    assert outcome == case["expected"]["person"]


@pytest.mark.parametrize("case", family("revoker"))
def test_rule_4_revoker(case: dict[str, Any]) -> None:
    given = case["input"]
    for revocation in (given["revocation_record"], respelled(given["revocation_record"])):
        result = evaluate_revoker_authorization(revocation, [], given["statements"])
        assert result == case["expected"]


@pytest.mark.parametrize("case", family("join"))
def test_join_code(case: dict[str, Any]) -> None:
    given, expected = case["input"], case["expected"]
    machine_nonce = bytes.fromhex(given["machine_nonce_hex"])
    holder_nonce = bytes.fromhex(given["holder_nonce_hex"])
    commitment = join_commitment(given["join_request"], machine_nonce)
    assert commitment == expected["commitment"]
    code = join_code(commitment, holder_nonce, given["join_request"], machine_nonce)
    assert code == expected["code"]
    assert normalize_join_code(given["typed_code"]) == expected["normalized_typed_code"]


@pytest.mark.parametrize("case", family("approval"))
def test_approval_walk(case: dict[str, Any]) -> None:
    given = case["input"]
    for statements in [given["statements"], *shuffled(case, 3)]:
        chains = evaluate_approval_keys(statements, anchors=given["anchors"])
        assert chains == case["expected"]["chains"]


def test_resolution_sorts_rule_4_records_into_accepted_unresolved_and_rejected() -> None:
    def record(name: str) -> dict[str, Any]:
        found: dict[str, Any] = BY_NAME[name]["input"]["revocation_record"]
        return found

    resolution = resolve_delegation_revocations(
        [
            {"record": record("rule4-authorized"), "log_index": 5},
            {"record": record("rule4-unresolved-with-standing"), "log_index": 3},
            {"record": record("rule4-stranger-unresolvable"), "log_index": 4},
        ],
        [],
        statements=BY_NAME["rule4-authorized"]["input"]["statements"],
    )
    assert [(a["log_index"], a["rule"]) for a in resolution["accepted"]] == [
        (5, "person_via_machine_statement")
    ]
    assert [u["log_index"] for u in resolution["unresolved"]] == [3]
    # The same key also has an accepted revocation.
    assert resolution["unresolved_keys"] == frozenset()
    assert [(r["log_index"], r["reason"]) for r in resolution["rejected"]] == [
        (4, "unauthorized_revoker")
    ]


def test_an_unresolved_principal_revocation_reports_revoked_none() -> None:
    given = BY_NAME["walk-valid-depth1"]["input"]
    principal = given["certificates"][0]["principal_key"]
    unresolved = evaluate_delegation(
        given["record"], None, given["certificates"], unresolved_keys={principal}
    )
    assert unresolved["depth"] == 1
    assert unresolved["revoked"] is None
    both = evaluate_delegation(
        given["record"],
        None,
        given["certificates"],
        revoked_keys={principal},
        unresolved_keys={principal},
    )
    assert both["revoked"] is True
