# SPDX-License-Identifier: Apache-2.0
"""Revocation registry (§1.9).

Port of ``packages/verify/src/revocations.ts``. A ``key_revocation`` record
retires a creator_key at a log index. Records signed by that key at a later
index are ``revoked_after_revocation`` and take no part in attribution;
earlier records keep their state. Build the registry once over the log, then
consult it per record.

The registry holds what the records claim. Checking each record's signature
and its §1.9.2 revoker authorization (:mod:`atrib.delegation`) is the
caller's job, before the record goes in.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping

from typing_extensions import NotRequired, TypedDict

from ._js_parity import is_safe_integer
from .delegation import EVENT_TYPE_KEY_REVOCATION_URI
from .encoding import canonical_key

_REASONS = ("rotation", "retirement", "compromise")


class RevocationEntry(TypedDict):
    """One key_revocation extracted from a log entry."""

    revoked_key: str
    log_index: int
    revocation_reason: str
    successor_key: NotRequired[str]
    emergency_signed_by: NotRequired[str]


def _is_revocation_record(record: Mapping[str, object]) -> bool:
    return (
        record.get("event_type") in ("key_revocation", EVENT_TYPE_KEY_REVOCATION_URI)
        or record.get("event_type_uri") == EVENT_TYPE_KEY_REVOCATION_URI
    )


def build_revocation_registry(
    records: Iterable[Mapping[str, object]],
) -> dict[str, RevocationEntry]:
    """Index well-shaped key_revocation claims by revoked_key. The earliest
    revocation of a key wins: a retired key cannot be un-retired. Records
    with missing fields or an unusable log_index are skipped."""
    registry: dict[str, RevocationEntry] = {}
    for record in records:
        if not _is_revocation_record(record):
            continue
        revoked_key = record.get("revoked_key")
        if not isinstance(revoked_key, str) or revoked_key == "":
            continue
        log_index = record.get("log_index")
        if not is_safe_integer(log_index) or log_index < 0:
            continue
        reason = record.get("revocation_reason")
        if not isinstance(reason, str) or reason not in _REASONS:
            continue
        revoked_key = canonical_key(revoked_key)
        existing = registry.get(revoked_key)
        if existing is not None and existing["log_index"] <= log_index:
            continue
        entry: RevocationEntry = {
            "revoked_key": revoked_key,
            "log_index": int(log_index),
            "revocation_reason": reason,
        }
        successor = record.get("successor_key")
        if isinstance(successor, str) and successor:
            entry["successor_key"] = successor
        emergency = record.get("emergency_signed_by")
        if isinstance(emergency, str) and emergency:
            entry["emergency_signed_by"] = emergency
        registry[revoked_key] = entry
    return registry


def apply_revocation(
    creator_key: str | None,
    log_index: int | None,
    verification_state: str,
    registry: Mapping[str, RevocationEntry],
) -> str:
    """§1.9.3: ``revoked_after_revocation`` when the record sits after its
    signer's revocation in the log, otherwise ``verification_state``
    unchanged. The revocation record itself keeps its state."""
    if not creator_key or log_index is None:
        return verification_state
    entry = registry.get(canonical_key(creator_key)) or registry.get(creator_key)
    if entry is None or log_index <= entry["log_index"]:
        return verification_state
    return "revoked_after_revocation"
