# SPDX-License-Identifier: Apache-2.0
"""Handoff claim verification (§5.5.5).

Python port of ``packages/verify/src/handoff.ts``. A receiving agent checks
the records another agent hands it before citing them in ``informed_by``.

Log inclusion is checked only when a claim carries a proof. Without a
``log_public_key`` the checkpoint itself is unsigned input, so inclusion
then shows only that the proof is self-consistent.
"""

from __future__ import annotations

import base64
import binascii
import re
import time
from collections.abc import Mapping, Sequence
from typing import TypedDict, cast

from typing_extensions import NotRequired

from .._ed25519 import ed25519_ok
from ..canon import canonical_record, jcs
from ..encoding import base64url_decode
from ..hashes import sha256
from ..log_entry import serialize_entry
from ._common import TRANSACTION
from .merkle import leaf_hash, verify_inclusion
from .record import RecordVerificationResult, verify_record

_CONTENT_ID_REQUIRED = (
    "https://atrib.dev/v1/types/tool_call",
    TRANSACTION,
    "https://atrib.dev/v1/types/directory_anchor",
    "https://atrib.dev/v1/types/session_checkpoint",
)
_MISSING = object()
_SIG_LINE_RE = re.compile(r"\S+ \S+ (\S+)\s*")
_MAX_CHECKPOINT_SIGNATURE_LINES = 100


class ProofBundle(TypedDict):
    log_index: int
    checkpoint: str
    inclusion_proof: list[str]
    leaf_hash: str


class HandoffClaimInput(TypedDict):
    record_hash: str
    record: NotRequired[Mapping[str, object]]
    body: NotRequired[object]
    args: NotRequired[object]
    result: NotRequired[object]
    proof: NotRequired[ProofBundle]
    trusted_creator_keys: NotRequired[list[str]]
    allowed_context_ids: NotRequired[list[str]]
    max_age_ms: NotRequired[float]


class HandoffBodyVerification(TypedDict):
    args_hash_present: bool
    args_hash_ok: bool | None
    result_hash_present: bool
    result_hash_ok: bool | None


class HandoffProofVerification(TypedDict):
    present: bool
    inclusion_ok: bool | None
    checkpoint_signature_ok: bool | None
    error: NotRequired[str]


class HandoffClaimVerification(TypedDict):
    record_hash: str
    accepted: bool
    rejection_reasons: list[str]
    warnings: list[str]
    signature_ok: bool | None
    computed_record_hash: str | None
    signer_trusted: bool | None
    context_allowed: bool | None
    record: NotRequired[Mapping[str, object]]
    verification: NotRequired[RecordVerificationResult]
    body: NotRequired[HandoffBodyVerification]
    proof: NotRequired[HandoffProofVerification]


class HandoffVerificationResult(TypedDict):
    accepted: list[HandoffClaimVerification]
    rejected: list[HandoffClaimVerification]
    accepted_record_hashes: list[str]
    all_accepted: bool


def _record_hash(record: Mapping[str, object]) -> str | None:
    try:
        return f"sha256:{sha256(canonical_record(record)).hex()}"
    except Exception:  # not canonicalizable
        return None


# ── packet extraction ────────────────────────────────────────────────


def _is_record_like(value: object) -> bool:
    if not isinstance(value, dict):
        return False
    event_type = value.get("event_type")
    for key in ("spec_version", "event_type", "context_id", "creator_key", "chain_root"):
        if not isinstance(value.get(key), str):
            return False
    if ("content_id" in value or event_type in _CONTENT_ID_REQUIRED) and not isinstance(
        value.get("content_id"), str
    ):
        return False
    if isinstance(value.get("signature"), str):
        return True
    signers = value.get("signers")
    return (
        "signature" not in value
        and event_type == TRANSACTION
        and isinstance(signers, list)
        and any(
            isinstance(entry, dict)
            and entry.get("creator_key") == value.get("creator_key")
            and isinstance(entry.get("signature"), str)
            for entry in signers
        )
    )


def _coalesce(*sources: tuple[Mapping[str, object], str]) -> object:
    """JS ``a ?? b ?? c``: the first non-null, else whatever the last one
    holds (a present null stays null, an absent key is _MISSING)."""
    for container, key in sources[:-1]:
        if container.get(key) is not None:
            return container[key]
    container, key = sources[-1]
    return container.get(key, _MISSING)


def _hash_list(value: object) -> list[str]:
    """Required hashes. A malformed value stays a requirement, so it is
    rejected as missing instead of being dropped."""
    if value is None:
        return []
    items = value if isinstance(value, (list, tuple, str)) else [value]
    return [item if isinstance(item, str) else str(item) for item in items]


