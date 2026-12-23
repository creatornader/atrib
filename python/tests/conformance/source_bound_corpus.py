# SPDX-License-Identifier: Apache-2.0
"""Reader for the spec/conformance/1.12 corpus.

Port of ``loadSourceBoundFixture`` in
``packages/verify/test/source-bound-corpus.ts``. Cases point into three
content-addressed stores. Every reference is checked against its hash before
use, and a missing, malformed or mismatched entry fails the read.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from pathlib import Path

from atrib import jcs

CORPUS = Path(__file__).resolve().parents[3] / "spec" / "conformance" / "1.12"
ARTIFACT_MAP = "atrib-artifact-map/1"
_REFERENCE_RE = re.compile(r"sha256:[0-9a-f]{64}")
_KEY_RE = re.compile(r"[0-9a-f]{64}")
_STORES = {
    "json": ("json-values.json", "atrib-conformance-json-values/1"),
    "artifacts": ("artifacts.json", "atrib-conformance-artifacts/1"),
    "maps": ("artifact-maps.json", "atrib-conformance-artifact-maps/1"),
}


def digest(value: object) -> str:
    return "sha256:" + hashlib.sha256(jcs(value)).hexdigest()


def is_reference(value: object) -> bool:
    return isinstance(value, str) and _REFERENCE_RE.fullmatch(value) is not None


def load_case(path: Path) -> dict:
    """Read one case and replace every reference with its checked value."""
    fixture = json.loads(path.read_text(encoding="utf-8"))
    data = fixture["input"]
    if data.get("mode") == "executor":
        return fixture
    store = _Store(path.parent.parent)

    def object_value(value: object, label: str) -> dict:
        if is_reference(value):
            value = store.json_value(value)
        if not isinstance(value, dict):
            raise ValueError(f"Invalid or unresolved conformance {label} reference")
        return value

    data["records"] = [object_value(record, "record") for record in data["records"]]
    data["openings"] = {
        record_hash: object_value(opening, f"opening {record_hash}")
        for record_hash, opening in data["openings"].items()
    }
    if "$type" in data["artifacts"]:
        data["artifacts"] = store.artifact_map(data["artifacts"])
    else:
        data["artifacts"] = {
            content_hash: store.artifact(value) if is_reference(value) else _base64(value)
            for content_hash, value in data["artifacts"].items()
        }
    for name in ("policy", "evaluation"):
        value = data.get(name)
        if isinstance(value, str) and value.startswith("sha256:"):
            if not is_reference(value):
                raise ValueError(f"Invalid conformance {name} reference")
            data[name] = store.json_value(value)
    return fixture


def _base64(value: object) -> str:
    try:
        assert isinstance(value, str)
        assert base64.b64encode(base64.b64decode(value, validate=True)).decode() == value
    except (AssertionError, ValueError) as exc:
        raise ValueError("Invalid or unresolved conformance artifact reference") from exc
    return value


class _Store:
    def __init__(self, root: Path) -> None:
        self.root = root
        self.cache: dict[str, dict] = {}

    def entries(self, name: str) -> dict:
        if name not in self.cache:
            file, expected = _STORES[name]
            try:
                parsed = json.loads((self.root / "objects" / file).read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise ValueError(f"Missing or invalid conformance store {file}") from exc
            if (
                not isinstance(parsed, dict)
                or set(parsed) != {"format", "entries"}
                or parsed["format"] != expected
                or not isinstance(parsed["entries"], dict)
            ):
                raise ValueError(f"Malformed conformance store {file}")
            if not all(_KEY_RE.fullmatch(key) for key in parsed["entries"]):
                raise ValueError(f"Invalid content key in conformance store {file}")
            self.cache[name] = parsed["entries"]
        return self.cache[name]

    def _entry(self, name: str, reference: str) -> object:
        entries = self.entries(name)
        if reference[7:] not in entries:
            raise ValueError(f"Missing conformance {name} object {reference}")
        return entries[reference[7:]]

    def json_value(self, reference: str) -> object:
        value = self._entry("json", reference)
        if digest(value) != reference:
            raise ValueError(f"Conformance JSON object digest mismatch for {reference}")
        return value

    def artifact(self, reference: str) -> str:
        encoded = _base64(self._entry("artifacts", reference))
        if hashlib.sha256(base64.b64decode(encoded)).hexdigest() != reference[7:]:
            raise ValueError(f"Conformance artifact digest mismatch for {reference}")
        return encoded

    def artifact_map(self, wrapper: dict) -> dict[str, str]:
        if (
            set(wrapper) != {"$type", "$ref"}
            or wrapper["$type"] != ARTIFACT_MAP
            or not is_reference(wrapper["$ref"])
        ):
            raise ValueError("Invalid conformance artifact-map reference")
        reference = wrapper["$ref"]
        stored = self._entry("maps", reference)
        if (
            not isinstance(stored, dict)
            or set(stored) != {"format", "entries"}
            or stored["format"] != ARTIFACT_MAP
            or not isinstance(stored["entries"], dict)
            or not all(map(is_reference, stored["entries"].values()))
        ):
            raise ValueError(f"Malformed conformance artifact map {reference}")
        artifacts = {name: self.artifact(ref) for name, ref in stored["entries"].items()}
        if digest(artifacts) != reference:
            raise ValueError(f"Materialized artifact map digest mismatch for {reference}")
        return artifacts
