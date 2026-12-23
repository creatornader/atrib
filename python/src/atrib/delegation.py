# SPDX-License-Identifier: Apache-2.0
"""Delegation certificates (§1.11, D140, D197).

Python port of ``packages/mcp/src/delegation.ts`` (issuing) and
``packages/verify/src/delegation.ts`` (evaluating). A principal key certifies
a short-lived run key with a scope, an expiry and an optional context. The
run key signs records as any key does; the certificate says who stands behind
it.

Everything the evaluator returns is a signal (§6.7.3). A bad, expired or
out-of-scope certificate never makes a record invalid: at worst the record
is attributed to its signing key alone. The caller supplies every input;
nothing here fetches.
"""

from __future__ import annotations

import re
import sys
import time
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from typing_extensions import NotRequired, TypedDict

from ._ed25519 import ed25519_ok
from ._js_parity import (
    MISSING,
    canonical_base64url,
    includes,
    is_number,
    is_record,
    is_safe_integer,
    less,
    less_equal,
    member,
    same,
    truthy,
)
from .canon import canonical_record, canonical_signing_input
from .chain import genesis_chain_root
from .emergency_key import EmergencyKeyTrust, verify_emergency_key_registration
from .encoding import base64url_decode_canonical, base64url_encode, canonical_key, hex_encode
from .hashes import sha256
from .person_machine import (
    MACHINE_STATEMENT_TYPE,
    statement_errors,
    statement_hash,
    statement_view,
)
from .signing import get_public_key, sign_record, verify_record
from .types import SPEC_VERSION, AtribRecord

#: §1.11.1 literal version discriminator.
DELEGATION_CERT_TYPE = "atrib/delegation-cert/v1"
#: The key_revocation event type (§1.9). It maps to the extension byte in log entries.
EVENT_TYPE_KEY_REVOCATION_URI = "https://atrib.dev/v1/types/key_revocation"

_CERT_REQUIRED_FIELDS = frozenset(
    {"cert_type", "not_after", "principal_key", "run_pubkey", "signature"}
)
_CERT_FIELDS = _CERT_REQUIRED_FIELDS | {"context_id", "not_before", "scope"}
# Used with fullmatch: Python's ``$`` also matches before a trailing newline.
_CERT_HASH_RE = re.compile(r"sha256:[0-9a-f]{64}")
_CONTEXT_ID_RE = re.compile(r"[0-9a-f]{32}")
_KEY_RE = re.compile(r"[A-Za-z0-9_-]{43}")


class DelegationCostPolicy(TypedDict, total=False):
    """§6.7.1 ``cost_policy`` (D165): host-defined tier labels and a token cap."""

    model_tiers: list[str]
    max_tokens: int


class DelegationAmount(TypedDict):
    currency: str
    value: float


class DelegationScope(TypedDict, total=False):
    """§6.7.1 capability envelope, reused verbatim as the certificate scope."""

    tool_names: list[str]
    event_types: list[str]
    max_amount: DelegationAmount
    counterparties: list[str]
    expires_at: int
    cost_policy: DelegationCostPolicy


class DelegationCertificate(TypedDict):
    """A certificate per §1.11.1. Optional members are omitted, never null."""

    cert_type: str
    context_id: NotRequired[str]
    not_after: int
    not_before: NotRequired[int]
    principal_key: str
    run_pubkey: str
    scope: NotRequired[DelegationScope]
    signature: str


class CostPolicyUsage(TypedDict, total=False):
    """Usage facts for :func:`check_cost_policy`."""

    model_tier: str
    tokens_spent: int


class DelegationScopeFacts(CostPolicyUsage, total=False):
    """Caller-owned facts for constraints a signed record does not carry.
    ``trusted_time_ms`` is a host or verifier clock, never the signer's."""

    amount: DelegationAmount
    counterparty_keys: list[str]
    trusted_time_ms: int


class CostPolicyCheck(TypedDict):
    in_scope: bool
    mismatches: list[str]


class DelegationScopeCheck(TypedDict):
    """``fully_evaluated`` is true only when every declared constraint had
    enough evidence. ``attenuation_ok`` stays None until a caller supplies the
    principal's directory envelope."""

    in_scope: bool
    fully_evaluated: bool
    attenuation_ok: bool | None
    mismatches: list[str]
    unverifiable: list[str]


class DelegationCandidate(TypedDict):
    """One certificate's facts when the §1.11.4 ambiguity rule fires."""

    principal_key: str
    cert_hash: str
    in_window: bool
    time_basis: str
    time_trusted: bool
    context_bound: bool | None
    cert_bound: bool | None
    scope_check: DelegationScopeCheck | None


