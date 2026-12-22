# SPDX-License-Identifier: Apache-2.0
"""Per-record verification of one signed AtribRecord.

Python port of the core of ``packages/verify/src/verify-record.ts``:
signature, provenance (§1.2.6), informed_by (§1.2.5), posture (§8.2-§8.4),
capability envelope (§6.7) and cross-attestation (§1.7.6).

Not run by this port: AP2 / Verifiable Intent evidence, authorization
evidence (OAuth, AAuth, x401), evidence envelope projection, delegation
(§1.11.4), directory identity resolution and anchor plurality (§2.11.7).
A result carries no field for any of them, so their absence says nothing
about the record. This function checks no log inclusion either; see
:func:`atrib.verify.verify_proof_bundle`.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import TypedDict

from typing_extensions import NotRequired

from .._ed25519 import ed25519_ok
from ..canon import canonical_cross_attestation_input, canonical_record
from ..encoding import base64url_decode, base64url_encode
from ..hashes import sha256
from ..signing import record_fields_ok
from ..signing import verify_record as verify_record_signature
from ._common import (
    SHA256_REF_RE,
    TRANSACTION,
)

_TOOL_CALL = "https://atrib.dev/v1/types/tool_call"
_GRANULARITY_MULTIPLIER: dict[str, int] = {
    "ms": 1,
    "s": 1000,
    "min": 60_000,
    "h": 3_600_000,
    "d": 86_400_000,
}


class ProvenanceAnnotation(TypedDict):
    token: str
    upstream_record_hash: str | None
    upstream_resolved: bool


class InformedByAnnotation(TypedDict):
    resolved: list[str]
    dangling: list[str]


class MaxAmount(TypedDict):
    currency: str
    value: float


class CapabilityEnvelope(TypedDict, total=False):
    """§6.7.1. Every field is optional; ``{}`` declares no scope."""

    tool_names: list[str]
    event_types: list[str]
    max_amount: MaxAmount
    counterparties: list[str]
    expires_at: int


class ResolvedIdentityClaim(TypedDict):
    creator_key: str
    capabilities: NotRequired[CapabilityEnvelope]


class ResolvedCapabilityFacts(TypedDict, total=False):
    tool_name: str
    transaction_amount: MaxAmount
    transaction_counterparty: str


class CapabilityCheckAnnotation(TypedDict):
    envelope: CapabilityEnvelope | None
    in_envelope: bool
    mismatches: list[str]
    unresolvable: bool


class CrossAttestationAnnotation(TypedDict):
    signers_count: int
    signers_valid: int
    missing: bool
    trust_evaluated: bool
    signers_trusted: NotRequired[int]
    sybil_suspected: NotRequired[bool]


class PostureAnnotation(TypedDict):
    timestamp_granularity: str
    timestamp_consistent: bool
    timestamp_granularity_explicit: bool
    args_commitment_form: str
    result_commitment_form: str
    tool_name_form: str | None


class RecordVerificationResult(TypedDict):
    valid: bool
    signatureOk: bool
    posture: PostureAnnotation
    warnings: list[str]
    provenance: NotRequired[ProvenanceAnnotation]
    informed_by_resolution: NotRequired[InformedByAnnotation]
    capability_check: NotRequired[CapabilityCheckAnnotation]
    cross_attestation: NotRequired[CrossAttestationAnnotation]


def is_trusted_cross_attested(annotation: CrossAttestationAnnotation | None) -> bool:
    """True iff at least two distinct verified signer keys are trusted. Gate
    transaction authority on this, never on ``signers_valid >= 2``."""
    return annotation is not None and annotation.get("signers_trusted", 0) >= 2


def verify_record(
    record: Mapping[str, object],
    *,
    upstream_candidate: Mapping[str, object] | None = None,
    informed_by_candidates: Sequence[Mapping[str, object]] | None = None,
    identity_claim: ResolvedIdentityClaim | None = None,
    resolved_facts: ResolvedCapabilityFacts | None = None,
    trusted_creator_keys: Sequence[str] | None = None,
) -> RecordVerificationResult:
    """Verify one signed record. Always returns a result and never raises."""
    warnings: list[str] = []
    signature_ok = _check_signature(record, warnings)
    result: RecordVerificationResult = {
        "valid": False,
        "signatureOk": signature_ok,
        "posture": _detect_posture(record, warnings),
        "warnings": warnings,
    }

    try:
        token = record.get("provenance_token")
        if isinstance(token, str):
            if len(token) != 22 or not _is_base64url(token):
                warnings.append(
                    "provenance_token has invalid format "
                    f"(expected 22-char base64url): {token[:32]}"
                )
            else:
                result["provenance"] = _resolve_provenance(token, upstream_candidate)

        informed_by = record.get("informed_by")
        if isinstance(informed_by, (list, str)) and len(informed_by) > 0:
            result["informed_by_resolution"] = _resolve_informed_by(
                informed_by, informed_by_candidates or [], warnings
            )

        if identity_claim is not None:
            result["capability_check"] = _capability_check(record, identity_claim, resolved_facts)

        if record.get("event_type") == TRANSACTION:
            result["cross_attestation"] = _cross_attestation(record, trusted_creator_keys)
    except Exception as error:  # §5.8: malformed input never raises
        warnings.append(f"record verification error: {error}")

    result["valid"] = signature_ok and len(warnings) == 0
    return result


def _is_base64url(value: str) -> bool:
    try:
        base64url_decode(value)
        return True
    except ValueError:
        return False


def _signer_entries(record: Mapping[str, object]) -> list[object]:
    signers = record.get("signers")
    return list(signers) if isinstance(signers, list) else []


def _check_signature(record: Mapping[str, object], warnings: list[str]) -> bool:
    # §1.2.1 + §1.7.6: a transaction carrying signers[] may omit the
    # top-level signature. The creator's signer entry is then the base path.
    creator_path = record.get("event_type") == TRANSACTION and bool(_signer_entries(record))
    label = "creator signer" if creator_path else "signature"
    try:
        if creator_path:
            # TypeScript stops at the signature here. §1.4.3 requires every step.
            ok = _verify_creator_signer(record) and record_fields_ok(record)
        else:
            signature = record.get("signature")
            creator_key = record.get("creator_key")
            ok = (
                isinstance(signature, str)
                and isinstance(creator_key, str)
                and _is_base64url(signature)
                and _is_base64url(creator_key)
                and verify_record_signature(record)
            )
    except Exception as error:
        warnings.append(f"{label} verification error: {error}")
        return False
    if not ok:
        warnings.append(f"{label} verification failed")
    return ok


def _verify_entry(entry: object, message: bytes) -> str | None:
    """The entry's creator_key when its signature verifies, else None."""
    if not isinstance(entry, dict):
        return None
    creator_key = entry.get("creator_key")
    signature = entry.get("signature")
    if not isinstance(creator_key, str) or not isinstance(signature, str):
        return None
    try:
        public_key = base64url_decode(creator_key)
        decoded = base64url_decode(signature)
    except ValueError:
        return None
    return creator_key if ed25519_ok(decoded, message, public_key) else None


