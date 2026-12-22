# SPDX-License-Identifier: Apache-2.0
"""Source-bound evidence bodies: schemas, commitment and producer helpers.

Python port of ``packages/mcp/src/evidence-body.ts`` (spec §1.12, D189). An
evidence statement is a signed record plus the private body its ``args_hash``
commits. The record's ``event_type`` selects one of six closed body shapes.
Unknown fields are rejected and absent optional fields are omitted, never
``None``.

TypeScript producers assemble a body, commit it and sign the record by hand.
:func:`build_evidence_body` and :func:`build_and_sign_evidence_record` do
those steps in one place. The caller must keep the returned body with the
record: without it, a receiver can only leave the statement unresolved.
"""

from __future__ import annotations

import math
import re
import secrets
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from types import MappingProxyType
from typing import Literal, TypedDict, cast

from typing_extensions import NotRequired

from ._whatwg_url import form_keys, parse_url_parts
from .chain import genesis_chain_root
from .commitment import create_json_commitment
from .encoding import base64url_decode, base64url_encode
from .hashes import record_hash_ref
from .records import build_and_sign_emit_record
from .signer_socket import SignerSocket
from .types import AtribRecord

EVIDENCE_PREFIX = "https://atrib.dev/evidence/v1/"
DECLARED_METHOD = f"{EVIDENCE_PREFIX}method/declared"

EvidenceKind = Literal[
    "request", "authorization", "observation", "report", "effect", "coverage"
]
EVIDENCE_KINDS: tuple[EvidenceKind, ...] = (
    "request",
    "authorization",
    "observation",
    "report",
    "effect",
    "coverage",
)
#: The six evidence ``event_type`` URIs, keyed by body kind.
EVIDENCE_TYPES: Mapping[EvidenceKind, str] = MappingProxyType(
    {kind: EVIDENCE_PREFIX + kind for kind in EVIDENCE_KINDS}
)

MAX_SAFE_INTEGER = 2**53 - 1
_MAX_JSON_NODES = 100_000
_MAX_JSON_DEPTH = 64


# ── Shapes ───────────────────────────────────────────────────────────────


class EvidenceScopedId(TypedDict):
    namespace: str
    id: str


class EvidenceDescriptor(TypedDict):
    service: str
    operation: str
    resource: EvidenceScopedId
    parameters: object
    version: NotRequired[str]


class EvidenceSource(TypedDict):
    kind: Literal["declared", "boundary", "query", "receipt", "manifest"]
    identity: EvidenceScopedId
    method: str
    observed_at: NotRequired[int]
    locator: NotRequired[str]


class EvidenceBasisRef(TypedDict):
    relation: Literal["authority", "source", "binding", "expected", "captured"]
    kind: Literal["record", "artifact"]
    hash: str
    media_type: NotRequired[str]
    locator: NotRequired[str]


class EvidencePolicyRule(TypedDict):
    type: str
    signer_keys: list[str]
    source_keys: list[str]
    source: EvidenceScopedId
    methods: list[str]
    subject_namespace: str
    max_age_ms: int
    authority_versions: list[str]
    authorized_descriptors: list[EvidenceDescriptor]
    authority_basis: list[str]


class EvidencePolicy(TypedDict):
    id: str
    rules: list[EvidencePolicyRule]
    required: list[Literal["source", "binding", "authority", "effect", "coverage"]]


class EvidenceEvaluation(TypedDict):
    """``dispatch_record`` is required for ``historical`` and forbidden for
    ``current``."""

    purpose: Literal["current", "historical"]
    evaluated_at: int
    dispatch_record: NotRequired[str]


# ── Errors ───────────────────────────────────────────────────────────────


class EvidenceSchemaError(ValueError):
    """A body, policy, evaluation or snapshot does not fit its closed schema."""


class EvidenceResourceLimitError(ValueError):
    """An input exceeds an implementation limit. The message is always
    ``resource_limit``, the reason code receivers report."""

    def __init__(self) -> None:
        super().__init__("resource_limit")


# ── Locators ─────────────────────────────────────────────────────────────