def handoff_claims_from_evidence_packet(
    packet: object,
    *,
    required_record_hashes: Sequence[str] | None = None,
    trusted_creator_keys: Sequence[str] | None = None,
    allowed_context_ids: Sequence[str] | None = None,
    max_age_ms: float | None = None,
) -> list[HandoffClaimInput]:
    """Build claim inputs from an evidence packet (a mapping with ``records``
    / ``claims``) or a bare list of entries. Required hashes with no entry
    become claims without a record, which verification rejects."""
    head: Mapping[str, object] = packet if isinstance(packet, dict) else {}
    entries: list[object] = []
    if isinstance(packet, list):
        entries = list(packet)
    for key in ("records", "claims"):
        listed = head.get(key)
        if isinstance(listed, list):
            entries.extend(listed)

    options: dict[str, object] = {}
    for key, given in (
        ("trusted_creator_keys", trusted_creator_keys),
        ("allowed_context_ids", allowed_context_ids),
        ("max_age_ms", max_age_ms),
    ):
        chosen: object = given if given is not None else head.get(key)
        if chosen is not None:
            options[key] = chosen

    claims: list[HandoffClaimInput] = []
    seen: set[str] = set()
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        record: dict[str, object] | None = None
        if _is_record_like(entry.get("record")):
            record = entry["record"]
        elif _is_record_like(entry):
            record = entry
        local = entry.get("_local")
        sidecar: Mapping[str, object] = local if isinstance(local, dict) else {}
        claimed = entry.get("record_hash")
        if not isinstance(claimed, str):
            if record is None:
                continue
            # "" never matches, so an unhashable record is still rejected.
            claimed = _record_hash(record) or ""

        claim: dict[str, object] = {"record_hash": claimed, **options}
        if record is not None:
            claim["record"] = record
        for name, value in (
            ("body", _coalesce((entry, "body"), (sidecar, "body"), (sidecar, "content"))),
            ("args", _coalesce((entry, "args"), (sidecar, "args"))),
            ("result", _coalesce((entry, "result"), (sidecar, "result"))),
        ):
            if value is not _MISSING:
                claim[name] = value
        if entry.get("proof") is not None:
            claim["proof"] = entry["proof"]
        claims.append(cast(HandoffClaimInput, claim))
        seen.add(claimed)

    required = _hash_list(head.get("required_record_hashes"))
    required += _hash_list(head.get("record_hashes"))
    required += _hash_list(list(required_record_hashes) if required_record_hashes else None)
    for value in dict.fromkeys(required):
        if value not in seen:
            claims.append({"record_hash": value})
    return claims


# ── body and proof checks ────────────────────────────────────────────


def _hash_material(value: object, record: Mapping[str, object], salt_key: str) -> str | None:
    try:
        encoded = jcs(value)
        if salt_key in record:
            salt = record[salt_key]
            if not isinstance(salt, str):
                return None
            encoded = base64url_decode(salt) + encoded
        return f"sha256:{sha256(encoded).hex()}"
    except Exception:  # unhashable material never matches
        return None


def _matches(computed: str | None, committed: object) -> bool:
    """None means the material could not be hashed, so a null commitment
    must not match it."""
    return computed is not None and computed == committed


def _verify_body(
    claim: Mapping[str, object],
    record: Mapping[str, object],
    require_body: bool,
    require_body_commitment: bool,
    reasons: list[str],
) -> HandoffBodyVerification:
    args_present = "args_hash" in record
    result_present = "result_hash" in record
    args_material = claim.get("args")
    if args_material is None:
        args_material = claim.get("body", _MISSING)
    result_material = claim.get("result", _MISSING)

    if require_body and args_material is _MISSING and result_material is _MISSING:
        reasons.append("body_missing")
    if require_body_commitment and not (args_present or result_present):
        reasons.append("body_commitment_missing")

    body: HandoffBodyVerification = {
        "args_hash_present": args_present,
        "args_hash_ok": None,
        "result_hash_present": result_present,
        "result_hash_ok": None,
    }
    if args_present and args_material is not _MISSING:
        ok = _matches(_hash_material(args_material, record, "args_salt"), record["args_hash"])
        body["args_hash_ok"] = ok
        if not ok:
            reasons.append("body_hash_mismatch")
    if result_present and result_material is not _MISSING:
        ok = _matches(
            _hash_material(result_material, record, "result_salt"), record["result_hash"]
        )
        body["result_hash_ok"] = ok
        if not ok:
            reasons.append("body_hash_mismatch")
    return body