class DelegationOutcome(TypedDict):
    """The §1.11.4 output block. At depth 0 every certificate fact is None,
    unless a covering certificate was rejected: then ``cert_hash``,
    ``cert_valid`` False and ``errors`` say which and why."""

    depth: int
    principal_key: str | None
    cert_hash: str | None
    cert_valid: bool | None
    in_window: bool | None
    time_basis: str | None
    time_trusted: bool | None
    context_bound: bool | None
    cert_bound: bool | None
    scope_check: DelegationScopeCheck | None
    revoked: bool | None
    errors: list[str]
    delegation_unresolved: NotRequired[bool]
    delegation_ambiguous: NotRequired[bool]
    candidates: NotRequired[list[DelegationCandidate]]


class RevokerAuthorization(TypedDict):
    """§1.9.2 outcome. ``rule`` is ``retired_key`` (rule 1),
    ``emergency_key`` (rule 2), ``principal_via_delegation_certificate`` (rule 3) or
    ``person_via_machine_statement`` (rule 4). ``unresolved`` marks a rule 4
    record whose statement did not resolve but whose signer has standing."""

    authorized: bool
    rule: NotRequired[str]
    reason: NotRequired[str]
    unresolved: NotRequired[bool]


class DelegationRevocationEvidence(TypedDict):
    record: Mapping[str, object]
    log_index: int
    emergency_registration: NotRequired[object]
    """§1.9.2 rule 2: the anchored directory state that registered the emergency key."""


@dataclass(frozen=True)
class EmergencyRevokerContext:
    """What §1.9.2 rule 2 needs beyond the revocation record."""

    revocation_log_index: object
    evidence: object | None
    trust: EmergencyKeyTrust | None


class AcceptedRevocation(TypedDict):
    log_index: int
    revoked_key: str
    revocation_reason: str
    rule: str


class RejectedRevocation(TypedDict):
    log_index: object
    revoked_key: str
    reason: str


class UnresolvedRevocation(TypedDict):
    log_index: int
    revoked_key: str
    revocation_reason: str


class DelegationRevocationResolution(TypedDict):
    """``unresolved_keys`` are keys with an unresolved revocation and no
    accepted one."""

    revoked_keys: frozenset[str]
    accepted: list[AcceptedRevocation]
    rejected: list[RejectedRevocation]
    unresolved: list[UnresolvedRevocation]
    unresolved_keys: frozenset[str]


# ── Certificates ─────────────────────────────────────────────────────


def delegation_cert_signing_input(cert: Mapping[str, object]) -> bytes:
    """§1.11.2: JCS of the certificate with ``signature`` omitted."""
    return canonical_signing_input(cert)


def delegation_cert_hash(cert: Mapping[str, object]) -> str:
    """§1.11.2: ``"sha256:" + hex(SHA-256(JCS(full signed certificate)))``."""
    return f"sha256:{hex_encode(sha256(canonical_record(cert)))}"


def _safe_cert_hash(cert: object) -> str:
    if not is_record(cert):
        return ""
    try:
        return delegation_cert_hash(cert)
    except (ValueError, TypeError, RecursionError):
        return ""


def delegation_cert_signature_verifies(cert: Mapping[str, object]) -> bool:
    """Whether the certificate's signature verifies under its declared
    ``principal_key``. Never raises."""
    principal, signature = cert.get("principal_key"), cert.get("signature")
    if not isinstance(principal, str) or not isinstance(signature, str):
        return False
    try:
        return ed25519_ok(
            # Another spelling of the signature would give the certificate
            # another hash, and a revocation names the certificate by its hash.
            base64url_decode_canonical(signature),
            delegation_cert_signing_input(cert),
            base64url_decode_canonical(principal),
        )
    except (ValueError, TypeError, RecursionError):
        return False


def _is_well_formed_key(value: object) -> bool:
    """A 32-byte key in its one canonical base64url spelling, so every rule
    below can compare keys as strings."""
    data = canonical_base64url(value)
    return data is not None and len(data) == 32


def delegation_cert_shape_error(cert: object) -> str | None:
    """§1.11.2 (D197): a certificate carries the v1 ``cert_type`` and exactly
    the §1.11.1 members, so a record-shaped object never reads as one."""
    if not is_record(cert):
        return "cert_fields_invalid"
    if cert.get("cert_type") != DELEGATION_CERT_TYPE:
        return "cert_type_invalid"
    if not _CERT_REQUIRED_FIELDS <= cert.keys() <= _CERT_FIELDS:
        return "cert_fields_invalid"
    return None


