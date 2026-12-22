# SPDX-License-Identifier: Apache-2.0
"""Conformance tests for spec/conformance/1.12 (source-bound evidence).

Runs every case in the manifest, as
``packages/verify/test/conformance-1.12.test.ts`` does. Receiver cases go
through :func:`atrib.verify_evidence_set` with the synthetic source adapter in
``source_bound_reference.py``. The three C19 executor cases are non-normative
examples of a host policy, so the model that runs them lives in this file and
not in the package.
"""

from __future__ import annotations

import copy
import json
import subprocess
import sys
from pathlib import Path

import pytest
from source_bound_corpus import CORPUS, digest, load_case
from source_bound_reference import evaluate_fixture, matches

from atrib import EVIDENCE_PREFIX, commit_evidence_body, valid_evidence_carrier

MANIFEST = json.loads((CORPUS / "manifest.json").read_text(encoding="utf-8"))
CASE_FILES = [item["file"] for item in MANIFEST["cases"]]


def exercise_retention(protected: bool, fail_retention: bool) -> dict:
    """Port of ``source-bound-executor-reference.ts``: a contract model only."""
    if fail_retention and protected:
        return {"refused": True, "gap": True, "handler_calls": 0}
    return {"refused": False, "gap": fail_retention, "handler_calls": 1}


def test_manifest_names_every_case_file() -> None:
    on_disk = sorted(f"cases/{path.name}" for path in (CORPUS / "cases").glob("*.json"))
    assert sorted(CASE_FILES) == on_disk
    assert len(on_disk) == 177


@pytest.mark.parametrize("file", CASE_FILES)
def test_case(file: str) -> None:
    fixture = load_case(CORPUS / file)
    data, expected = fixture["input"], dict(fixture["expected"])
    if data.get("mode") == "executor":
        assert exercise_retention(data["protected"], data["fail_retention"]) == expected
        return

    result = evaluate_fixture(data)
    by_hash = {item["record_hash"]: item for item in result["statements"]}
    assert len(by_hash) == len(result["statements"])
    if result["request"] is not None:
        for delivery in result["request"]["execution"]["deliveries"]:
            assert len(set(delivery["basis"])) == len(delivery["basis"])

    for wanted in expected.pop("statements", []):
        assert matches(by_hash[wanted["record_hash"]], wanted)
    invalid_kind = expected.pop("invalid_kind", None)
    if invalid_kind is None:
        assert matches(result, expected)
        return
    affected = {
        digest(record)
        for record in data["records"]
        if record["event_type"] == EVIDENCE_PREFIX + invalid_kind
    }
    assert affected
    for record_hash, item in by_hash.items():
        dimensions = item["dimensions"]
        body_state = dimensions["integrity"]["body"]["state"]
        if record_hash in affected:
            assert body_state == "rejected"
            assert dimensions["source"]["state"] == "rejected"
            assert "schema_invalid" in dimensions["source"]["reasons"]
        else:
            assert body_state == "supported"


def test_python_commits_the_same_bytes_as_the_typescript_producer() -> None:
    """The corpus records were signed by the TS generator. Recommitting each
    valid opening here must give the ``args_hash`` that TypeScript signed."""
    checked: set[str] = set()
    for file in CASE_FILES:
        data = load_case(CORPUS / file)["input"]
        if data.get("mode") == "executor":
            continue
        dimensions = {
            item["record_hash"]: item["dimensions"]["integrity"]["body"]["state"]
            for item in evaluate_fixture(data)["statements"]
        }
        for record in data["records"]:
            record_hash = digest(record)
            if dimensions[record_hash] != "supported":
                continue
            kind = record["event_type"].removeprefix(EVIDENCE_PREFIX)
            assert valid_evidence_carrier(record)
            assert commit_evidence_body(kind, data["openings"][record_hash]) == record["args_hash"]
            checked.add(kind)
    assert checked == {
        "request",
        "authorization",
        "observation",
        "report",
        "effect",
        "coverage",
    }


@pytest.mark.parametrize(
    "name",
    [
        "C01-complete",
        "C10-untrusted-injection",
        "C10-selected-untrusted-dispatch",
        "F06-destination-progression",
    ],
)
def test_record_order_does_not_change_the_result(name: str) -> None:
    data = load_case(CORPUS / "cases" / f"{name}.json")["input"]
    forward = evaluate_fixture(data)
    data["records"].reverse()
    assert evaluate_fixture(data) == forward


def test_evaluation_leaves_the_input_unchanged() -> None:
    data = load_case(CORPUS / "cases" / "C01-complete.json")["input"]
    before = copy.deepcopy(data)
    evaluate_fixture(data)
    assert data == before


def test_disclosed_bundle_replays_in_a_fresh_process(tmp_path: Path) -> None:
    data = load_case(CORPUS / "cases" / "C01-complete.json")["input"]
    bundle = tmp_path / "bundle.json"
    bundle.write_text(json.dumps(data), encoding="utf-8")
    script = (
        "import json, sys; sys.path.insert(0, sys.argv[1]);"
        "from source_bound_reference import evaluate_fixture;"
        "print(json.dumps(evaluate_fixture(json.load(open(sys.argv[2])))))"
    )
    replay = subprocess.run(
        [sys.executable, "-c", script, str(Path(__file__).parent), str(bundle)],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=True,
    )
    assert json.loads(replay.stdout) == evaluate_fixture(data)