# JavaScript's \s, which differs from Python's.
JS_WHITESPACE = (
    "\t\n\x0b\x0c\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)
_ASCII_I = re.ASCII | re.IGNORECASE
_BEARER_RE = re.compile(rf"\bbearer[{JS_WHITESPACE}]+", _ASCII_I)
_CREDENTIAL_KEY_RE = re.compile(
    r"token|signature|credential|secret|password|authorization|api[_-]?key|\Asig\Z|\Akey\Z",
    _ASCII_I,
)
_PERCENT_RUN_RE = re.compile(r"(?:%[0-9A-Fa-f]{2})+")
_PERCENT_ASCII_RE = re.compile(r"%([0-7][0-9A-Fa-f])")


def _decode_percent(value: str) -> str:
    """``decodeURIComponent``, falling back to ASCII escapes only so bearer
    forms are recognized even beside malformed or non-UTF-8 escapes."""
    malformed = re.search(r"%(?![0-9A-Fa-f]{2})", value)
    if malformed is None:
        try:
            return _PERCENT_RUN_RE.sub(
                lambda run: bytes.fromhex(run.group().replace("%", "")).decode("utf-8"),
                value,
            )
        except UnicodeDecodeError:
            pass
    return _PERCENT_ASCII_RE.sub(lambda match: chr(int(match.group(1), 16)), value)


def is_evidence_locator(value: object) -> bool:
    """True for a relative or absolute retrieval hint that parses as a URL and
    carries no recognizable credential."""
    if not isinstance(value, str) or not value:
        return False
    if _BEARER_RE.search(value) or _BEARER_RE.search(_decode_percent(value)):
        return False
    parts = parse_url_parts(value)
    if parts is None or parts.has_credentials:
        return False
    keys = [*form_keys(parts.query), *form_keys(parts.fragment.removeprefix("?"))]
    return not any(_CREDENTIAL_KEY_RE.search(key) for key in keys)


# ── Closed schemas ───────────────────────────────────────────────────────

_Check = Callable[[object, str], None]
_Object = dict[str, object]

# ASCII classes, not IGNORECASE: Unicode folding would admit U+017F and U+212A.
_URI_RE = re.compile(r"[A-Za-z][A-Za-z0-9+.\-]*:")
_HASH_RE = re.compile(r"sha256:[0-9a-f]{64}")
_KEY_RE = re.compile(r"[A-Za-z0-9_-]{43}")
_NONCE_RE = re.compile(r"[A-Za-z0-9_-]{22,}")


def _require(condition: bool, path: str, message: str) -> None:
    if not condition:
        raise EvidenceSchemaError(f"atrib: invalid evidence {path}: {message}")


def _string(value: object, path: str) -> str:
    if not isinstance(value, str) or not value:
        raise EvidenceSchemaError(f"atrib: invalid evidence {path}: expected a nonempty string")
    return value


def _text(value: object, path: str) -> None:
    _string(value, path)


def _pattern(pattern: re.Pattern[str], message: str) -> _Check:
    def check(value: object, path: str) -> None:
        _require(pattern.fullmatch(_string(value, path)) is not None, path, message)

    return check


def _uri(value: object, path: str) -> None:
    _require(_URI_RE.match(_string(value, path)) is not None, path, "expected an absolute URI")


def _locator(value: object, path: str) -> None:
    _require(is_evidence_locator(value), path, "expected a locator without credentials")


def is_safe_integer(value: object) -> bool:
    """``Number.isSafeInteger`` over parsed JSON: integral floats count, bools do not."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    if isinstance(value, float) and not value.is_integer():
        return False
    return abs(value) <= MAX_SAFE_INTEGER


def _time(value: object, path: str) -> None:
    _require(
        is_safe_integer(value) and cast(float, value) >= 0,
        path,
        "expected nonnegative integer milliseconds",
    )


def _bool(value: object, path: str) -> None:
    _require(isinstance(value, bool), path, "expected a boolean")


def _enum(*options: str) -> _Check:
    def check(value: object, path: str) -> None:
        _require(
            isinstance(value, str) and value in options, path, f"expected one of {options}"
        )

    return check


def _json(value: object, path: str) -> None:
    try:
        check_evidence_json(value)
    except TypeError as exc:
        raise EvidenceSchemaError(f"atrib: invalid evidence {path}: expected JSON") from exc


def _array(item: _Check) -> _Check:
    def check(value: object, path: str) -> None:
        if not isinstance(value, list):
            raise EvidenceSchemaError(f"atrib: invalid evidence {path}: expected an array")
        for index, child in enumerate(value):
            item(child, f"{path}[{index}]")

    return check


def _closed(
    required: Mapping[str, _Check],
    optional: Mapping[str, _Check] | None = None,
    refine: Callable[[_Object, str], None] | None = None,
) -> _Check:
    """A ``z.strictObject``: exactly these fields, then the cross-field rule."""
    known = {**required, **(optional or {})}

    def check(value: object, path: str) -> None:
        if not isinstance(value, dict):
            raise EvidenceSchemaError(f"atrib: invalid evidence {path}: expected an object")
        for name in value:
            _require(name in known, path, f"unrecognized field {name!r}")
        for name in required:
            _require(name in value, path, f"missing field {name!r}")
        for name, child in value.items():
            known[name](child, f"{path}.{name}")
        if refine is not None:
            refine(value, path)

    return check


def _get(value: object, *names: str) -> object:
    """Walk already-checked objects; ``None`` where an optional field is absent."""
    for name in names:
        value = value.get(name) if isinstance(value, dict) else None
    return value


def _basis_of(value: _Object) -> list[_Object]:
    return cast("list[_Object]", value["basis"])


def _refine_interval(value: _Object, path: str) -> None:
    _require(
        cast(int, value["not_before"]) < cast(int, value["expires_at"]),
        path,
        "not_before must be before expires_at",
    )


def _refine_source(value: _Object, path: str) -> None:
    _require(
        value["kind"] != "declared" or "observed_at" not in value,
        path,
        "a declared source has no observed_at",
    )


def _refine_execution(value: _Object, path: str) -> None:
    allowed = {
        "dispatch": ("pending",),
        "response": ("success", "error"),
        "failure": ("error", "unknown"),
    }[cast(str, value["phase"])]
    _require(value["outcome"] in allowed, path, "outcome does not fit the phase")


def _refine_coverage(value: _Object, path: str) -> None:
    for name in ("expected", "captured"):
        ids = [(item["namespace"], item["id"]) for item in cast("list[_Object]", value[name])]
        _require(len(set(ids)) == len(ids), path, f"duplicate id in {name}")


_hash = _pattern(_HASH_RE, "expected sha256:<64 lowercase hex>")
_key = _pattern(_KEY_RE, "expected a 43-character base64url key")
_scoped_id = _closed({"namespace": _uri, "id": _text})
_descriptor = _closed(
    {"service": _uri, "operation": _text, "resource": _scoped_id, "parameters": _json},
    {"version": _text},
)
_source = _closed(
    {
        "kind": _enum("declared", "boundary", "query", "receipt", "manifest"),
        "identity": _scoped_id,
        "method": _uri,
    },
    {"observed_at": _time, "locator": _locator},
    _refine_source,
)
_basis = _array(
    _closed(
        {
            "relation": _enum("authority", "source", "binding", "expected", "captured"),
            "kind": _enum("record", "artifact"),
            "hash": _hash,
        },
        {"media_type": _text, "locator": _locator},
    )
)


def _nonce(value: object, path: str) -> None:
    nonce = _string(value, path)
    canonical = _NONCE_RE.fullmatch(nonce) is not None and len(nonce) % 4 != 1
    # 22 characters already carry 16 bytes; re-encoding rejects stray low bits.
    _require(
        canonical and base64url_encode(base64url_decode(nonce)) == nonce,
        path,
        "expected at least 16 bytes of canonical base64url",
    )


_KERNEL: Mapping[str, _Check] = {
    "nonce": _nonce,
    "subject": _scoped_id,
    "source": _source,
    "basis": _basis,
}
_target = _closed({"record_hash": _hash})
_request = _closed({"descriptor": _descriptor, "execution": _scoped_id})
_authorization = _closed(
    {
        "decision": _enum("allow", "deny", "escalate"),
        "authority_version": _text,
        "not_before": _time,
        "expires_at": _time,
    },
    refine=_refine_interval,
)
_execution = _closed(
    {
        "phase": _enum("dispatch", "response", "failure"),
        "descriptor": _descriptor,
        "execution": _scoped_id,
        "native_invocation": _scoped_id,
        "delivery": _scoped_id,
        "outcome": _enum("pending", "success", "error", "unknown"),
    },
    {"destination_request": _scoped_id},
    _refine_execution,
)
_capture = _closed(
    {"phase": _enum("capture"), "occurrence": _scoped_id, "artifact_hash": _hash}
)
_report = _closed({"status": _enum("success", "failure", "unknown"), "text": _text})
_effect = _closed(
    {
        "object": _scoped_id,
        "payload_hash": _hash,
        "version": _closed({"kind": _enum("native", "snapshot"), "value": _text}),
        "state": _json,
    },
    {"binding": _closed({"observation_record": _hash, "destination_request": _scoped_id})},
)
_coverage = _closed(
    {
        "surface": _scoped_id,
        "start": _text,
        "end": _text,
        "expected": _array(_scoped_id),
        "captured": _array(_scoped_id),
        "gaps": _array(_closed({"reason": _text}, {"id": _scoped_id})),
    },
    refine=_refine_coverage,
)


def _body(
    assertion: _Check,
    source_kinds: tuple[str, ...],
    *,
    target: bool,
    observed: bool = False,
    basis_relation: str | None = None,
    artifact_field: str | None = None,
    subject_field: str | None = None,
) -> _Check:
    """The shared kernel plus one kind's rules (docs/source-bound-evidence.md §3)."""

    def refine(value: _Object, path: str) -> None:
        kind = _get(value, "source", "kind")
        _require(kind in source_kinds, f"{path}.source.kind", f"expected one of {source_kinds}")
        _require(
            not observed or _get(value, "source", "observed_at") is not None,
            f"{path}.source",
            "missing field 'observed_at'",
        )
        if basis_relation is not None:
            _require(
                any(ref["relation"] == basis_relation for ref in _basis_of(value)),
                f"{path}.basis",
                f"needs a {basis_relation} entry",
            )
        if artifact_field is not None:
            cited = _get(value, "assertion", artifact_field)
            _require(
                any(
                    ref["relation"] == "source"
                    and ref["kind"] == "artifact"
                    and ref["hash"] == cited
                    for ref in _basis_of(value)
                ),
                f"{path}.basis",
                f"needs a source artifact matching assertion.{artifact_field}",
            )
        if subject_field is not None:
            _require(
                value["subject"] == _get(value, "assertion", subject_field),
                f"{path}.subject",
                f"must equal assertion.{subject_field}",
            )

    required = {**_KERNEL, "assertion": assertion}
    if target:
        required["target"] = _target
    return _closed(required, refine=refine)


_execution_body = _body(
    _execution, ("boundary",), target=True, observed=True, basis_relation="source"
)
_capture_body = _body(
    _capture,
    ("boundary",),
    target=False,
    observed=True,
    artifact_field="artifact_hash",
    subject_field="occurrence",
)


def _observation(value: object, path: str) -> None:
    is_capture = _get(value, "assertion", "phase") == "capture"
    (_capture_body if is_capture else _execution_body)(value, path)


_BODIES: Mapping[str, _Check] = {
    "request": _body(_request, ("declared", "boundary"), target=False),
    "authorization": _body(
        _authorization, ("declared",), target=True, basis_relation="authority"
    ),
    "observation": _observation,
    "report": _body(_report, ("declared",), target=True),
    "effect": _body(
        _effect,
        ("query", "receipt"),
        target=True,
        observed=True,
        artifact_field="payload_hash",
    ),
    "coverage": _body(
        _coverage,
        ("manifest",),
        target=False,
        observed=True,
        basis_relation="source",
        subject_field="surface",
    ),
}
_snapshot = _closed(
    {"version": _text, "revoked": _bool, "not_before": _time, "expires_at": _time},
    refine=_refine_interval,
)


def _refine_policy(value: _Object, path: str) -> None:
    required = cast("list[str]", value["required"])
    _require(len(set(required)) == len(required), f"{path}.required", "duplicate dimension")
    rules = cast("list[EvidencePolicyRule]", value["rules"])
    for index, a in enumerate(rules):
        for b in rules[index + 1 :]:
            _require(
                not (
                    a["type"] == b["type"]
                    and a["source"] == b["source"]
                    and a["subject_namespace"] == b["subject_namespace"]
                    and not set(a["signer_keys"]).isdisjoint(b["signer_keys"])
                    and not set(a["methods"]).isdisjoint(b["methods"])
                ),
                f"{path}.rules",
                "rules overlap",
            )


_policy = _closed(
    {
        "id": _text,
        "rules": _array(
            _closed(
                {
                    "type": _uri,
                    "signer_keys": _array(_key),
                    "source_keys": _array(_key),
                    "source": _scoped_id,
                    "methods": _array(_uri),
                    "subject_namespace": _uri,
                    "max_age_ms": _time,
                    "authority_versions": _array(_text),
                    "authorized_descriptors": _array(_descriptor),
                    "authority_basis": _array(_hash),
                }
            )
        ),
        "required": _array(_enum("source", "binding", "authority", "effect", "coverage")),
    },
    refine=_refine_policy,
)
_current = _closed({"purpose": _enum("current"), "evaluated_at": _time})
_historical = _closed(
    {"purpose": _enum("historical"), "evaluated_at": _time, "dispatch_record": _hash}
)


def check_evidence_json(value: object) -> None:
    """Require JSON within the implementation limits (100,000 nodes, depth 64).

    Raises :class:`EvidenceResourceLimitError` past a limit, which also stops
    cyclic input, and ``TypeError`` for a value JSON cannot carry.
    """
    nodes = 0

    def walk(node: object, depth: int) -> None:
        nonlocal nodes
        nodes += 1
        if nodes > _MAX_JSON_NODES or depth > _MAX_JSON_DEPTH:
            raise EvidenceResourceLimitError()
        if node is None or isinstance(node, (str, bool, int)):
            return
        if isinstance(node, float) and math.isfinite(node):
            return
        if isinstance(node, list):
            for child in node:
                walk(child, depth + 1)
            return
        if isinstance(node, dict) and all(isinstance(name, str) for name in node):
            for child in node.values():
                walk(child, depth + 1)
            return
        raise TypeError("atrib: evidence body must be JSON")

    walk(value, 0)


def validate_evidence_body(kind: EvidenceKind, body: object) -> None:
    """Check a body against its closed schema. Raises :class:`EvidenceSchemaError`."""
    check = _BODIES.get(kind)
    if check is None:
        raise EvidenceSchemaError(f"atrib: unknown evidence kind {kind!r}")
    check(body, kind)


def validate_evidence_policy(policy: object) -> None:
    """Check a receiver policy. Raises :class:`EvidenceSchemaError`."""
    _policy(policy, "policy")


def validate_evidence_evaluation(evaluation: object) -> None:
    """Check an evaluation request. Raises :class:`EvidenceSchemaError`."""
    is_historical = _get(evaluation, "purpose") == "historical"
    (_historical if is_historical else _current)(evaluation, "evaluation")


def validate_authority_snapshot(snapshot: object) -> None:
    """Check a pinned authority snapshot. Raises :class:`EvidenceSchemaError`."""
    _snapshot(snapshot, "authority snapshot")


# ── Commitment and producer helpers ──────────────────────────────────────


def create_evidence_nonce() -> str:
    """16 cryptographically random bytes as unpadded base64url (rule E01)."""
    return base64url_encode(secrets.token_bytes(16))


def commit_evidence_body(kind: EvidenceKind, body: object) -> str:
    """Validate a body and return the ``args_hash`` that commits it."""
    check_evidence_json(body)
    validate_evidence_body(kind, body)
    return create_json_commitment(body, "plain-sha256")["hash"]


def build_evidence_body(
    kind: EvidenceKind,
    *,
    subject: EvidenceScopedId,
    assertion: Mapping[str, object],
    source: EvidenceSource,
    basis: Sequence[EvidenceBasisRef] = (),
    target_record_hash: str | None = None,
    nonce: str | None = None,
) -> dict[str, object]:
    """Assemble and validate one evidence body.

    A fresh nonce is generated unless one is given. ``target_record_hash``
    names the request record and is required by every kind except request,
    capture and coverage, which must omit it.
    """
    body: dict[str, object] = {
        "nonce": create_evidence_nonce() if nonce is None else nonce,
        "subject": dict(subject),
        "assertion": dict(assertion),
        "source": dict(source),
        "basis": [dict(ref) for ref in basis],
    }
    if target_record_hash is not None:
        body["target"] = {"record_hash": target_record_hash}
    check_evidence_json(body)
    validate_evidence_body(kind, body)
    return body


@dataclass(frozen=True)
class EvidenceStatement:
    """A signed record and the private body that opens it. Store both together
    before treating the statement as recorded (rule E03)."""

    record: AtribRecord
    body: dict[str, object]
    record_hash: str


def build_and_sign_evidence_record(
    kind: EvidenceKind,
    body: dict[str, object],
    *,
    private_key: bytes | None = None,
    signer: SignerSocket | None = None,
    context_id: str,
    chain_root: str,
    informed_by: list[str] | None = None,
    provenance_token: str | None = None,
    timestamp_ms: int | None = None,
) -> EvidenceStatement:
    """Commit ``body`` and sign the record that carries it. No I/O.

    Raises ``ValueError`` when the body or the record would be rejected by a
    receiver. Exactly one of ``private_key`` and ``signer`` is required.
    """
    args_hash = commit_evidence_body(kind, body)
    record = build_and_sign_emit_record(
        private_key=private_key,
        signer=signer,
        event_type=EVIDENCE_TYPES[kind],
        context_id=context_id,
        chain_root=chain_root,
        content=body,
        informed_by=informed_by,
        provenance_token=provenance_token,
        args_hash=args_hash,
        timestamp_ms=timestamp_ms,
    )
    if not valid_evidence_carrier(record):
        raise ValueError("atrib: record fields do not fit an evidence statement")
    return EvidenceStatement(record=record, body=body, record_hash=record_hash_ref(record))


# ── Carrier ──────────────────────────────────────────────────────────────

_FORBIDDEN_CARRIER = (
    "result_hash",
    "result_salt",
    "args_salt",
    "signers",
    "checkpoint",
    "annotates",
    "revises",
)
_REQUIRED_CARRIER = (
    "spec_version",
    "creator_key",
    "chain_root",
    "event_type",
    "context_id",
    "timestamp",
    "args_hash",
    "signature",
)
_GRANULARITY_MS = {"ms": 1, "s": 1000, "min": 60_000, "h": 3_600_000, "d": 86_400_000}
_PROVENANCE_RE = re.compile(r"[A-Za-z0-9_-]{22}")


def is_sha256_ref(value: object) -> bool:
    return isinstance(value, str) and _HASH_RE.fullmatch(value) is not None


def _valid_optional_carrier(record: Mapping[str, object]) -> bool:
    if "content_id" in record and not is_sha256_ref(record["content_id"]):
        return False
    if any(
        name in record and not isinstance(record[name], str)
        for name in ("session_token", "tool_name")
    ):
        return False
    if "informed_by" in record:
        informed_by = record["informed_by"]
        if not isinstance(informed_by, list) or not all(map(is_sha256_ref, informed_by)):
            return False
    if "provenance_token" in record:
        token = record["provenance_token"]
        if (
            not isinstance(token, str)
            or _PROVENANCE_RE.fullmatch(token) is None
            or record.get("chain_root") != genesis_chain_root(str(record.get("context_id")))
        ):
            return False
    if "timestamp_granularity" in record:
        granularity = record["timestamp_granularity"]
        unit = _GRANULARITY_MS.get(granularity) if isinstance(granularity, str) else None
        timestamp = record.get("timestamp")
        if (
            unit is None
            or isinstance(timestamp, bool)
            or not isinstance(timestamp, (int, float))
            or timestamp % unit != 0
        ):
            return False
    return True


def valid_evidence_carrier(record: Mapping[str, object]) -> bool:
    """True iff the record has the fields an evidence statement allows (§1.12).
    Checks shape only; :func:`atrib.verify_record` checks the signature."""
    return (
        not any(name in record for name in _FORBIDDEN_CARRIER)
        and _valid_optional_carrier(record)
        and all(name in record for name in _REQUIRED_CARRIER)
        and is_sha256_ref(record["chain_root"])
    )