def _decode_bytes(value: str, length: int) -> bytes:
    """Base64 or base64url, padded or not."""
    normalized = value.replace("-", "+").replace("_", "/").rstrip("=")
    try:
        decoded = base64.b64decode(normalized + "=" * (-len(normalized) % 4), validate=True)
    except binascii.Error as error:
        raise ValueError(f"invalid base64: {error}") from error
    if len(decoded) != length:
        raise ValueError(f"expected {length} bytes, got {len(decoded)}")
    return decoded


def _checkpoint_body(checkpoint: str) -> str:
    body = checkpoint.split("\n\n")[0]
    if not body:
        raise ValueError("checkpoint body missing")
    return body if body.endswith("\n") else f"{body}\n"


def _checkpoint_root(checkpoint: str) -> tuple[int, bytes]:
    lines = _checkpoint_body(checkpoint).rstrip().split("\n")
    if len(lines) != 3:
        raise ValueError("checkpoint body must have three lines")
    if re.fullmatch(r"[0-9]+", lines[1]) is None or int(lines[1]) > 2**53 - 1:
        raise ValueError("checkpoint tree size is invalid")
    return int(lines[1]), _decode_bytes(lines[2], 32)


def _checkpoint_signature_ok(checkpoint: str, log_public_key: bytes) -> bool:
    parts = checkpoint.split("\n\n")
    body = _checkpoint_body(checkpoint)
    message = body.encode("utf-8")
    # §2.4.3: a note carries one or more signature lines, in any order. The
    # proof stands when the pinned log key signed one of them. Witness
    # cosignatures decode to 76 bytes (§2.9.2) and are not the log's. The
    # proof is untrusted, so the number of lines checked is bounded.
    lines = [line for line in parts[1].split("\n") if line] if len(parts) > 1 else []
    if len(lines) > _MAX_CHECKPOINT_SIGNATURE_LINES:
        return False
    for line in lines:
        match = _SIG_LINE_RE.fullmatch(line)
        if match is None:
            continue
        try:
            signature = _decode_bytes(match.group(1), 68)[4:]
        except ValueError:  # not a log signature: try the next line
            continue
        if ed25519_ok(signature, message, log_public_key):
            return True
    return False


def verify_proof_bundle(
    record: Mapping[str, object],
    proof: ProofBundle,
    log_public_key: bytes | None = None,
) -> HandoffProofVerification:
    """Check that a proof bundle covers this record: the leaf hash matches the
    record's log entry and the inclusion path reaches the checkpoint root.
    ``checkpoint_signature_ok`` is None without ``log_public_key``, and the
    root is then unauthenticated. Never raises."""
    try:
        tree_size, root = _checkpoint_root(proof["checkpoint"])
        leaf = _decode_bytes(proof["leaf_hash"], 32)
        timestamp = record["timestamp"]
        if isinstance(timestamp, float) and timestamp.is_integer():
            timestamp = int(timestamp)
        digest = sha256(canonical_record(record))
        expected = leaf_hash(
            serialize_entry(
                record_hash_hex=digest.hex(),
                creator_key_b64url=str(record["creator_key"]),
                context_id=str(record["context_id"]),
                timestamp=cast(int, timestamp),
                event_type=str(record["event_type"]),
            )
        )
        if leaf != expected:
            return {
                "present": True,
                "inclusion_ok": False,
                "checkpoint_signature_ok": None,
                "error": "proof leaf hash does not match record entry",
            }
        path = [_decode_bytes(item, 32) for item in proof["inclusion_proof"]]
        signature_ok = (
            None
            if log_public_key is None
            else _checkpoint_signature_ok(proof["checkpoint"], log_public_key)
        )
        index: int | float = proof["log_index"]
        if isinstance(index, float) and index.is_integer():
            index = int(index)
        return {
            "present": True,
            "inclusion_ok": verify_inclusion(cast(int, index), tree_size, leaf, path, root),
            "checkpoint_signature_ok": signature_ok,
        }
    except Exception as error:  # hostile input: error-shaped result
        return {
            "present": True,
            "inclusion_ok": False,
            "checkpoint_signature_ok": None,
            "error": str(error),
        }


# ── claim verification ───────────────────────────────────────────────


def _in_allowlist(
    value: object, allowed: object, reason: str, reasons: list[str]
) -> bool | None:
    """None when no list was supplied. A non-list allows nothing."""
    if allowed is None or allowed == [] or allowed == ():
        return None
    ok = isinstance(allowed, (list, tuple)) and value in allowed
    if not ok:
        reasons.append(reason)
    return ok


