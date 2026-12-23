# SPDX-License-Identifier: Apache-2.0
"""Receiver for source-bound evidence statements (spec §1.12, D189).

Python port of ``packages/verify/src/evidence-statements.ts``.
:func:`verify_evidence_set` takes signed records, the private bodies that
open them, the artifacts they cite and the receiver's own policy. It reports
integrity, source, binding, authority, effect, coverage and publication
separately, and never folds them into one verdict. ``reliance`` says only
whether the dimensions the policy requires are all supported.

Numbers follow the TypeScript receiver, which reads JSON numbers as doubles.
An integer past 2^53-1 is therefore hashed as the nearest double here, even
though :func:`atrib.jcs` refuses it for producers.
"""

from __future__ import annotations

import json
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Literal, NoReturn, TypedDict, cast

from typing_extensions import NotRequired

from .anchor_proofs import verify_anchor_proof_element
from .canon import jcs
from .encoding import hex_encode
from .evidence_body import (
    DECLARED_METHOD,
    EVIDENCE_KINDS,
    EVIDENCE_PREFIX,
    MAX_SAFE_INTEGER,
    EvidenceEvaluation,
    EvidencePolicy,
    EvidencePolicyRule,
    EvidenceResourceLimitError,
    EvidenceSchemaError,
    EvidenceScopedId,
    commit_evidence_body,
    is_safe_integer,
    valid_evidence_carrier,
    validate_authority_snapshot,
    validate_evidence_evaluation,
    validate_evidence_policy,
)
from .hashes import sha256
from .signing import verify_record
from .types import is_valid_event_type_uri

EvidenceState = Literal["supported", "rejected", "unresolved", "conflict", "not_applicable"]
EvidenceDimensionName = Literal[
    "integrity", "source", "binding", "authority", "effect", "coverage", "publication"
]

_MAX_ITEMS = 4096
_MAX_NODES = 100_000
_MAX_DEPTH = 64
_MAX_TOTAL_BYTES = 67_108_864
_MAX_ARTIFACT_BYTES = 1_048_576
_MAX_TRAVERSAL_BYTES = 16_777_216
_MAX_TRAVERSAL_REFS = 256
_MAX_TRAVERSAL_HOPS = 32
_MAX_FUTURE_SKEW_MS = 300_000
_ANCHOR_UNSUPPORTED = f"{EVIDENCE_PREFIX}reason/publication-anchor-unsupported"

_Object = dict[str, object]


# ── Public shapes ────────────────────────────────────────────────────────


class EvidenceDimension(TypedDict):
    state: EvidenceState
    basis: list[str]
    reasons: list[str]


class EvidenceIntegrityDimension(EvidenceDimension):
    record: EvidenceDimension
    body: EvidenceDimension


class EvidenceDimensions(TypedDict):
    integrity: EvidenceIntegrityDimension
    source: EvidenceDimension
    binding: EvidenceDimension
    authority: EvidenceDimension
    effect: EvidenceDimension
    coverage: EvidenceDimension
    publication: EvidenceDimension


class EvidencePublication(TypedDict):
    """Proof bundles keyed by record hash, and the receiver's pinned log keys
    (``{"trust_material": {"logs": {log_id: {"origin", "pubkey_b64"}}}}``)."""

    proofs: Mapping[str, object]
    trust: Mapping[str, object]


@dataclass(frozen=True)
class EvidenceSourceInput:
    """What a source adapter sees: private copies of one statement and the
    hash-checked artifacts it cites."""

    record: dict[str, object]
    body: dict[str, object]
    artifacts: dict[str, bytes]
    source_keys: list[str]
    evaluated_at: int


class EvidenceSourceFacts(TypedDict):
    """Facts the adapter read from authenticated bytes. ``claim`` must equal
    the body without ``nonce`` and ``basis``."""

    claim: Mapping[str, object]
    authority: NotRequired[list[str]]
    cursor: NotRequired[str]
    native_event_hash: NotRequired[str]
    native_events: NotRequired[list[dict[str, object]]]


class EvidenceSourceResult(TypedDict):
    state: Literal["supported", "rejected", "unresolved", "conflict"]
    reasons: list[str]
    basis: list[str]
    facts: NotRequired[EvidenceSourceFacts]


@dataclass(frozen=True)
class EvidenceSourceVerifier:
    """Adapter for one source method the receiver has approved.

    ``compare_cursors`` orders the method's native cursors: negative, zero or
    positive, or ``None`` when the order is unknown.
    ``single_destination_per_delivery`` promises that one delivery makes one
    destination request, so two different ones conflict.
    """

    verify: Callable[[EvidenceSourceInput], EvidenceSourceResult]
    compare_cursors: Callable[[str, str], int | None] | None = None
    single_destination_per_delivery: bool = False


class EvidencePolicyRef(TypedDict):
    id: str
    hash: str


class EvidenceStatementResult(TypedDict):
    record_hash: str
    dimensions: EvidenceDimensions


class EvidenceDelivery(TypedDict):
    delivery: EvidenceScopedId
    state: Literal["success", "error", "unknown", "conflict"]
    basis: list[str]


class EvidenceExecution(TypedDict):
    deliveries: list[EvidenceDelivery]


class EvidenceDestinationState(TypedDict):
    record_hash: str
    object: EvidenceScopedId
    version: dict[str, object]
    state: object
    source: EvidenceDimension
    binding: EvidenceDimension