def delegation_cert_errors(cert: object) -> list[str]:
    """Validity as delegation evidence per §1.11.2 (empty = valid): shape,
    both keys well formed, two different keys, and the principal's signature.
    Never raises. The depth rule needs the whole certificate set and is
    applied by :func:`evaluate_delegation`."""
    shape_error = delegation_cert_shape_error(cert)
    if shape_error is not None or not is_record(cert):
        return [shape_error or "cert_fields_invalid"]
    errors = [
        code
        for name, code in (
            ("principal_key", "principal_key_malformed"),
            ("run_pubkey", "run_pubkey_malformed"),
        )
        if not _is_well_formed_key(cert[name])
    ]
    if errors:
        return errors
    if cert["run_pubkey"] == cert["principal_key"]:
        return ["self_certificate"]
    if not delegation_cert_signature_verifies(cert):
        return ["principal_signature_invalid"]
    return []


def _is_ms(value: object) -> bool:
    return is_number(value) and float(value).is_integer()


def _check_seed(seed: object) -> None:
    if not isinstance(seed, bytes) or len(seed) != 32:
        raise ValueError("atrib: principal seed must be a 32-byte Ed25519 seed (§1.4.1)")


def issue_delegation_certificate(
    principal_seed: bytes,
    *,
    run_pubkey: str,
    not_after: int,
    not_before: int | None = None,
    context_id: str | None = None,
    scope: DelegationScope | None = None,
) -> DelegationCertificate:
    """Build and sign a certificate (§1.11.1, §1.11.2). Times are Unix ms.
    Options left as None are omitted from the certificate. Raises ValueError on
    invalid input, including a self-certificate, which verifiers reject."""
    _check_seed(principal_seed)
    if not _is_well_formed_key(run_pubkey):
        raise ValueError(
            "atrib: run_pubkey must be a base64url 32-byte Ed25519 public key (§1.4.1)"
        )
    if not _is_ms(not_after) or not_after <= 0:
        raise ValueError("atrib: not_after must be a positive Unix-ms integer (§1.11.1)")
    if not_before is not None:
        if not _is_ms(not_before) or not_before < 0:
            raise ValueError("atrib: not_before must be a non-negative Unix-ms integer (§1.11.1)")
        if not_before > not_after:
            raise ValueError("atrib: not_before must not exceed not_after (§1.11.1)")
    if context_id is not None and _CONTEXT_ID_RE.fullmatch(context_id) is None:
        raise ValueError("atrib: context_id must be exactly 32 lowercase hex chars (§1.11.1)")
    principal_key = base64url_encode(get_public_key(principal_seed))
    if run_pubkey == principal_key:
        raise ValueError(
            "atrib: refusing to issue a self-certificate (run_pubkey equals principal_key, §1.11.2)"
        )
    cert: DelegationCertificate = {
        "cert_type": DELEGATION_CERT_TYPE,
        "not_after": not_after,
        "principal_key": principal_key,
        "run_pubkey": run_pubkey,
        "signature": "",
    }
    if context_id is not None:
        cert["context_id"] = context_id
    if not_before is not None:
        cert["not_before"] = not_before
    if scope is not None:
        cert["scope"] = scope
    key = Ed25519PrivateKey.from_private_bytes(principal_seed)
    cert["signature"] = base64url_encode(key.sign(delegation_cert_signing_input(cert)))
    return cert


def _warn(message: str) -> None:
    print(f"atrib: {message}", file=sys.stderr)


def with_delegation_cert_hash(
    record: Mapping[str, object], certificate: DelegationCertificate | str
) -> dict[str, object]:
    """Stamp ``delegation_cert_hash`` onto an unsigned genesis record body
    (§1.11.3) before :func:`atrib.sign_record` signs it. Pass the certificate,
    or its ``sha256:<64-hex>`` hash.

    Never raises (§5.8). When the record is not its context's genesis, or the
    certificate does not cover its key or has expired, it warns and returns
    the body without the field, so signing proceeds."""
    out: dict[str, object] = {}
    try:
        out = dict(record)
        context_id = out.get("context_id")
        if not isinstance(context_id, str) or out.get("chain_root") != genesis_chain_root(
            context_id
        ):
            _warn(
                "delegation_cert_hash is genesis-record-only (§1.11.3); "
                "record is not the context genesis, signing without the field"
            )
            return out
        if isinstance(certificate, str):
            cert_hash = certificate
        else:
            if not same(certificate["run_pubkey"], out.get("creator_key", MISSING)):
                _warn(
                    "delegation certificate does not cover this record's creator_key "
                    "(§1.11.3), signing without the field"
                )
                return out
            timestamp = out.get("timestamp")
            if is_number(timestamp) and less(certificate["not_after"], timestamp):
                _warn(
                    "delegation certificate is expired for this record's timestamp "
                    "(§1.11.10), signing without the field"
                )
                return out
            cert_hash = delegation_cert_hash(certificate)
        if _CERT_HASH_RE.fullmatch(cert_hash) is None:
            _warn(
                'delegation_cert_hash must be "sha256:" + 64 lowercase hex (§1.11.3), '
                "signing without the field"
            )
            return out
        return {**out, "delegation_cert_hash": cert_hash}
    except Exception as exc:  # §5.8: this sits on the signing path
        _warn(f"with_delegation_cert_hash failed, signing without the field: {exc}")
        return out