def _verify_creator_signer(record: Mapping[str, object]) -> bool:
    mine = [
        entry
        for entry in _signer_entries(record)
        if isinstance(entry, dict) and entry.get("creator_key") == record.get("creator_key")
    ]
    if not mine:
        return False
    message = canonical_cross_attestation_input(record)
    return any(_verify_entry(entry, message) is not None for entry in mine)


def _record_hash_bytes(record: Mapping[str, object]) -> bytes | None:
    try:
        return sha256(canonical_record(record))
    except Exception:  # not canonicalizable, so it matches nothing
        return None


def _resolve_provenance(
    token: str, upstream: Mapping[str, object] | None
) -> ProvenanceAnnotation:
    digest = _record_hash_bytes(upstream) if upstream is not None else None
    if digest is None or base64url_encode(digest[:16]) != token:
        return {"token": token, "upstream_record_hash": None, "upstream_resolved": False}
    return {
        "token": token,
        "upstream_record_hash": f"sha256:{digest.hex()}",
        "upstream_resolved": True,
    }


def _resolve_informed_by(
    entries: Sequence[object],
    candidates: Sequence[Mapping[str, object]],
    warnings: list[str],
) -> InformedByAnnotation:
    hashes: set[str] = set()
    for candidate in candidates:
        digest = _record_hash_bytes(candidate)
        if digest is not None:
            hashes.add(f"sha256:{digest.hex()}")
    resolved: list[str] = []
    dangling: list[str] = []
    for entry in entries:
        if not isinstance(entry, str) or SHA256_REF_RE.fullmatch(entry) is None:
            warnings.append(f"informed_by entry has invalid format: {str(entry)[:80]}")
        elif entry in hashes:
            resolved.append(entry)
        else:
            dangling.append(entry)
    return {"resolved": resolved, "dangling": dangling}