class EvidenceReliance(TypedDict):
    accepted: bool
    deficient: list[EvidenceDimensionName]


class EvidenceRequestResult(TypedDict):
    record_hash: str
    dimensions: EvidenceDimensions
    execution: EvidenceExecution
    destination_states: list[EvidenceDestinationState]
    reliance: EvidenceReliance


class EvidenceSetResult(TypedDict):
    policy: EvidencePolicyRef | None
    evaluation: EvidenceEvaluation
    statements: list[EvidenceStatementResult]
    request: EvidenceRequestResult | None


# ── Helpers ──────────────────────────────────────────────────────────────


def _object(value: object) -> _Object:
    return value if isinstance(value, dict) else {}


def _digest(value: object) -> str:
    return _bytes_hash(jcs(value))


def _bytes_hash(value: bytes) -> str:
    return f"sha256:{hex_encode(sha256(value))}"


def _eq(a: object, b: object) -> bool:
    return jcs(a) == jcs(b)


def _utf16_order(value: str) -> bytes:
    return value.encode("utf-16-be", "surrogatepass")


def _dim(
    state: EvidenceState, reason: str | None = None, hashes: Iterable[str] = ()
) -> EvidenceDimension:
    return {
        "state": state,
        "basis": sorted(set(hashes)),
        "reasons": [] if reason is None else [reason],
    }


def _merge(
    state: EvidenceState, basis: Iterable[str], reasons: Iterable[str]
) -> EvidenceDimension:
    return {"state": state, "basis": sorted(set(basis)), "reasons": sorted(set(reasons))}


def _dimensions() -> EvidenceDimensions:
    return {
        "integrity": {
            "state": "unresolved",
            "basis": [],
            "reasons": [],
            "record": _dim("unresolved"),
            "body": _dim("unresolved"),
        },
        "source": _dim("not_applicable"),
        "binding": _dim("not_applicable"),
        "authority": _dim("not_applicable"),
        "effect": _dim("not_applicable"),
        "coverage": _dim("not_applicable"),
        "publication": _dim("not_applicable"),
    }


@dataclass(eq=False)
class _Info:
    hash: str
    record: _Object
    body: _Object
    assertion: _Object
    kind: str
    dimensions: EvidenceDimensions
    facts: _Object = field(default_factory=dict)
    source_basis: list[str] = field(default_factory=list)
    rule: EvidencePolicyRule | None = None

    @property
    def source(self) -> _Object:
        return _object(self.body.get("source"))

    @property
    def target_hash(self) -> object:
        return _object(self.body.get("target")).get("record_hash")

    @property
    def is_execution(self) -> bool:
        return self.kind == "observation" and self.assertion.get("phase") != "capture"

    @property
    def source_supported(self) -> bool:
        return self.dimensions["source"]["state"] == "supported"

    def refs(self, relation: str | None = None, kind: str | None = None) -> list[_Object]:
        basis = self.body.get("basis")
        return [
            ref
            for ref in map(_object, basis if isinstance(basis, list) else [])
            if relation in (None, ref.get("relation")) and kind in (None, ref.get("kind"))
        ]


def _failure(error: Exception) -> EvidenceDimension:
    if str(error) == "resource_limit":
        return _dim("unresolved", "resource_limit")
    return _dim("rejected", "dependency_invalid")


def _reject_json_constant(_name: str) -> NoReturn:
    raise ValueError("dependency_invalid")


# ── Input checks ─────────────────────────────────────────────────────────


class _DepthLimit(EvidenceResourceLimitError):
    """Too deep, as opposed to too large. Only an opening can recover from it."""


def _preflight(
    records: Sequence[Mapping[str, object]],
    openings: Mapping[str, object],
    artifacts: Mapping[str, bytes],
    policy: object,
    evaluation: object,
) -> set[str]:
    """Bound the whole input before copying or hashing it. Returns the hashes
    of openings nested too deeply to read; anything else over a limit raises."""
    if max(len(records), len(openings), len(artifacts)) > _MAX_ITEMS:
        raise EvidenceResourceLimitError()
    nodes = 0
    size = 0

    def add_bytes(count: int) -> None:
        nonlocal size
        size += count
        if size > _MAX_TOTAL_BYTES:
            raise EvidenceResourceLimitError()

    def walk(value: object, depth: int, path: set[int]) -> None:
        nonlocal nodes
        nodes += 1
        if nodes > _MAX_NODES:
            raise EvidenceResourceLimitError()
        if depth > _MAX_DEPTH:
            raise _DepthLimit()
        if isinstance(value, str):
            add_bytes(len(value.encode("utf-8", "surrogatepass")))
            return
        if value is None or isinstance(value, bool):
            return
        if isinstance(value, (int, float)):
            _to_double(value)
            return
        children: Iterable[object]
        if isinstance(value, dict) and all(isinstance(name, str) for name in value):
            children = value.values()
        elif isinstance(value, list):
            children = value
        else:
            raise TypeError("invalid_evidence_input: JSON values required")
        if id(value) in path:
            raise TypeError("invalid_evidence_input: cyclic JSON")
        path.add(id(value))
        for child in children:
            walk(child, depth + 1, path)
        path.remove(id(value))

    for record in records:
        walk(record, 0, set())
    limited: set[str] = set()
    for record_hash, body in openings.items():
        try:
            walk(body, 0, set())
        except _DepthLimit:
            limited.add(record_hash)
    walk(policy, 0, set())
    walk(evaluation, 0, set())
    for artifact in artifacts.values():
        if not isinstance(artifact, (bytes, bytearray)):
            raise TypeError("invalid_evidence_input: artifact bytes required")
        add_bytes(len(artifact))
    return limited


