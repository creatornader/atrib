# SPDX-License-Identifier: Apache-2.0
"""Synthetic source adapter and fixture helpers for the §1.12 tests.

Port of ``packages/verify/test/source-bound-reference.ts``. Its keys are
public and authenticate only this corpus's made-up source.
"""

from __future__ import annotations

import base64
import copy
import json
from dataclasses import dataclass, replace
from functools import cache

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from source_bound_corpus import CORPUS, digest, load_case

from atrib import (
    EVIDENCE_PREFIX,
    EvidenceSetResult,
    EvidenceSourceInput,
    EvidenceSourceResult,
    EvidenceSourceVerifier,
    base64url_decode,
    base64url_encode,
    get_public_key,
    jcs,
    sign_record,
    verify_evidence_set,
    verify_record,
)

_METHODS = "https://atrib.dev/conformance/method/"
SNAPSHOT_METHOD = f"{_METHODS}signed-snapshot-v1"
MULTI_DESTINATION_METHOD = f"{_METHODS}signed-snapshot-multiple-v1"
OTHER_CURSOR_METHOD = f"{_METHODS}signed-snapshot-other-cursor-v1"
UNKNOWN_CURSOR_METHOD = f"{_METHODS}signed-snapshot-unknown-cursor-v1"


def eq(a: object, b: object) -> bool:
    return jcs(a) == jcs(b)


def claim_of(body: dict) -> dict:
    return {name: value for name, value in body.items() if name not in ("nonce", "basis")}


def refs(body: dict, relation: str, kind: str = "artifact") -> list[dict]:
    return [ref for ref in body["basis"] if ref["relation"] == relation and ref["kind"] == kind]


def authority_of(body: dict) -> list[str]:
    return sorted(ref["hash"] for ref in refs(body, "authority", "record"))


def compare_cursors(a: str, b: str) -> int | None:
    try:
        return int(a) - int(b)
    except ValueError:
        return None


def verify_snapshot(source: EvidenceSourceInput) -> EvidenceSourceResult:
    body, artifacts = source.body, source.artifacts
    basis: list[str] = []

    def failure(state: str, reason: str) -> EvidenceSourceResult:
        return {"state": state, "reasons": [reason], "basis": basis}

    def parse(content_hash: object) -> dict:
        data = artifacts.get(str(content_hash))
        value = json.loads(data) if data is not None else None
        return value if isinstance(value, dict) else {}

    def payload(content_hash: str) -> dict | None:
        wrapper = parse(content_hash)
        if wrapper.get("signer_key") not in source.source_keys:
            return None
        key = Ed25519PublicKey.from_public_bytes(base64url_decode(wrapper["signer_key"]))
        try:
            key.verify(base64url_decode(wrapper["signature"]), jcs(wrapper["payload"]))
        except InvalidSignature:
            return None
        return wrapper["payload"]

    facts: dict | None = None
    for ref in refs(body, "source"):
        value = payload(ref["hash"])
        if (
            value is None
            or not eq(value.get("claim"), claim_of(body))
            or not eq(value.get("authority", []), authority_of(body))
        ):
            continue
        if facts is not None and not eq(facts, value):
            return failure("conflict", "source_conflict")
        facts = value
        basis.append(ref["hash"])
    if facts is None:
        return failure("rejected", "source_untrusted")
    claim = copy.deepcopy(facts["claim"])
    assertion = claim["assertion"]
    invalid = failure("rejected", "dependency_invalid")

    if "native_event_hash" in facts:
        event = parse(facts["native_event_hash"])
        if (
            not event
            or not eq(event.get("surface"), body["source"]["identity"])
            or not eq(event.get("id"), assertion.get("native_invocation"))
            or event.get("cursor") != facts.get("cursor")
            or not eq(event.get("assertion"), assertion)
        ):
            return invalid
    if "payload_hash" in assertion:
        raw = parse(assertion["payload_hash"])
        version = assertion["version"]
        if (
            not raw
            or not eq(raw.get("object"), assertion["object"])
            or not eq(raw.get("state"), assertion["state"])
            or (version["kind"] == "native" and raw.get("version") != version["value"])
        ):
            return invalid
        claim["assertion"] = {
            **assertion,
            "object": raw["object"],
            "state": raw["state"],
            "version": version
            if version["kind"] == "native"
            else {"kind": "snapshot", "value": assertion["payload_hash"]},
        }

    native_events: list[dict] | None = None
    if body["source"]["kind"] == "manifest":
        complete = True
        for relation in ("expected", "captured"):
            entries = refs(body, relation)
            complete = complete and bool(entries)
            for ref in entries:
                value = payload(ref["hash"])
                if value is None:
                    complete = False
                    continue
                if (
                    not eq(value.get("surface"), assertion["surface"])
                    or value.get("start") != assertion["start"]
                    or value.get("end") != assertion["end"]
                    or not eq(value.get("ids"), assertion[relation])
                ):
                    return invalid
                claim["assertion"] = {**claim["assertion"], relation: value["ids"]}
                events = value.get("native_events")
                if not isinstance(events, list):
                    complete = False
                    continue
                if native_events is not None and not eq(native_events, events):
                    return invalid
                native_events = events
                for entry in events:
                    event = parse(entry["hash"])
                    if not event or not eq(event.get("id"), entry["id"]):
                        return invalid
        if not complete:
            native_events = None

    result_facts = {"claim": claim, "authority": facts.get("authority", [])}
    if "cursor" in facts:
        result_facts["cursor"] = str(facts["cursor"])
    if "native_event_hash" in facts:
        result_facts["native_event_hash"] = facts["native_event_hash"]
    if native_events is not None:
        result_facts["native_events"] = native_events
    return {"state": "supported", "reasons": [], "basis": basis, "facts": result_facts}


