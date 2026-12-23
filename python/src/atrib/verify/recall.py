# SPDX-License-Identifier: Apache-2.0
"""The ``recall`` verb's ``verify`` shape, run in process.

Python port of ``handleAtribVerify`` in
``services/atrib-recall/src/verification.ts``: the same input fields and the
same compact output.
"""

from __future__ import annotations

import base64
from collections.abc import Mapping
from typing import cast

from .handoff import (
    HandoffClaimVerification,
    handoff_claims_from_evidence_packet,
    verify_handoff_claims,
)

VERIFY_INPUT_FIELDS = (
    "packet",
    "records",
    "claims",
    "required_record_hashes",
    "trusted_creator_keys",
    "allowed_context_ids",
    "require_body",
    "require_body_commitment",
    "require_log_inclusion",
    "log_public_key_b64",
    "now_ms",
    "max_age_ms",
)


def _decode_log_public_key(value: object) -> bytes | None:
    if not value:
        return None
    if not isinstance(value, str):
        raise ValueError("log_public_key_b64 must be a string")
    normalized = value.replace("-", "+").replace("_", "/").rstrip("=")
    decoded = base64.b64decode(normalized + "=" * (-len(normalized) % 4), validate=True)
    if len(decoded) != 32:
        raise ValueError(f"log_public_key_b64 must decode to 32 bytes, got {len(decoded)}")
    return decoded


def _compact(claim: HandoffClaimVerification) -> dict[str, object]:
    out: dict[str, object] = {
        "record_hash": claim["record_hash"],
        "accepted": claim["accepted"],
        "rejection_reasons": claim["rejection_reasons"],
        "warnings": claim["warnings"],
        "signature_ok": claim["signature_ok"],
        "computed_record_hash": claim["computed_record_hash"],
        "signer_trusted": claim["signer_trusted"],
        "context_allowed": claim["context_allowed"],
    }
    record = claim.get("record")
    if record is not None:
        for name, key in (
            ("record_context_id", "context_id"),
            ("record_creator_key", "creator_key"),
            ("record_timestamp", "timestamp"),
        ):
            if key in record:
                out[name] = record[key]
    if "body" in claim:
        out["body"] = claim["body"]
    if "proof" in claim:
        out["proof"] = claim["proof"]
    return out


def handle_atrib_verify(args: Mapping[str, object]) -> dict[str, object]:
    """Verify handoff evidence. Raises ValueError on an unusable
    ``log_public_key_b64``; bad evidence is rejected, not raised."""
    required = args.get("required_record_hashes")
    trusted = args.get("trusted_creator_keys")
    contexts = args.get("allowed_context_ids")
    max_age = args.get("max_age_ms")
    packet = args.get("packet")
    if packet is None:
        records = args.get("records")
        packet = {
            "records": records if records is not None else args.get("claims"),
            "required_record_hashes": required,
            "trusted_creator_keys": trusted,
            "allowed_context_ids": contexts,
            "max_age_ms": max_age,
        }
    # The casts are type-only: the verifier checks these values itself and
    # fails closed on a wrong type.
    claims = handoff_claims_from_evidence_packet(
        packet,
        required_record_hashes=cast("list[str] | None", required),
        trusted_creator_keys=cast("list[str] | None", trusted),
        allowed_context_ids=cast("list[str] | None", contexts),
        max_age_ms=cast("float | None", max_age),
    )
    result = verify_handoff_claims(
        claims,
        trusted_creator_keys=cast("list[str] | None", trusted),
        allowed_context_ids=cast("list[str] | None", contexts),
        require_body=args.get("require_body") is True,
        require_body_commitment=args.get("require_body_commitment") is True,
        require_log_inclusion=args.get("require_log_inclusion") is True,
        log_public_key=_decode_log_public_key(args.get("log_public_key_b64")),
        now_ms=cast("float | None", args.get("now_ms")),
        max_age_ms=cast("float | None", max_age),
    )
    return {
        "primitive": "atrib-verify",
        "all_accepted": result["all_accepted"],
        "accepted_record_hashes": result["accepted_record_hashes"],
        "accepted": [_compact(claim) for claim in result["accepted"]],
        "rejected": [_compact(claim) for claim in result["rejected"]],
    }