def _unverified(record_hash: str, reason: str) -> HandoffClaimVerification:
    return {
        "record_hash": record_hash,
        "accepted": False,
        "rejection_reasons": [reason],
        "warnings": [],
        "signature_ok": None,
        "computed_record_hash": None,
        "signer_trusted": None,
        "context_allowed": None,
    }


def _verify_one(
    claim: Mapping[str, object],
    *,
    trusted_creator_keys: Sequence[str] | None,
    allowed_context_ids: Sequence[str] | None,
    require_body: bool,
    require_body_commitment: bool,
    require_log_inclusion: bool,
    log_public_key: bytes | None,
    now_ms: float | None,
    max_age_ms: float | None,
) -> HandoffClaimVerification:
    claimed = str(claim.get("record_hash", ""))
    record = claim.get("record")
    if not isinstance(record, dict):
        return _unverified(claimed, "record_missing")

    reasons: list[str] = []
    computed = _record_hash(record)
    if computed != claimed:
        reasons.append("record_hash_mismatch")

    verification = verify_record(record)
    if not verification["signatureOk"]:
        reasons.append("signature_invalid")
    if not verification["valid"]:
        reasons.append("record_invalid")

    def pick(key: str, fallback: object) -> object:
        value = claim.get(key)
        return fallback if value is None else value

    signer_trusted = _in_allowlist(
        record.get("creator_key"),
        pick("trusted_creator_keys", trusted_creator_keys),
        "wrong_signer",
        reasons,
    )
    context_allowed = _in_allowlist(
        record.get("context_id"),
        pick("allowed_context_ids", allowed_context_ids),
        "wrong_context",
        reasons,
    )

    max_age = pick("max_age_ms", max_age_ms)
    if max_age is not None:
        now = int(time.time() * 1000) if now_ms is None else now_ms
        timestamp = record.get("timestamp")
        if not (
            isinstance(timestamp, (int, float))
            and isinstance(max_age, (int, float))
            and 0 <= now - timestamp <= max_age
        ):
            reasons.append("stale")

    proof: HandoffProofVerification | None = None
    if "proof" not in claim:
        if require_log_inclusion:
            reasons.append("proof_missing")
            proof = {"present": False, "inclusion_ok": None, "checkpoint_signature_ok": None}
    else:
        proof = verify_proof_bundle(record, cast(ProofBundle, claim["proof"]), log_public_key)
        if proof["inclusion_ok"] is not True:
            reasons.append("proof_invalid")
        if log_public_key is not None and proof["checkpoint_signature_ok"] is not True:
            reasons.append("proof_invalid")

    body = _verify_body(claim, record, require_body, require_body_commitment, reasons)
    unique = list(dict.fromkeys(reasons))
    result: HandoffClaimVerification = {
        "record_hash": claimed,
        "accepted": not unique,
        "rejection_reasons": unique,
        "warnings": list(verification["warnings"]),
        "record": record,
        "verification": verification,
        "signature_ok": verification["signatureOk"],
        "computed_record_hash": computed,
        "signer_trusted": signer_trusted,
        "context_allowed": context_allowed,
        "body": body,
    }
    if proof is not None:
        result["proof"] = proof
    return result


def verify_handoff_claims(
    claims: Sequence[HandoffClaimInput],
    *,
    trusted_creator_keys: Sequence[str] | None = None,
    allowed_context_ids: Sequence[str] | None = None,
    require_body: bool = False,
    require_body_commitment: bool = False,
    require_log_inclusion: bool = False,
    log_public_key: bytes | None = None,
    now_ms: float | None = None,
    max_age_ms: float | None = None,
) -> HandoffVerificationResult:
    """Accept or reject each claim with its rejection reasons. Per-claim
    fields override the matching options."""
    checked: list[HandoffClaimVerification] = []
    for claim in claims:
        try:
            checked.append(
                _verify_one(
                    claim,
                    trusted_creator_keys=trusted_creator_keys,
                    allowed_context_ids=allowed_context_ids,
                    require_body=require_body,
                    require_body_commitment=require_body_commitment,
                    require_log_inclusion=require_log_inclusion,
                    log_public_key=log_public_key,
                    now_ms=now_ms,
                    max_age_ms=max_age_ms,
                )
            )
        except Exception as error:  # fail closed, never raise
            failed = _unverified("", "record_invalid")
            failed["warnings"].append(f"atrib: claim verification error: {error}")
            checked.append(failed)
    accepted = [claim for claim in checked if claim["accepted"]]
    rejected = [claim for claim in checked if not claim["accepted"]]
    return {
        "accepted": accepted,
        "rejected": rejected,
        "accepted_record_hashes": [claim["record_hash"] for claim in accepted],
        "all_accepted": not rejected,
    }