def build_run_key_revocation_record(
    principal_seed: bytes,
    *,
    certificate: DelegationCertificate,
    context_id: str,
    revocation_reason: str,
    content_id: str,
    chain_root: str | None = None,
    timestamp: int | None = None,
) -> AtribRecord:
    """Build and sign a ``key_revocation`` that retires the certificate's run
    key (§1.11.5, §1.9.2 rule 3). The principal signs it, and it carries the
    certificate's hash as proof of standing. ``chain_root`` defaults to the
    context's genesis root and ``timestamp`` to now. Raises ValueError when a
    verifier would reject the result."""
    _check_seed(principal_seed)
    if _CONTEXT_ID_RE.fullmatch(context_id) is None:
        raise ValueError("atrib: context_id must be exactly 32 lowercase hex chars (§1.2.1)")
    if revocation_reason not in ("compromise", "retirement"):
        raise ValueError(
            "atrib: run-key revocation_reason must be 'compromise' or 'retirement' (§1.11.5)"
        )
    errors = delegation_cert_errors(certificate)
    if errors:
        raise ValueError(
            f"atrib: certificate is invalid as delegation evidence ({', '.join(errors)}); "
            "verifiers would reject the revocation (§1.11.5)"
        )
    principal_key = base64url_encode(get_public_key(principal_seed))
    if certificate["principal_key"] != principal_key:
        raise ValueError(
            "atrib: signing seed is not the certificate principal; "
            "verifiers would reject the revoker (§1.11.5)"
        )
    return sign_record(
        {
            "spec_version": SPEC_VERSION,
            "content_id": content_id,
            "creator_key": principal_key,
            "chain_root": genesis_chain_root(context_id) if chain_root is None else chain_root,
            "delegation_cert_hash": delegation_cert_hash(certificate),
            "event_type": EVENT_TYPE_KEY_REVOCATION_URI,
            "context_id": context_id,
            "timestamp": int(time.time() * 1000) if timestamp is None else timestamp,
            "revoked_key": certificate["run_pubkey"],
            "revocation_reason": revocation_reason,
        },
        principal_seed,
    )


# ── Scope ────────────────────────────────────────────────────────────


def check_delegation_scope(
    record: Mapping[str, object],
    scope: Mapping[str, object],
    facts: Mapping[str, object] | None = None,
) -> DelegationScopeCheck:
    """§6.7.1 envelope check against the certificate scope (§1.11.4 step 5).
    Every declared constraint is evaluated or listed in ``unverifiable``; a
    missing fact never passes for a check. Signals only."""
    supplied = {name: value for name, value in (facts or {}).items() if value is not None}
    mismatches: list[str] = []
    unverifiable: list[str] = []

    def judge(name: str, known: bool, matches: bool) -> None:
        if not known:
            unverifiable.append(name)
        elif not matches:
            mismatches.append(name)

    tool_names = member(scope, "tool_names")
    if truthy(tool_names):
        known = "tool_name" in record
        judge("tool_names", known, known and includes(tool_names, record["tool_name"]))
    event_types = member(scope, "event_types")
    if truthy(event_types):
        judge("event_types", True, includes(event_types, record.get("event_type", MISSING)))
    max_amount = member(scope, "max_amount")
    if truthy(max_amount):
        amount = supplied.get("amount")
        judge(
            "max_amount",
            amount is not None,
            amount is not None
            and same(member(amount, "currency"), member(max_amount, "currency"))
            and not less(member(max_amount, "value"), member(amount, "value")),
        )
    counterparties = member(scope, "counterparties")
    if truthy(counterparties):
        keys = supplied.get("counterparty_keys")
        judge(
            "counterparties",
            keys is not None,
            isinstance(keys, (list, tuple)) and all(includes(counterparties, k) for k in keys),
        )
    expires_at = member(scope, "expires_at")
    if expires_at is not MISSING:
        now = supplied.get("trusted_time_ms")
        judge("expires_at", now is not None, not less(expires_at, now))
    policy = member(scope, "cost_policy")
    if policy is not MISSING and policy is not None:
        model_tiers = member(policy, "model_tiers")
        if truthy(model_tiers):
            tier = supplied.get("model_tier")
            judge(
                "cost_policy.model_tiers",
                tier is not None,
                tier is not None and includes(model_tiers, tier),
            )
        max_tokens = member(policy, "max_tokens")
        if max_tokens is not MISSING:
            spent = supplied.get("tokens_spent")
            judge("cost_policy.max_tokens", spent is not None, not less(max_tokens, spent))
    return {
        "in_scope": not mismatches,
        "fully_evaluated": not unverifiable,
        "attenuation_ok": None,
        "mismatches": mismatches,
        "unverifiable": unverifiable,
    }