SNAPSHOT_VERIFIER = EvidenceSourceVerifier(
    verify=verify_snapshot,
    compare_cursors=compare_cursors,
    single_destination_per_delivery=True,
)
FIXTURE_VERIFIERS = {
    SNAPSHOT_METHOD: SNAPSHOT_VERIFIER,
    MULTI_DESTINATION_METHOD: replace(SNAPSHOT_VERIFIER, single_destination_per_delivery=False),
    OTHER_CURSOR_METHOD: SNAPSHOT_VERIFIER,
    UNKNOWN_CURSOR_METHOD: replace(SNAPSHOT_VERIFIER, compare_cursors=lambda _a, _b: None),
}


def evaluate_fixture(data: dict) -> EvidenceSetResult:
    return verify_evidence_set(
        records=data["records"],
        openings=data["openings"],
        artifacts={
            content_hash: base64.b64decode(encoded)
            for content_hash, encoded in data["artifacts"].items()
        },
        policy=data.get("policy"),
        evaluation=data["evaluation"],
        request_hash=data.get("request_hash"),
        source_verifiers=FIXTURE_VERIFIERS,
        publication=data.get("publication"),
    )


@cache
def _public_seeds() -> dict[str, bytes]:
    seeds = [bytes([index]) * 32 for index in range(1, 9)]
    return {base64url_encode(get_public_key(seed)): seed for seed in seeds}


def seed_for(key: str) -> bytes:
    return _public_seeds()[key]