def _to_double(value: int | float) -> int | float:
    """The number a JavaScript receiver would hold, as an int when it is one."""
    try:
        double = float(value)
    except OverflowError:
        double = float("inf")
    if double - double != 0:  # inf or nan
        raise TypeError("invalid_evidence_input: JSON values required")
    if double.is_integer() and abs(double) <= MAX_SAFE_INTEGER:
        return int(double)
    return double


def _clone(value: object) -> object:
    if isinstance(value, dict):
        return {name: _clone(child) for name, child in value.items()}
    if isinstance(value, list):
        return [_clone(child) for child in value]
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return _to_double(value)
    return value


# ── Receiver ─────────────────────────────────────────────────────────────


def verify_evidence_set(
    *,
    records: Sequence[Mapping[str, object]],
    openings: Mapping[str, object],
    artifacts: Mapping[str, bytes],
    policy: object,
    evaluation: Mapping[str, object],
    source_verifiers: Mapping[str, EvidenceSourceVerifier],
    request_hash: str | None = None,
    publication: EvidencePublication | None = None,
) -> EvidenceSetResult:
    """Evaluate a set of evidence statements against the receiver's policy.

    ``openings`` maps record hashes to bodies and ``artifacts`` maps content
    hashes to bytes. ``evaluation`` is ``{"purpose": "current",
    "evaluated_at": ms}`` or the historical form that also names a
    ``dispatch_record``. ``source_verifiers`` maps each approved source method
    URI to its adapter; a method with none stays unresolved.

    Bad statements come back as rejected or unresolved dimensions. Only an
    input that cannot be evaluated at all raises: non-JSON or cyclic values
    (``TypeError``), sizes past the implementation limits
    (:class:`EvidenceResourceLimitError`) and an invalid ``evaluation``
    (:class:`EvidenceSchemaError`). Nothing the caller passes is modified.
    """
    limited = _preflight(records, openings, artifacts, policy, evaluation)
    evaluation_copy = _clone(evaluation)
    validate_evidence_evaluation(evaluation_copy)
    return _Evaluator(
        records=[_clone(record) for record in records],
        openings={
            record_hash: _clone(body)
            for record_hash, body in openings.items()
            if record_hash not in limited
        },
        limited=limited,
        artifacts={content_hash: bytes(data) for content_hash, data in artifacts.items()},
        policy=_clone(policy),
        evaluation=cast(EvidenceEvaluation, evaluation_copy),
        source_verifiers=source_verifiers,
        publication=publication,
    ).run(request_hash)