def check_cost_policy(policy: Mapping[str, object], usage: Mapping[str, object]) -> CostPolicyCheck:
    """§6.7.2 cost-policy check (D165) for a caller that holds usage facts.
    Absent constraints and absent facts both produce no mismatch. Signals
    only: an over-budget leg's records stay valid."""
    mismatches: list[str] = []
    model_tiers = policy.get("model_tiers")
    tier = usage.get("model_tier")
    if model_tiers is not None and tier is not None and not includes(model_tiers, tier):
        mismatches.append("cost_policy.model_tiers")
    max_tokens = policy.get("max_tokens")
    spent = usage.get("tokens_spent")
    if max_tokens is not None and spent is not None and less(max_tokens, spent):
        mismatches.append("cost_policy.max_tokens")
    return {"in_scope": not mismatches, "mismatches": mismatches}


# ── Walk ─────────────────────────────────────────────────────────────


def _window(cert: Mapping[str, object]) -> tuple[object, object]:
    not_before = cert.get("not_before")
    return 0 if not_before is None else not_before, cert.get("not_after", MISSING)


def _covers(cert: Mapping[str, object], t: object) -> bool:
    start, end = _window(cert)
    return less_equal(start, t) and less_equal(t, end)


def _windows_overlap(a: Mapping[str, object], b: Mapping[str, object]) -> bool:
    a_start, a_end = _window(a)
    b_start, b_end = _window(b)
    return less_equal(a_start, b_end) and less_equal(b_start, a_end)


def _empty_outcome() -> DelegationOutcome:
    return {
        "depth": 0,
        "principal_key": None,
        "cert_hash": None,
        "cert_valid": None,
        "in_window": None,
        "time_basis": None,
        "time_trusted": None,
        "context_bound": None,
        "cert_bound": None,
        "scope_check": None,
        "revoked": None,
        "errors": [],
    }


def trusted_time_basis(trusted_time_ms: float | None) -> tuple[bool, str]:
    """(usable, §1.11.4 step 3 ``time_basis`` label) of a caller's clock."""
    if trusted_time_ms is None:
        return False, "record_timestamp_claim"
    if is_safe_integer(trusted_time_ms) and trusted_time_ms >= 0:
        return True, "trusted_verifier_time"
    return False, "invalid_trusted_time"


def evaluate_delegation(
    record: Mapping[str, object],
    genesis: Mapping[str, object] | None,
    certificates: Sequence[Mapping[str, object]],
    *,
    revoked_keys: Collection[str] | None = None,
    unresolved_keys: Collection[str] | None = None,
    trusted_time_ms: float | None = None,
    scope_facts: Mapping[str, object] | None = None,
) -> DelegationOutcome:
    """The §1.11.4 walk: record, run key, certificate, principal. Offline,
    deterministic, and never raises.

    ``genesis`` is the context's genesis record when known; it may be the
    record itself. ``revoked_keys`` are keys the caller found revoked at the
    record's log position, and ``unresolved_keys`` those whose only revocation
    is unresolved (:func:`resolve_delegation_revocations` gives both).
    ``trusted_time_ms`` is a verifier clock for the certificate window;
    without it the window is judged against the signer's own timestamp and
    ``time_trusted`` is False. The record's own signature is
    :func:`atrib.verify_record`'s job."""
    try:
        return _walk(
            record,
            genesis,
            certificates,
            revoked_keys or (),
            unresolved_keys or (),
            trusted_time_ms,
            scope_facts,
        )
    except Exception:  # a signal must not break the caller (§5.8)
        return _empty_outcome()