@dataclass
class Fixture:
    """One case, held in memory so a test can change it and sign again."""

    records: list[dict]
    openings: dict[str, object]
    artifacts: dict[str, bytes]
    policy: dict
    evaluation: dict
    request_hash: str
    verifiers: dict[str, EvidenceSourceVerifier]

    @classmethod
    def load(cls, name: str = "C01-complete") -> Fixture:
        data = load_case(CORPUS / "cases" / f"{name}.json")["input"]
        return cls(
            records=data["records"],
            openings=data["openings"],
            artifacts={
                content_hash: base64.b64decode(encoded)
                for content_hash, encoded in data["artifacts"].items()
            },
            policy=data["policy"],
            evaluation=data["evaluation"],
            request_hash=data["request_hash"],
            verifiers=dict(FIXTURE_VERIFIERS),
        )

    def evaluate(self) -> EvidenceSetResult:
        return verify_evidence_set(
            records=self.records,
            openings=self.openings,
            artifacts=self.artifacts,
            policy=self.policy,
            evaluation=self.evaluation,
            request_hash=self.request_hash,
            source_verifiers=self.verifiers,
        )

    def find(self, kind: str, phase: str | None = None) -> dict:
        return next(
            record
            for record in self.records
            if record["event_type"] == EVIDENCE_PREFIX + kind
            and (phase is None or self.body(record)["assertion"]["phase"] == phase)
        )

    def body(self, record: dict) -> dict:
        """A copy of the record's opening, safe to change."""
        return copy.deepcopy(self.openings[digest(record)])

    def rule(self, kind: str) -> dict:
        return next(
            rule for rule in self.policy["rules"] if rule["type"] == EVIDENCE_PREFIX + kind
        )

    def artifact(self, value: object) -> str:
        content_hash = digest(value)
        self.artifacts[content_hash] = jcs(value)
        return content_hash

    def drop(self, *kinds: str) -> None:
        types = {EVIDENCE_PREFIX + kind for kind in kinds}
        self.records = [record for record in self.records if record["event_type"] not in types]

    def sign(self, record: dict, body: dict, *, replace_record: bool = False) -> dict:
        """Sign ``record`` again over ``body``, leaving its source proof stale."""
        signed = sign_record(
            {**record, "args_hash": digest(body)}, seed_for(record["creator_key"])
        )
        if replace_record:
            self.records[self.records.index(record)] = signed
        else:
            self.records.append(signed)
        self.openings[digest(signed)] = body
        return signed

    def seal(self, record: dict, body: dict, *, replace_record: bool = True) -> dict:
        """Sign ``record`` over ``body`` and re-sign its source proof to match."""
        for ref in refs(body, "source"):
            wrapper = json.loads(self.artifacts[ref["hash"]])
            if "payload" not in wrapper:
                continue
            wrapper["payload"]["claim"] = claim_of(body)
            wrapper["payload"]["authority"] = authority_of(body)
            seed = Ed25519PrivateKey.from_private_bytes(seed_for(wrapper["signer_key"]))
            wrapper["signature"] = base64url_encode(seed.sign(jcs(wrapper["payload"])))
            ref["hash"] = self.artifact(wrapper)
        signed = self.sign(record, body, replace_record=replace_record)
        assert verify_record(signed, now_ms=self.evaluation["evaluated_at"])
        return signed

    def historical(self, dispatch: dict) -> None:
        self.evaluation = {
            "purpose": "historical",
            "evaluated_at": self.evaluation["evaluated_at"],
            "dispatch_record": digest(dispatch),
        }

    def current(self) -> None:
        self.evaluation = {
            "purpose": "current",
            "evaluated_at": self.evaluation["evaluated_at"],
        }


def statement(result: EvidenceSetResult, record: dict) -> dict:
    """The dimensions reported for one record."""
    return next(
        item["dimensions"]
        for item in result["statements"]
        if item["record_hash"] == digest(record)
    )


def matches(actual: object, expected: object) -> bool:
    """``toMatchObject``: extra object fields are fine, extra array items are not."""
    if isinstance(expected, dict):
        return isinstance(actual, dict) and all(
            name in actual and matches(actual[name], value) for name, value in expected.items()
        )
    if isinstance(expected, list):
        return (
            isinstance(actual, list)
            and len(actual) == len(expected)
            and all(map(matches, actual, expected))
        )
    return type(actual) is type(expected) and actual == expected