class _Evaluator:
    def __init__(
        self,
        *,
        records: list[object],
        openings: dict[str, object],
        limited: set[str],
        artifacts: dict[str, bytes],
        policy: object,
        evaluation: EvidenceEvaluation,
        source_verifiers: Mapping[str, EvidenceSourceVerifier],
        publication: EvidencePublication | None,
    ) -> None:
        self.openings = openings
        self.limited = limited
        self.artifacts = artifacts
        self.evaluation = evaluation
        self.evaluated_at = evaluation["evaluated_at"]
        self.source_verifiers = source_verifiers
        self.publication = publication
        self.policy: EvidencePolicy | None = None
        self.policy_failure = "policy_missing" if policy is None else "policy_invalid"
        try:
            validate_evidence_policy(policy)
            self.policy = cast(EvidencePolicy, policy)
        except (EvidenceSchemaError, EvidenceResourceLimitError):
            pass
        unique = {_digest(record): _object(record) for record in records}
        self.infos = [self._inspect_integrity(*item) for item in unique.items()]
        self.by_hash = {info.hash: info for info in self.infos}
        self.request: _Info | None = None
        self.selected: _Info | None = None
        self.dispatch: _Info | None = None
        self.decision_time: int | None = None
        self.applicable_authorizations: set[str] = set()

    # ── Integrity and publication ────────────────────────────────────

    def _inspect_integrity(self, record_hash: str, record: _Object) -> _Info:
        event_type = record.get("event_type")
        kind = "unknown"
        if isinstance(event_type, str) and event_type.startswith(EVIDENCE_PREFIX):
            kind = event_type[len(EVIDENCE_PREFIX) :]
        timestamp = record.get("timestamp")
        context_id = record.get("context_id")
        schema_ok = (
            record.get("spec_version") == "atrib/1.0"
            and is_valid_event_type_uri(event_type)
            and isinstance(context_id, str)
            and len(context_id) == 32
            and set(context_id) <= set("0123456789abcdef")
            and is_safe_integer(timestamp)
            and 0 <= cast(int, timestamp) <= self.evaluated_at + _MAX_FUTURE_SKEW_MS
        )
        record_ok = schema_ok and verify_record(record, now_ms=self.evaluated_at)
        if record_ok:
            record_result = _dim("supported", None, [record_hash])
        else:
            reason = "signature_invalid" if schema_ok else "schema_invalid"
            record_result = _dim("rejected", reason, [record_hash])
        body = _object(self.openings.get(record_hash))
        body_result = self._inspect_body(record_hash, record, kind, body)

        dimensions = _dimensions()
        dimensions["publication"] = self._inspect_publication(record_hash)
        dimensions["integrity"] = {
            "state": body_result["state"] if record_ok else "rejected",
            "basis": [],
            "reasons": sorted({*record_result["reasons"], *body_result["reasons"]}),
            "record": record_result,
            "body": body_result,
        }
        return _Info(
            hash=record_hash,
            record=record,
            body=body,
            assertion=_object(body.get("assertion")),
            kind=kind,
            dimensions=dimensions,
        )

    def _inspect_body(
        self, record_hash: str, record: _Object, kind: str, body: _Object
    ) -> EvidenceDimension:
        if kind not in EVIDENCE_KINDS:
            return _dim("unresolved", "unknown_type")
        if not valid_evidence_carrier(record):
            return _dim("rejected", "schema_invalid")
        if record_hash in self.limited:
            return _dim("unresolved", "resource_limit")
        if record_hash not in self.openings:
            return _dim("unresolved", "body_missing")
        try:
            if commit_evidence_body(kind, body) != record["args_hash"]:
                return _dim("rejected", "opening_mismatch")
        except EvidenceResourceLimitError:
            return _dim("unresolved", "resource_limit")
        except (ValueError, TypeError, RecursionError):
            return _dim("rejected", "schema_invalid")
        return _dim("supported", None, [record_hash])

    def _inspect_publication(self, record_hash: str) -> EvidenceDimension:
        """Only log inclusion under a receiver-pinned checkpoint key supports."""
        if self.publication is None or record_hash not in self.publication["proofs"]:
            return _dim("unresolved", "not_submitted")
        invalid = _dim("rejected", "dependency_invalid", [record_hash])
        proof = _object(self.publication["proofs"][record_hash])
        elements = proof.get("log_proofs")
        if proof.get("record_hash") != record_hash or not isinstance(elements, list):
            return invalid
        failed = not elements
        for element in elements:
            result = verify_anchor_proof_element(element, record_hash, self.publication["trust"])
            if result.status == "verified" and result.anchor_type == "atrib-log":
                return _dim("supported", None, [record_hash])
            failed = failed or result.status in ("malformed", "invalid")
        return invalid if failed else _dim("unresolved", _ANCHOR_UNSUPPORTED, [record_hash])

    # ── Source ───────────────────────────────────────────────────────

    def _inspect_source(self, info: _Info) -> EvidenceDimension:
        def result(state: EvidenceState, reason: str | None = None) -> EvidenceDimension:
            return _dim(state, reason, [info.hash, *info.source_basis])

        integrity = info.dimensions["integrity"]
        if integrity["state"] != "supported":
            return _merge(integrity["state"], [info.hash], integrity["reasons"])
        if self.policy is None:
            return result("unresolved", self.policy_failure)
        source = info.source
        for rule in self.policy["rules"]:
            if (
                rule["type"] == info.record["event_type"]
                and info.record["creator_key"] in rule["signer_keys"]
                and _eq(rule["source"], source["identity"])
                and source["method"] in rule["methods"]
                and rule["subject_namespace"] == _object(info.body["subject"])["namespace"]
            ):
                info.rule = rule
                break
        else:
            return result("rejected", "source_untrusted")

        if source["kind"] == "declared":
            if source["method"] != DECLARED_METHOD:
                return result("rejected", "schema_invalid")
            observed_at = cast(int, info.record["timestamp"])
        else:
            if "observed_at" not in source:
                return result("rejected", "schema_invalid")
            failure = self._run_adapter(info, info.rule)
            if failure is not None:
                return failure
            observed_at = cast(int, source["observed_at"])
        if info.kind == "effect" and not self._effect_payload_matches(info):
            return result("rejected", "dependency_invalid")
        if not 0 <= self.evaluated_at - observed_at <= info.rule["max_age_ms"]:
            return result("unresolved", "freshness_unknown")
        return result("supported")

    def _run_adapter(self, info: _Info, rule: EvidencePolicyRule) -> EvidenceDimension | None:
        """Ask the approved adapter to authenticate the source. ``None`` means
        it did, and the facts it returned match the opened body."""

        def result(state: EvidenceState, reason: str) -> EvidenceDimension:
            return _dim(state, reason, [info.hash])

        adapter = self.source_verifiers.get(cast(str, info.source["method"]))
        if adapter is None:
            return result("unresolved", "source_untrusted")
        if len(info.refs()) > _MAX_TRAVERSAL_REFS:
            return result("unresolved", "resource_limit")
        artifacts: dict[str, bytes] = {}
        size = 0
        for ref in info.refs(kind="artifact"):
            content_hash = cast(str, ref["hash"])
            data = self.artifacts.get(content_hash)
            if data is None:
                continue
            optional = ref["relation"] not in ("source", "binding")
            if optional and (
                len(data) > _MAX_ARTIFACT_BYTES or _bytes_hash(data) != content_hash
            ):
                continue
            if len(data) > _MAX_ARTIFACT_BYTES:
                raise EvidenceResourceLimitError()
            size += len(data)
            if size > _MAX_TRAVERSAL_BYTES:
                return result("unresolved", "resource_limit")
            if _bytes_hash(data) != content_hash:
                raise ValueError("dependency_invalid")
            artifacts[content_hash] = data
        outcome = adapter.verify(
            EvidenceSourceInput(
                record=_object(_clone(info.record)),
                body=_object(_clone(info.body)),
                artifacts=dict(artifacts),
                source_keys=list(rule["source_keys"]),
                evaluated_at=self.evaluated_at,
            )
        )
        basis = [str(content_hash) for content_hash in outcome["basis"]]
        if outcome["state"] not in _PRECEDENCE:
            raise ValueError("dependency_invalid")
        if outcome["state"] != "supported":
            return _merge(outcome["state"], basis, map(str, outcome["reasons"]))
        if not basis or any(content_hash not in artifacts for content_hash in basis):
            return result("rejected", "dependency_invalid")
        cited = {ref["hash"] for ref in info.refs("source", "artifact")}
        if cited.isdisjoint(basis):
            return result("rejected", "source_untrusted")
        facts = _object(_clone(outcome.get("facts")))
        claim = {
            name: value for name, value in info.body.items() if name not in ("nonce", "basis")
        }
        authority = sorted(cast(str, ref["hash"]) for ref in info.refs("authority", "record"))
        stated_authority = facts.get("authority")
        if not _eq(facts.get("claim"), claim) or not _eq(
            [] if stated_authority is None else stated_authority, authority
        ):
            return result("rejected", "source_untrusted")
        info.facts = facts
        info.source_basis = basis
        return None

    def _effect_payload_matches(self, info: _Info) -> bool:
        payload_hash = cast(str, info.assertion["payload_hash"])
        data = self.artifacts.get(payload_hash)
        version = _object(info.assertion["version"])
        return (
            any(ref["hash"] == payload_hash for ref in info.refs("source", "artifact"))
            and data is not None
            and _bytes_hash(data) == payload_hash
            and (version["kind"] != "snapshot" or version["value"] == payload_hash)
        )

    # ── Dependencies and binding ─────────────────────────────────────

    def _dependencies(self, info: _Info, *relations: str) -> EvidenceDimension:
        """Follow basis entries transitively. The first hop uses ``relations``;
        records reached from there bring every relation they cite."""
        failures: list[EvidenceDimension] = []
        count = 0
        size = 0

        def walk(node: _Info, path: tuple[str, ...], selected: tuple[str, ...]) -> None:
            nonlocal count, size
            if node.hash in path:
                failures.append(_dim("unresolved", "dependency_cycle"))
                return
            if len(path) > _MAX_TRAVERSAL_HOPS:
                failures.append(_dim("unresolved", "resource_limit"))
                return
            for ref in sorted(
                (ref for ref in node.refs() if ref.get("relation") in selected), key=_ref_order
            ):
                count += 1
                if count > _MAX_TRAVERSAL_REFS:
                    failures.append(_dim("unresolved", "resource_limit"))
                    return
                # This also walks bodies that failed their schema.
                content_hash = str(ref.get("hash"))
                if ref.get("kind") == "artifact":
                    data = self.artifacts.get(content_hash)
                    if data is None:
                        failures.append(_dim("unresolved", "dependency_missing"))
                        continue
                    size += len(data)
                    if size > _MAX_TRAVERSAL_BYTES:
                        failures.append(_dim("unresolved", "resource_limit"))
                        return
                    if len(data) > _MAX_ARTIFACT_BYTES:
                        failures.append(_dim("unresolved", "resource_limit"))
                    elif _bytes_hash(data) != content_hash:
                        failures.append(_dim("rejected", "dependency_invalid"))
                    continue
                linked = self.by_hash.get(content_hash)
                state = linked.dimensions["integrity"]["state"] if linked else "unresolved"
                if linked is None or state == "unresolved":
                    failures.append(_dim("unresolved", "dependency_missing"))
                elif state == "rejected":
                    failures.append(_dim("rejected", "dependency_invalid"))
                else:
                    walk(
                        linked,
                        (*path, node.hash),
                        ("source", "authority", "expected", "captured", "binding"),
                    )

        walk(info, (), relations)
        if not failures:
            return _dim("supported")
        rejected = any(failure["state"] == "rejected" for failure in failures)
        return _merge(
            "rejected" if rejected else "unresolved",
            [],
            [reason for failure in failures for reason in failure["reasons"]],
        )

    def _binding(self, info: _Info) -> EvidenceDimension:
        dependency = self._dependencies(info, "binding")
        if dependency["state"] != "supported":
            return dependency
        request = self.by_hash.get(str(info.target_hash))
        if (
            request is None
            or request.kind != "request"
            or request.dimensions["integrity"]["state"] != "supported"
        ):
            return _dim("unresolved", "dependency_missing")
        if not info.source_supported:
            return _dim("unresolved", "source_untrusted")
        if not _eq(info.body["subject"], request.body["subject"]):
            return _dim("rejected", "target_mismatch")
        if info.is_execution:
            if not _eq(info.assertion["descriptor"], request.assertion["descriptor"]):
                return _dim("rejected", "descriptor_mismatch")
            if not _eq(info.assertion["execution"], request.assertion["execution"]):
                return _dim("rejected", "execution_mismatch")
        return _dim("supported", None, [info.hash, request.hash])

    # ── Authority ────────────────────────────────────────────────────

    def _authorize(self, info: _Info) -> EvidenceDimension:
        request = self.request
        at = self.decision_time
        if request is None or at is None:
            return _dim("unresolved", "authority_invalid")
        if info.target_hash != request.hash:
            return _dim("rejected", "target_mismatch")
        source_state = info.dimensions["source"]["state"]
        binding_state = info.dimensions["binding"]["state"]
        if "rejected" in (source_state, binding_state):
            return _dim("rejected", "authority_invalid")
        if source_state == "conflict":
            return _dim("conflict", "authority_invalid")
        if binding_state != "supported" or source_state != "supported" or info.rule is None:
            return _dim("unresolved", "authority_invalid")
        dependency = self._dependencies(info, "authority")
        if dependency["state"] != "supported":
            return dependency

        rejected = _dim("rejected", "authority_invalid")
        assertion = info.assertion
        version = assertion["authority_version"]
        if version not in info.rule["authority_versions"] or not any(
            _eq(descriptor, request.assertion["descriptor"])
            for descriptor in info.rule["authorized_descriptors"]
        ):
            return rejected
        if not _within(assertion, at):
            return rejected
        grants: dict[str, _Object] = {}
        for ref in info.refs("authority", "artifact"):
            content_hash = cast(str, ref["hash"])
            try:
                grants[content_hash] = self._json_artifact(content_hash)
            except (ValueError, RecursionError) as error:
                return _failure(error)
        pinned = [name for name in grants if name in info.rule["authority_basis"]]
        if not pinned:
            return rejected
        for name in pinned:
            grant = grants[name]
            try:
                validate_authority_snapshot(grant)
            except EvidenceSchemaError:
                return rejected
            if grant["version"] != version or grant["revoked"] or not _within(grant, at):
                return rejected
        self.applicable_authorizations.add(info.hash)
        allowed = assertion["decision"] == "allow"
        return _dim(
            "supported" if allowed else "rejected",
            None if allowed else "authority_invalid",
            [info.hash, *pinned],
        )

    def _json_artifact(self, content_hash: str) -> _Object:
        """Parse an artifact whose presence, size and hash are already checked."""
        text = self.artifacts[content_hash].decode("utf-8-sig")
        return _object(json.loads(text, parse_constant=_reject_json_constant))

    def _request_authority(self, binding: EvidenceDimension) -> EvidenceDimension:
        request = cast(_Info, self.request)
        historical = self.evaluation["purpose"] == "historical"
        if self.dispatch is not None and binding["state"] != "supported":
            state = binding["state"]
            return _dim(
                state if state in ("rejected", "conflict") else "unresolved",
                "authority_invalid",
            )
        if not historical and self._dispatches():
            return _dim("unresolved", "purpose_mismatch")
        if historical and self.dispatch is None:
            return _dim("unresolved", "authority_unordered")
        cited: list[_Info | None]
        if self.selected is not None:
            cited = [
                self.by_hash.get(cast(str, ref["hash"]))
                for ref in self.selected.refs("authority", "record")
            ]
        else:
            cited = [
                info
                for info in self.infos
                if info.kind == "authorization"
                and info.target_hash == request.hash
                and info.source_supported
            ]
        grants = [info for info in cited if info is not None]
        if any(info.kind != "authorization" for info in grants):
            return _dim("rejected", "dependency_invalid")
        decisions = {
            info.assertion["decision"]
            for info in grants
            if info.hash in self.applicable_authorizations
        }
        if len(decisions) > 1:
            return _dim("conflict", "authority_invalid")
        if not cited:
            return _dim(
                "unresolved", "authority_unordered" if self.selected else "authority_invalid"
            )
        states = {info.dimensions["authority"]["state"] for info in grants}
        if "rejected" in states:
            return _dim("rejected", "authority_invalid")
        if len(grants) != len(cited) or states != {"supported"}:
            return _dim("unresolved", "dependency_missing")
        return _dim(
            "supported",
            None if historical else "no_dispatch_observed",
            [info.hash for info in grants],
        )

    # ── Execution, effects and coverage ──────────────────────────────

    def _executions(self) -> list[_Info]:
        if self.request is None:
            return []
        return [
            info
            for info in self.infos
            if info.is_execution
            and info.source_supported
            and info.target_hash == self.request.hash
        ]

    def _dispatches(self) -> list[_Info]:
        return [info for info in self._executions() if info.assertion["phase"] == "dispatch"]

    def _single_destination(self, info: _Info) -> bool:
        adapter = self.source_verifiers.get(cast(str, info.source["method"]))
        return adapter is not None and adapter.single_destination_per_delivery is True

    def _request_binding(self, selected: _Info) -> EvidenceDimension:
        """The dispatch's own binding, unless another trusted observation of the
        same native occurrence contradicts it."""
        same = [
            info
            for info in self._executions()
            if _eq(info.source["identity"], selected.source["identity"])
            and info.source["method"] == selected.source["method"]
            and (_same(info, selected, "native_invocation") or _same(info, selected, "delivery"))
        ]
        crossed: set[str] = set()
        for index, a in enumerate(same):
            for b in same[index + 1 :]:
                if (
                    self._single_destination(a)
                    and _same(a, b, "delivery")
                    and "destination_request" in a.assertion
                    and "destination_request" in b.assertion
                    and not _same(a, b, "destination_request")
                ):
                    crossed |= {a.hash, b.hash}
        conflicting: list[_Info] = []
        reasons: set[str] = set()
        for info in same:
            descriptor = not _same(info, selected, "descriptor")
            execution = not _same(info, selected, "execution")
            invocation = not _same(info, selected, "native_invocation")
            if (
                descriptor
                or execution
                or info.hash in crossed
                or (invocation and _same(info, selected, "delivery"))
            ):
                conflicting.append(info)
                if descriptor:
                    reasons.add("descriptor_mismatch")
                if execution:
                    reasons.add("execution_mismatch")
                if invocation or info.hash in crossed:
                    reasons.add("source_conflict")
        if not conflicting:
            return selected.dimensions["binding"]
        return _merge(
            "conflict", [selected.hash, *(info.hash for info in conflicting)], reasons
        )

    def _effect_observation(self, info: _Info) -> _Info | None:
        link = _object(info.assertion.get("binding"))
        return self.by_hash.get(str(link.get("observation_record")))

    def _join_effect(self, info: _Info) -> EvidenceDimension:
        dispatch = self.dispatch
        observed = self._effect_observation(info)
        if (
            dispatch is not None
            and self.request is not None
            and info.dimensions["binding"]["state"] == "supported"
            and observed is not None
            and observed.is_execution
            and observed.source_supported
            and observed.dimensions["binding"]["state"] == "supported"
            and _eq(dispatch.body["subject"], observed.body["subject"])
            and observed.target_hash == self.request.hash
            and _same(observed, dispatch, "native_invocation")
            and _same(observed, dispatch, "delivery")
            and _same(observed, dispatch, "execution")
            and _eq(
                _object(info.assertion["binding"])["destination_request"],
                observed.assertion.get("destination_request"),
            )
        ):
            return _dim("supported", None, [info.hash, observed.hash])
        return _dim("unresolved", "effect_unbound")

    def _request_effect(self, effects: list[_Info]) -> EvidenceDimension:
        by_version: dict[bytes, set[bytes]] = {}
        for info in effects:
            if _object(info.assertion["version"])["kind"] == "native":
                key = jcs([info.assertion["object"], info.assertion["version"]])
                by_version.setdefault(key, set()).add(jcs(info.assertion["state"]))
        joined = [info for info in effects if info.dimensions["effect"]["state"] == "supported"]
        destinations = {
            jcs(_object(info.assertion["binding"])["destination_request"]) for info in joined
        }
        observations = [self.dispatch, *(self._effect_observation(info) for info in joined)]
        if any(len(states) > 1 for states in by_version.values()) or (
            len(destinations) > 1
            and any(info is not None and self._single_destination(info) for info in observations)
        ):
            return _dim("conflict", "effect_conflict")
        if joined:
            return _dim("supported", None, [info.hash for info in joined])
        return _dim("unresolved", "effect_unbound")

    def _in_window(self, info: _Info, dispatch: _Info) -> bool | None:
        """Whether the dispatch falls in the exclusive-start, inclusive-end
        window. ``None`` when the source method cannot say."""
        method = info.source["method"]
        adapter = self.source_verifiers.get(cast(str, method))
        cursor = dispatch.facts.get("cursor")
        if (
            method != dispatch.source["method"]
            or adapter is None
            or adapter.compare_cursors is None
            or not isinstance(cursor, str)
        ):
            return None
        try:
            start = adapter.compare_cursors(cast(str, info.assertion["start"]), cursor)
            end = adapter.compare_cursors(cursor, cast(str, info.assertion["end"]))
            return None if start is None or end is None else start < 0 and end <= 0
        except Exception:  # an adapter failure leaves only coverage unresolved
            return None

    def _coverage(self, info: _Info) -> EvidenceDimension:
        dispatch = self.dispatch
        missing = _dim("unresolved", "dependency_missing")
        if dispatch is None or not info.source_supported:
            return missing
        assertion = info.assertion
        in_window = self._in_window(info, dispatch)
        if in_window is False or not _eq(assertion["surface"], dispatch.source["identity"]):
            return _dim("rejected", "target_mismatch")
        if in_window is None:
            return missing
        dependency = self._dependencies(info, "expected", "captured")
        if dependency["state"] != "supported":
            return dependency
        if not info.refs("expected", "artifact") or not info.refs("captured", "artifact"):
            return missing
        invocation = dispatch.assertion["native_invocation"]
        native_events = info.facts.get("native_events")
        native_hash = dispatch.facts.get("native_event_hash")
        if native_events is not None or native_hash is not None:
            if not isinstance(native_events, list) or not isinstance(native_hash, str):
                return missing
            matches = (
                event for event in map(_object, native_events) if _eq(event.get("id"), invocation)
            )
            native = next(matches, None)
            if native is None:
                return missing
            if native.get("hash") != native_hash:
                return _dim("rejected", "dependency_invalid")
        expected = {jcs(item) for item in cast("list[object]", assertion["expected"])}
        captured = {jcs(item) for item in cast("list[object]", assertion["captured"])}
        if assertion["gaps"] or not expected <= captured:
            return _dim("rejected", "coverage_gap")
        if jcs(invocation) not in expected:
            return _dim("rejected", "target_mismatch")
        return _dim("supported", None, [info.hash, dispatch.hash])

    def _request_coverage(self, coverage: list[_Info]) -> EvidenceDimension:
        dispatch = self.dispatch
        states = {
            info.dimensions["coverage"]["state"]
            for info in coverage
            if dispatch is not None
            and info.source_supported
            and _eq(info.assertion["surface"], dispatch.source["identity"])
            and self._in_window(info, dispatch)
        }
        if "rejected" in states:
            return _dim("rejected", "coverage_gap")
        if "supported" in states:
            return _dim("supported")
        if coverage:
            return _dim("unresolved", "dependency_missing")
        return _dim("not_applicable")

    def _deliveries(self) -> list[EvidenceDelivery]:
        groups: dict[str, list[_Info]] = {}
        for info in self._executions():
            groups.setdefault(jcs(info.assertion["delivery"]).decode("utf-8"), []).append(info)
        deliveries: list[EvidenceDelivery] = []
        for key in sorted(groups, key=_utf16_order):
            outcomes = {
                info.assertion["outcome"]
                for info in groups[key]
                if info.assertion["phase"] != "dispatch"
            }
            state = "conflict" if len(outcomes) > 1 else next(iter(outcomes), "unknown")
            deliveries.append(
                {
                    "delivery": cast(EvidenceScopedId, json.loads(key)),
                    "state": cast(Literal["success", "error", "unknown", "conflict"], state),
                    "basis": sorted({info.hash for info in groups[key]}),
                }
            )
        return deliveries

    # ── Order of evaluation ──────────────────────────────────────────

    def run(self, request_hash: str | None) -> EvidenceSetResult:
        for info in self.infos:
            try:
                info.dimensions["source"] = self._inspect_source(info)
            except Exception as error:  # adapters are caller code
                info.dimensions["source"] = _failure(error)
        for info in self.infos:
            dependency = self._dependencies(info, "source")
            if dependency["state"] != "supported":
                current = info.dimensions["source"]
                info.dimensions["source"] = _merge(
                    max(current["state"], dependency["state"], key=_PRECEDENCE.__getitem__),
                    [*current["basis"], *dependency["basis"]],
                    [*current["reasons"], *dependency["reasons"]],
                )
        for info in self.infos:
            if info.is_execution or info.kind in ("authorization", "report", "effect"):
                info.dimensions["binding"] = self._binding(info)

        requested = self.by_hash.get(request_hash) if request_hash is not None else None
        if requested is not None and requested.kind == "request":
            self.request = requested
        if self.evaluation["purpose"] == "historical":
            self.selected = self.by_hash.get(self.evaluation["dispatch_record"])
            if self.selected is not None and self.selected in self._dispatches():
                self.dispatch = self.selected
                self.decision_time = cast(int, self.dispatch.source["observed_at"])
        else:
            self.decision_time = self.evaluated_at
        for info in self.infos:
            if info.kind == "authorization":
                info.dimensions["authority"] = self._authorize(info)

        effects = [
            info
            for info in self.infos
            if self.request is not None
            and info.kind == "effect"
            and info.target_hash == self.request.hash
            and info.source_supported
        ]
        for info in effects:
            info.dimensions["effect"] = self._join_effect(info)
        coverage = [info for info in self.infos if info.kind == "coverage"]
        for info in coverage:
            info.dimensions["coverage"] = self._coverage(info)

        return {
            "policy": (
                None
                if self.policy is None
                else {"id": self.policy["id"], "hash": _digest(self.policy)}
            ),
            "evaluation": self.evaluation,
            "statements": [
                {"record_hash": info.hash, "dimensions": info.dimensions}
                for info in sorted(self.infos, key=lambda info: info.hash)
            ],
            "request": self._request_result(effects, coverage),
        }

    def _request_result(
        self, effects: list[_Info], coverage: list[_Info]
    ) -> EvidenceRequestResult | None:
        request = self.request
        if request is None:
            return None
        if self.evaluation["purpose"] == "current":
            source = request.dimensions["source"]
            binding = _dim("not_applicable")
        else:
            source = binding = _dim("unresolved", "dependency_missing")
            if self.dispatch is not None:
                binding = self._request_binding(self.dispatch)
            if self.selected is not None and (
                self.dispatch is not None or not self.selected.source_supported
            ):
                source = self.selected.dimensions["source"]
        dimensions: EvidenceDimensions = {
            "integrity": request.dimensions["integrity"],
            "source": source,
            "binding": binding,
            "authority": self._request_authority(binding),
            "effect": self._request_effect(effects),
            "coverage": self._request_coverage(coverage),
            "publication": request.dimensions["publication"],
        }
        required: list[EvidenceDimensionName] = ["integrity"]
        required.extend(["source"] if self.policy is None else self.policy["required"])
        deficient = sorted(name for name in required if dimensions[name]["state"] != "supported")
        return {
            "record_hash": request.hash,
            "dimensions": dimensions,
            "execution": {"deliveries": self._deliveries()},
            "destination_states": [
                {
                    "record_hash": info.hash,
                    "object": cast(EvidenceScopedId, info.assertion["object"]),
                    "version": _object(info.assertion["version"]),
                    "state": info.assertion["state"],
                    "source": info.dimensions["source"],
                    "binding": info.dimensions["effect"],
                }
                for info in sorted(effects, key=lambda info: info.hash)
            ],
            "reliance": {"accepted": not deficient, "deficient": deficient},
        }


_PRECEDENCE: Mapping[EvidenceState, int] = {
    "rejected": 4,
    "conflict": 3,
    "unresolved": 2,
    "supported": 1,
    "not_applicable": 0,
}


def _ref_order(ref: _Object) -> bytes:
    try:
        return jcs(ref)
    except ValueError:  # a lone surrogate in a body that failed its schema
        return b""


def _same(a: _Info, b: _Info, name: str) -> bool:
    return _eq(a.assertion.get(name), b.assertion.get(name))


def _within(interval: _Object, at: int) -> bool:
    return cast(int, interval["not_before"]) <= at < cast(int, interval["expires_at"])