def _is_number(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _js_number(value: object) -> str:
    """Format a number the way a JS template string does (1.0 -> "1")."""
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _capability_check(
    record: Mapping[str, object],
    claim: ResolvedIdentityClaim,
    facts: ResolvedCapabilityFacts | None,
) -> CapabilityCheckAnnotation:
    """§6.7.2. Mismatches are signals (§6.7.3) and never become warnings."""
    envelope = claim.get("capabilities")
    if not envelope:
        return {"envelope": None, "in_envelope": True, "mismatches": [], "unresolvable": False}
    known: ResolvedCapabilityFacts = facts or {}
    mismatches: list[str] = []
    unresolvable = False
    event_type = record.get("event_type")

    expires_at = envelope.get("expires_at")
    timestamp = record.get("timestamp")
    if (
        isinstance(expires_at, (int, float))
        and isinstance(timestamp, (int, float))
        and timestamp > expires_at
    ):
        mismatches.append(
            f"envelope expired at {_js_number(expires_at)}; "
            f"record timestamp {_js_number(timestamp)}"
        )

    event_types = envelope.get("event_types")
    if isinstance(event_types, list) and event_types and event_type not in event_types:
        mismatches.append(f"event_type '{event_type}' not in allowlist")

    tool_names = envelope.get("tool_names")
    if isinstance(tool_names, list) and tool_names and event_type == _TOOL_CALL:
        tool_name: object = known.get("tool_name", record.get("tool_name"))
        if isinstance(tool_name, str) and tool_name:
            if tool_name not in tool_names:
                mismatches.append(f"tool_name '{tool_name}' not in allowlist")
        else:
            unresolvable = True

    if event_type == TRANSACTION:
        max_amount = envelope.get("max_amount")
        if max_amount:
            amount = known.get("transaction_amount")
            if not amount:
                unresolvable = True
            elif amount["currency"] != max_amount["currency"]:
                mismatches.append(
                    f"transaction currency '{amount['currency']}' does not match "
                    f"envelope currency '{max_amount['currency']}'"
                )
            elif amount["value"] > max_amount["value"]:
                mismatches.append(
                    f"transaction amount {_js_number(amount['value'])} exceeds "
                    f"envelope max {_js_number(max_amount['value'])}"
                )
        counterparties = envelope.get("counterparties")
        if isinstance(counterparties, list) and counterparties:
            counterparty = known.get("transaction_counterparty")
            if not counterparty:
                unresolvable = True
            elif counterparty not in counterparties:
                mismatches.append(f"counterparty '{counterparty}' not in allowlist")

    return {
        "envelope": envelope,
        "in_envelope": len(mismatches) == 0,
        "mismatches": mismatches,
        "unresolvable": unresolvable,
    }


def _cross_attestation(
    record: Mapping[str, object], trusted_creator_keys: Sequence[str] | None
) -> CrossAttestationAnnotation:
    """§1.7.6 (D052). A signal: it never adds a warning or flips ``valid``."""
    signers = _signer_entries(record)
    # Keyed by decoded bytes: base64url has unused trailing bits, so one key
    # has several spellings and must still count once.
    valid_keys: dict[bytes, set[str]] = {}
    if signers:
        try:
            message = canonical_cross_attestation_input(record)
        except Exception:  # every signer is then unverifiable
            pass
        else:
            for entry in signers:
                key = _verify_entry(entry, message)
                if key is not None:
                    valid_keys.setdefault(base64url_decode(key), set()).add(key)
    count = len(valid_keys)
    annotation: CrossAttestationAnnotation = {
        "signers_count": len(signers),
        "signers_valid": count,
        "missing": count < 2,
        "trust_evaluated": trusted_creator_keys is not None,
    }
    if trusted_creator_keys is not None:
        allowed = set(trusted_creator_keys)
        trusted = sum(1 for names in valid_keys.values() if names & allowed)
        annotation["signers_trusted"] = trusted
        annotation["sybil_suspected"] = count >= 2 and trusted < 2
    return annotation


def _detect_posture(record: Mapping[str, object], warnings: list[str]) -> PostureAnnotation:
    declared = record.get("timestamp_granularity")
    explicit = isinstance(declared, str)
    granularity = declared if isinstance(declared, str) else "ms"
    multiplier = _GRANULARITY_MULTIPLIER.get(granularity)
    timestamp = record.get("timestamp")
    consistent = (
        multiplier is not None
        and isinstance(timestamp, (int, float))
        and _is_number(timestamp)
        and timestamp % multiplier == 0
    )
    if not consistent:
        warnings.append(
            f"timestamp_granularity declares '{granularity}' but timestamp "
            f"{_js_number(timestamp)} is not a multiple of {multiplier or 'undefined'}"
        )
    tool_name = record.get("tool_name")
    tool_name_form: str | None = None
    if isinstance(tool_name, str):
        tool_name_form = "hashed" if SHA256_REF_RE.fullmatch(tool_name) else "plain"
    return {
        "timestamp_granularity": granularity,
        "timestamp_consistent": consistent,
        "timestamp_granularity_explicit": explicit,
        "args_commitment_form": (
            "salted-sha256" if isinstance(record.get("args_salt"), str) else "plain-sha256"
        ),
        "result_commitment_form": (
            "salted-sha256" if isinstance(record.get("result_salt"), str) else "plain-sha256"
        ),
        "tool_name_form": tool_name_form,
    }