def _walk(
    record: Mapping[str, object],
    genesis: Mapping[str, object] | None,
    certificates: Sequence[Mapping[str, object]],
    revoked_keys: Collection[str],
    unresolved_keys: Collection[str],
    trusted_time_ms: float | None,
    scope_facts: Mapping[str, object] | None,
) -> DelegationOutcome:
    outcome = _empty_outcome()
    creator_key = record.get("creator_key", MISSING)
    # The genesis field commits the genesis signer's own run key, so it says
    # nothing about a record another producer signed.
    committed: str | None = None
    if genesis is not None and same(genesis.get("creator_key", MISSING), creator_key):
        value = genesis.get("delegation_cert_hash")
        committed = value if isinstance(value, str) else None

    covering = [c for c in certificates if same(member(c, "run_pubkey"), creator_key)]
    if not covering:
        if committed is not None:
            outcome["delegation_unresolved"] = True
        return outcome

    # §1.11.2 depth rule: a principal must not itself be a run key under
    # another valid certificate the verifier knows.
    evaluated: list[tuple[Mapping[str, object], str, list[str]]] = []
    for cert in covering:
        errors = delegation_cert_errors(cert)
        if not errors and any(
            other is not cert
            and same(member(other, "run_pubkey"), cert["principal_key"])
            and not delegation_cert_errors(other)
            for other in certificates
        ):
            errors = ["delegation_depth_exceeded"]
        evaluated.append((cert, _safe_cert_hash(cert), errors))
    valid = [(cert, cert_hash) for cert, cert_hash, errors in evaluated if not errors]
    if not valid:
        _, outcome["cert_hash"], outcome["errors"] = evaluated[0]
        outcome["cert_valid"] = False
        return outcome

    time_trusted, time_basis = trusted_time_basis(trusted_time_ms)
    t: object = trusted_time_ms if time_trusted else record.get("timestamp", MISSING)
    facts: dict[str, object] = dict(scope_facts or {})
    if time_trusted:
        facts["trusted_time_ms"] = trusted_time_ms

    def candidate(cert: Mapping[str, object], cert_hash: str) -> DelegationCandidate:
        scope = cert.get("scope")
        return {
            "principal_key": str(cert["principal_key"]),
            "cert_hash": cert_hash,
            "in_window": _covers(cert, t),
            "time_basis": time_basis,
            "time_trusted": time_trusted,
            "context_bound": same(cert["context_id"], record.get("context_id", MISSING))
            if "context_id" in cert
            else None,
            "cert_bound": None if committed is None else committed == cert_hash,
            "scope_check": check_delegation_scope(record, _scope_of(scope), facts)
            if truthy(scope)
            else None,
        }

    # Two valid certificates from different principals over one run key in
    # overlapping windows: surface both. Choosing would be interpretation.
    if any(
        a["principal_key"] != b["principal_key"] and _windows_overlap(a, b)
        for i, (a, _) in enumerate(valid)
        for b, _ in valid[i + 1 :]
    ):
        outcome["delegation_ambiguous"] = True
        outcome["candidates"] = [candidate(cert, cert_hash) for cert, cert_hash in valid]
        return outcome

    selected = next((entry for entry in valid if _covers(entry[0], t)), valid[0])
    chosen = candidate(*selected)
    keys = {creator_key, chosen["principal_key"]}
    revoked: bool | None = False
    if any(canonical_key(key) in keys for key in revoked_keys):
        revoked = True
    elif any(canonical_key(key) in keys for key in unresolved_keys):
        revoked = None
    return {
        "depth": 1,
        "principal_key": chosen["principal_key"],
        "cert_hash": chosen["cert_hash"],
        "cert_valid": True,
        "in_window": chosen["in_window"],
        "time_basis": chosen["time_basis"],
        "time_trusted": chosen["time_trusted"],
        "context_bound": chosen["context_bound"],
        "cert_bound": chosen["cert_bound"],
        "scope_check": chosen["scope_check"],
        "revoked": revoked,
        "errors": [],
    }


def _scope_of(scope: object) -> Mapping[str, object]:
    # A signed scope that is not an object declares no constraint.
    return scope if is_record(scope) else {}


# ── Revokers (§1.9.2) ────────────────────────────────────────────────


def _safe_statement_hash(statement: object) -> str:
    try:
        return statement_hash(statement)
    except ValueError:
        return ""


def _refused(reason: str) -> RevokerAuthorization:
    return {"authorized": False, "reason": reason}


def _text(value: object) -> str:
    return value if isinstance(value, str) else ""


