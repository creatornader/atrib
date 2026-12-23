# SPDX-License-Identifier: Apache-2.0
"""The §1.12 corpus reader refuses anything its hashes do not cover.

Port of ``packages/verify/test/source-bound-corpus-reader.test.ts``.
"""

from __future__ import annotations

import json
import shutil
from pathlib import Path

import pytest
from source_bound_corpus import CORPUS, load_case

C01 = CORPUS / "cases" / "C01-complete.json"


@pytest.fixture
def copy_of_corpus(tmp_path: Path) -> Path:
    (tmp_path / "cases").mkdir()
    shutil.copytree(CORPUS / "objects", tmp_path / "objects")
    shutil.copy(C01, tmp_path / "cases" / "case.json")
    return tmp_path


def _rewrite(path: Path, change) -> None:
    value = json.loads(path.read_text(encoding="utf-8"))
    change(value)
    path.write_text(json.dumps(value), encoding="utf-8")


def test_materializes_references() -> None:
    data = load_case(C01)["input"]
    assert all(isinstance(record, dict) for record in data["records"])
    assert all(isinstance(opening, dict) for opening in data["openings"].values())
    assert all(not value.startswith("sha256:") for value in data["artifacts"].values())
    assert isinstance(data["policy"], dict) and isinstance(data["evaluation"], dict)


def test_rejects_a_reference_without_a_store(tmp_path: Path) -> None:
    case = tmp_path / "corpus" / "cases" / "broken.json"
    case.parent.mkdir(parents=True)
    case.write_text(
        json.dumps(
            {"input": {"records": ["sha256:" + "0" * 64], "openings": {}, "artifacts": {}}}
        )
    )
    with pytest.raises(ValueError, match="Missing"):
        load_case(case)


def test_rejects_a_reference_missing_from_the_store(copy_of_corpus: Path) -> None:
    case = copy_of_corpus / "cases" / "case.json"
    _rewrite(case, lambda value: value["input"].update(records=["sha256:" + "0" * 64]))
    with pytest.raises(ValueError, match="Missing"):
        load_case(case)


@pytest.mark.parametrize("field", ["records", "policy", "artifacts"])
def test_rejects_malformed_references(copy_of_corpus: Path, field: str) -> None:
    case = copy_of_corpus / "cases" / "case.json"
    load_case(case)
    changes = {
        "records": ["../../outside.json"],
        "policy": "sha256:../../outside",
        "artifacts": {"$type": "atrib-artifact-map/1", "$ref": "sha256:../x"},
    }
    _rewrite(case, lambda value: value["input"].update({field: changes[field]}))
    with pytest.raises(ValueError, match="reference"):
        load_case(case)


def test_rejects_content_that_does_not_match_its_digest(copy_of_corpus: Path) -> None:
    case = copy_of_corpus / "cases" / "case.json"
    data = json.loads(case.read_text(encoding="utf-8"))["input"]
    objects = copy_of_corpus / "objects"

    json_store = objects / "json-values.json"
    original = json_store.read_bytes()
    record = data["records"][0][7:]
    _rewrite(json_store, lambda value: value["entries"].update({record: {"tampered": True}}))
    with pytest.raises(ValueError, match="JSON object digest mismatch"):
        load_case(case)
    json_store.write_bytes(original)

    maps = json.loads((objects / "artifact-maps.json").read_text(encoding="utf-8"))
    entries = maps["entries"][data["artifacts"]["$ref"][7:]]["entries"]
    reference = next(iter(entries.values()))[7:]
    _rewrite(
        objects / "artifacts.json", lambda value: value["entries"].update({reference: "AA=="})
    )
    with pytest.raises(ValueError, match="artifact digest mismatch"):
        load_case(case)