def evaluate_revoker_authorization(
    revocation: Mapping[str, object],
    certificates: Sequence[Mapping[str, object]],
    statements: Sequence[object] = (),
    emergency: EmergencyRevokerContext | None = None,
) -> RevokerAuthorization:
    """Whether a ``key_revocation``'s signer may revoke its ``revoked_key``
    (§1.9.2): the retired key itself (rule 1), the principal of a valid
    certificate over it (rule 3), or the person of a valid machine statement
    over it (rule 4). Rule 2, a pre-registered emergency key, needs the
    anchored directory state that registered it and the trust roots to check
    it, passed as ``emergency``; without them a rule 2 record is not
    authorized. The record's own signature is the caller's."""
    cert_ref = revocation.get("delegation_cert_hash", MISSING)
    machine_ref = revocation.get("machine_statement_hash", MISSING)
    emergency_ref = revocation.get("emergency_signed_by", MISSING)
    if (
        (cert_ref is not MISSING and machine_ref is not MISSING)
        or (emergency_ref is not MISSING and (cert_ref is not MISSING or machine_ref is not MISSING))
        or (emergency_ref is not MISSING and not isinstance(emergency_ref, str))
        or (cert_ref is not MISSING and not isinstance(cert_ref, str))
        or (machine_ref is not MISSING and not isinstance(machine_ref, str))
    ):
        return _refused("record_malformed")
    creator_key = revocation.get("creator_key", MISSING)
    # verify_record refuses a respelled creator_key, but revoked_key is only a
    # claim: a respelled one still revokes the key.
    revoked_key = canonical_key(_text(revocation.get("revoked_key")))
    if same(creator_key, revoked_key):
        return {"authorized": True, "rule": "retired_key"}
    if emergency_ref is not MISSING:
        if emergency is None or not truthy(emergency.evidence) or emergency.trust is None:
            return _refused("emergency_registration_not_resolved")
        result = verify_emergency_key_registration(
            {**revocation, "revoked_key": revoked_key},
            emergency.revocation_log_index,
            emergency.evidence,
            emergency.trust,
        )
        if result["registered"]:
            return {"authorized": True, "rule": "emergency_key"}
        return _refused(f"emergency_{result.get('reason', 'unknown')}")
    if isinstance(machine_ref, str):
        return _evaluate_machine_statement_revoker(
            {**revocation, "revoked_key": revoked_key}, machine_ref, statements
        )
    if isinstance(cert_ref, str):
        cert = next((c for c in certificates if _safe_cert_hash(c) == cert_ref), None)
        if cert is None:
            return _refused("certificate_not_resolved")
        if delegation_cert_errors(cert):
            return _refused("certificate_invalid")
        if cert["run_pubkey"] != revoked_key:
            return _refused("certificate_does_not_cover_revoked_key")
        if cert["principal_key"] != creator_key:
            return _refused("signer_is_not_certificate_principal")
        return {"authorized": True, "rule": "principal_via_delegation_certificate"}
    return _refused("no_authorization_path")


def _evaluate_machine_statement_revoker(
    revocation: Mapping[str, object], machine_ref: str, statements: Sequence[object]
) -> RevokerAuthorization:
    if (
        revocation.get("revocation_reason") not in ("retirement", "compromise")
        or "successor_key" in revocation
    ):
        return _refused("reason_not_permitted")
    creator_key = revocation.get("creator_key", MISSING)
    revoked_key = revocation.get("revoked_key", MISSING)
    objects = [s for s in statements if is_record(s)]
    # Objects with one statement hash are one statement, valid iff one copy
    # is valid (§1.13.1), so prefer a valid copy.
    copies = [s for s in objects if _safe_statement_hash(s) == machine_ref]
    target = next((s for s in copies if not statement_errors(s)), None)
    if target is None:
        if copies:
            return _refused("machine_statement_invalid")
        # §1.9.3: unresolved only when the revoker has standing, shown by
        # another valid machine statement from creator_key for revoked_key.
        for s in objects:
            view = statement_view(s)
            if (
                view.get("statement_type") == MACHINE_STATEMENT_TYPE
                and same(view.get("machine_key", MISSING), revoked_key)
                and same(view.get("person_key", MISSING), creator_key)
                and not statement_errors(s)
            ):
                return {
                    "authorized": False,
                    "reason": "machine_statement_not_resolved",
                    "unresolved": True,
                }
        return _refused("machine_statement_not_resolved")
    view = statement_view(target)
    if view["statement_type"] != MACHINE_STATEMENT_TYPE:
        return _refused("machine_statement_invalid")
    if view["machine_key"] != revoked_key:
        return _refused("machine_statement_does_not_cover_revoked_key")
    if view["person_key"] != creator_key:
        return _refused("signer_is_not_machine_statement_person")
    return {"authorized": True, "rule": "person_via_machine_statement"}


def _is_key(value: object) -> bool:
    return isinstance(value, str) and _KEY_RE.fullmatch(value) is not None


def _revocation_shape_ok(record: Mapping[str, object]) -> bool:
    if record.get("event_type") not in ("key_revocation", EVENT_TYPE_KEY_REVOCATION_URI):
        return False
    reason = record.get("revocation_reason")
    refs = [
        record[name] for name in ("delegation_cert_hash", "machine_statement_hash") if name in record
    ]
    return (
        _is_key(record.get("revoked_key"))
        and reason in ("rotation", "retirement", "compromise")
        and (reason != "rotation" or _is_key(record.get("successor_key")))
        and len(refs) < 2
        and all(isinstance(ref, str) for ref in refs)
    )


def _collation_key(key: str) -> tuple[list[int], list[bool]]:
    """The order JavaScript's localeCompare gives base64url keys: punctuation,
    digits, letters ignoring case, then lowercase first."""
    alphabet = "_-0123456789abcdefghijklmnopqrstuvwxyz"
    return [alphabet.index(ch) for ch in key.lower()], [ch.isupper() for ch in key]


def _revocation_order(
    entry: AcceptedRevocation | UnresolvedRevocation,
) -> tuple[int, tuple[list[int], list[bool]]]:
    return entry["log_index"], _collation_key(entry["revoked_key"])


def resolve_delegation_revocations(
    evidence: Iterable[DelegationRevocationEvidence],
    certificates: Sequence[Mapping[str, object]],
    *,
    at_log_index: float | None = None,
    statements: Sequence[object] = (),
    emergency_key_trust: EmergencyKeyTrust | None = None,
) -> DelegationRevocationResolution:
    """Check log-carried revocations and reduce them to the key sets
    :func:`evaluate_delegation` takes. Each entry needs a valid record
    signature, a revocation shape and an authorized revoker.

    ``at_log_index`` answers for a record at that position: a later revocation
    cannot affect it. Leave it out for the current view. ``statements`` are the
    machine statements rule 4 records reference. Rule 2 records need their
    ``emergency_registration`` evidence and ``emergency_key_trust``."""
    accepted_by_key: dict[str, AcceptedRevocation] = {}
    rejected: list[RejectedRevocation] = []
    unresolved: list[UnresolvedRevocation] = []

    for item in evidence:
        record = item["record"] if is_record(item["record"]) else {}
        log_index: object = item["log_index"]
        revoked_key = canonical_key(_text(record.get("revoked_key")))

        reason: str | None = None
        if at_log_index is not None and not (is_safe_integer(at_log_index) and at_log_index >= 0):
            reason = "invalid_target_log_index"
        elif not is_safe_integer(log_index) or log_index < 0:
            reason = "invalid_log_index"
        elif at_log_index is not None and log_index > at_log_index:
            reason = "not_effective_yet"
        elif not verify_record(record):
            reason = "invalid_record_signature"
        elif not _revocation_shape_ok(record):
            reason = "invalid_record_shape"
        else:
            index = int(log_index)
            revocation_reason = str(record["revocation_reason"])
            authorization = evaluate_revoker_authorization(
                record,
                certificates,
                statements,
                EmergencyRevokerContext(
                    revocation_log_index=index,
                    evidence=item.get("emergency_registration"),
                    trust=emergency_key_trust,
                ),
            )
            if authorization.get("unresolved") is True:
                unresolved.append(
                    {
                        "log_index": index,
                        "revoked_key": revoked_key,
                        "revocation_reason": revocation_reason,
                    }
                )
            elif not authorization["authorized"]:
                reason = "unauthorized_revoker"
            else:
                existing = accepted_by_key.get(revoked_key)
                if existing is None or index < existing["log_index"]:
                    accepted_by_key[revoked_key] = {
                        "log_index": index,
                        "revoked_key": revoked_key,
                        "revocation_reason": revocation_reason,
                        "rule": authorization.get("rule", "unknown"),
                    }
        if reason is not None:
            rejected.append({"log_index": log_index, "revoked_key": revoked_key, "reason": reason})

    accepted = sorted(accepted_by_key.values(), key=_revocation_order)
    unresolved.sort(key=_revocation_order)
    return {
        "revoked_keys": frozenset(accepted_by_key),
        "accepted": accepted,
        "rejected": rejected,
        "unresolved": unresolved,
        "unresolved_keys": frozenset(
            entry["revoked_key"]
            for entry in unresolved
            if entry["revoked_key"] not in accepted_by_key
        ),
    }
