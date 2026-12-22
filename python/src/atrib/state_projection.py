# SPDX-License-Identifier: Apache-2.0
"""Deterministic current-state projection over signed revision lineages.

Python port of ``services/atrib-recall/src/state-projection.ts`` and the
``revisionTarget`` helper of ``aggregations.ts``. A read model over existing
observation and revision records: it adds no event type and changes no
signed bytes. A view accepts records whose signatures verify and whose
signer and context satisfy the caller's policy. Forks remain forks: the
projector returns every active head and never invents a winner.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path

from .hashes import record_hash_ref
from .mirror import read_mirror
from .signing import verify_record
from .types import (
    EVENT_TYPE_OBSERVATION_URI,
    EVENT_TYPE_REVISION_URI,
    EVENT_TYPE_TOOL_CALL_URI,
    AtribRecord,
)

STATE_PROJECTION_SCHEMA = "atrib.state-projection.v1"
_RECORD_HASH_PATTERN = re.compile(r"^sha256:[0-9a-f]{64}\Z")
DEFAULT_CELL_LIMIT = 100
MAX_CELL_LIMIT = 1_000
DEFAULT_HEAD_LIMIT = 100
MAX_HEAD_LIMIT = 1_000
MAX_EXCLUSION_DETAILS = 1_000
_MAX_SAFE_INTEGER = 2**53 - 1
_STRING_FIELDS = ("spec_version", "event_type", "context_id", "creator_key", "chain_root")
_TOOL_CALL_FIELDS = (
    ("args", ("args", "input", "arguments")),
    ("result", ("result", "output", "response")),
    ("authorization_evidence", ("authorizationEvidence",)),
    ("resolved_facts", ("resolvedFacts",)),
)


@dataclass(frozen=True)
class LoadedRecord:
    """A mirror record with its ``sha256:<hex>`` hash and optional sidecar
    content. ``has_content`` separates absent content from JSON null."""

    record: AtribRecord
    record_hash: str
    content: object = None
    has_content: bool = False


def loaded_record(record: AtribRecord, content: object = None, *, has_content: bool = False) -> LoadedRecord:
    return LoadedRecord(
        record=record,
        record_hash=record_hash_ref(record),
        content=content,
        has_content=has_content,
    )


def _first_string(*values: object) -> str | None:
    return next((v for v in values if isinstance(v, str) and v), None)


def _first_present(local: Mapping[str, object], *keys: str) -> object:
    return next((local[key] for key in keys if local.get(key) is not None), None)


def _sidecar_content(
    event_type: str, local: Mapping[str, object] | None
) -> tuple[bool, object]:
    """``deriveLocalContentFromSidecar`` of ``packages/mcp/src/local-sidecar.ts``:
    ``_local.content`` wins, else the older tool-call or OpenInference fields.
    Returns ``(has_content, content)``."""
    if local is None:
        return False, None
    if "content" in local:
        return True, local["content"]
    identity = {
        "source": _first_string(local.get("source")),
        "span_kind": _first_string(local.get("span_kind"), local.get("spanKind")),
        "span_name": _first_string(local.get("span_name"), local.get("spanName")),
        "trace_id": _first_string(local.get("trace_id"), local.get("traceId")),
        "span_id": _first_string(local.get("span_id"), local.get("spanId")),
    }
    out: dict[str, object] = {}
    if event_type == EVENT_TYPE_TOOL_CALL_URI:
        tool_name = _first_string(local.get("tool_name"), local.get("toolName"))
        if tool_name is not None:
            out["tool_name"] = tool_name
        for target, sources in _TOOL_CALL_FIELDS:
            value = _first_present(local, *sources)
            if value is not None:
                out[target] = value
        out.update({k: v for k, v in identity.items() if v is not None})
        if out:
            return True, out
        out = {}

    span_keys = ("trace_id", "span_id", "span_kind", "span_name")
    if all(identity[k] is None for k in span_keys) and not any(
        k in local for k in ("input", "output", "agentName", "llmOutputToolCallId")
    ):
        return False, None
    kind, name = identity["span_kind"], identity["span_name"]
    out = {"source": "openinference", "topics": ["openinference"]}
    if kind is not None:
        out["topics"] = ["openinference", kind.lower()]
    for key in span_keys:
        if identity[key] is not None:
            out[key] = identity[key]
    for key in ("input", "output"):
        if key in local:
            out[key] = local[key]
    for target, camel in (
        ("agent_name", "agentName"),
        ("model_name", "modelName"),
        ("llm_output_tool_call_id", "llmOutputToolCallId"),
    ):
        text = _first_string(local.get(target), local.get(camel))
        if text is not None:
            out[target] = text
    if event_type == EVENT_TYPE_OBSERVATION_URI and kind is not None:
        label = f"{kind.lower()} span" + (f": {name}" if name is not None else "")
        out["what"] = f"OpenInference {label}"
    return (True, out) if len(out) > 1 else (False, None)


def load_state_records(paths: Iterable[Path]) -> list[LoadedRecord]:
    """Mirror lines as the projector reads them. A line that is malformed,
    mistyped or cannot be canonicalized is skipped (§5.8)."""
    loaded: list[LoadedRecord] = []
    for path in paths:
        for line in read_mirror(path):
            record: Mapping[str, object] = line.record
            timestamp = record.get("timestamp")
            if (
                not all(isinstance(record.get(key), str) for key in _STRING_FIELDS)
                or isinstance(timestamp, bool)
                or not isinstance(timestamp, (int, float))
            ):
                continue
            try:
                has_content, content = _sidecar_content(
                    str(record.get("event_type")), line.sidecar
                )
                loaded.append(
                    loaded_record(line.record, content, has_content=has_content)
                )
            except Exception:  # noqa: BLE001 — hostile line
                continue
    return loaded


def _is_record_ref(value: object) -> bool:
    return isinstance(value, str) and _RECORD_HASH_PATTERN.match(value) is not None


def revision_target(entry: LoadedRecord) -> str | None:
    """The record a revision revises: signed top-level ``revises``, else the
    legacy ``content.revises``."""
    top_level = entry.record.get("revises")
    if isinstance(top_level, str) and _is_record_ref(top_level):
        return top_level
    if isinstance(entry.content, dict):
        legacy = entry.content.get("revises")
        if isinstance(legacy, str) and _is_record_ref(legacy):
            return legacy
    return None


def _bounded_limit(value: int | None, default: int, maximum: int, label: str) -> int:
    if value is None:
        return default
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or value < 1
        or value > _MAX_SAFE_INTEGER
    ):
        raise ValueError(f"{label} must be a positive safe integer")
    return min(value, maximum)


def _sorted_unique(values: Iterable[str] | None) -> list[str]:
    return sorted(set(values or ()))


def _timestamp(entry: LoadedRecord) -> float:
    value = entry.record.get("timestamp")
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else 0.0


def _order_key(entry: LoadedRecord) -> tuple[float, str]:
    return (_timestamp(entry), entry.record_hash)


def _record_view(entry: LoadedRecord, include_content: bool) -> dict[str, object]:
    view: dict[str, object] = {
        "record_hash": entry.record_hash,
        "creator_key": entry.record.get("creator_key"),
        "context_id": entry.record.get("context_id"),
        "event_type": entry.record.get("event_type"),
        "timestamp": entry.record.get("timestamp"),
        "content_available": entry.has_content,
    }
    if include_content and entry.has_content:
        view["content"] = entry.content
    return view


def _exclusion_reason(
    entry: LoadedRecord,
    signature_valid: bool,
    trusted: frozenset[str] | None,
    allowed_contexts: frozenset[str] | None,
) -> str | None:
    if not signature_valid:
        return "signature_invalid"
    if trusted is not None and entry.record.get("creator_key") not in trusted:
        return "creator_not_trusted"
    if allowed_contexts is not None and entry.record.get("context_id") not in allowed_contexts:
        return "context_not_allowed"
    return None


def _verified(entry: LoadedRecord) -> bool:
    try:
        return verify_record(entry.record)
    except Exception:  # noqa: BLE001 — hostile input is an invalid signature
        return False


def project_accepted_state(
    loaded: Sequence[LoadedRecord],
    *,
    root_record_hashes: Sequence[str] | None = None,
    trusted_creator_keys: Sequence[str] | None = None,
    allowed_context_ids: Sequence[str] | None = None,
    include_content: bool = True,
    limit: int | None = None,
    head_limit: int | None = None,
) -> dict[str, object]:
    """Project accepted revision lineages into cells. Raises ``ValueError``
    on an invalid limit or root hash, like the TypeScript projector."""
    cell_limit = _bounded_limit(limit, DEFAULT_CELL_LIMIT, MAX_CELL_LIMIT, "state projection limit")
    heads_limit = _bounded_limit(
        head_limit, DEFAULT_HEAD_LIMIT, MAX_HEAD_LIMIT, "state projection head_limit"
    )
    requested_roots = _sorted_unique(root_record_hashes)
    for requested in requested_roots:
        if not _is_record_ref(requested):
            raise ValueError(f"invalid state root record hash: {requested}")

    trusted_keys = _sorted_unique(trusted_creator_keys)
    allowed_contexts = _sorted_unique(allowed_context_ids)
    trusted = frozenset(trusted_keys) if trusted_keys else None
    allowed = frozenset(allowed_contexts) if allowed_contexts else None

    by_hash: dict[str, LoadedRecord] = {entry.record_hash: entry for entry in loaded}
    unique_loaded = list(by_hash.values())
    revisions = [
        entry for entry in unique_loaded if entry.record.get("event_type") == EVENT_TYPE_REVISION_URI
    ]
    candidate_hashes: dict[str, None] = dict.fromkeys(requested_roots)
    for revision in revisions:
        candidate_hashes[revision.record_hash] = None
        target = revision_target(revision)
        if target is not None:
            candidate_hashes[target] = None

    signature_validity: dict[str, bool] = {}
    for candidate_hash in candidate_hashes:
        found = by_hash.get(candidate_hash)
        if found is not None:
            signature_validity[candidate_hash] = _verified(found)

    accepted: dict[str, LoadedRecord] = {}
    for candidate_hash in candidate_hashes:
        found = by_hash.get(candidate_hash)
        if found is None or found.record.get("event_type") == EVENT_TYPE_REVISION_URI:
            continue
        reason = _exclusion_reason(
            found, signature_validity.get(candidate_hash) is True, trusted, allowed
        )
        if reason is None:
            accepted[candidate_hash] = found

    children: dict[str, list[str]] = {}
    parent: dict[str, str] = {}
    excluded: list[dict[str, str]] = []
    pending: list[tuple[LoadedRecord, str]] = []
    for revision in revisions:
        target = revision_target(revision)
        own_reason = _exclusion_reason(
            revision, signature_validity.get(revision.record_hash) is True, trusted, allowed
        )
        if own_reason is not None:
            item = {"record_hash": revision.record_hash}
            if target is not None:
                item["target_record_hash"] = target
            item["reason"] = own_reason
            excluded.append(item)
            continue
        if target is None or target not in by_hash:
            item = {"record_hash": revision.record_hash}
            if target is not None:
                item["target_record_hash"] = target
            item["reason"] = "target_missing"
            excluded.append(item)
            continue
        pending.append((revision, target))

    pending.sort(key=lambda pair: _order_key(pair[0]))
    made_progress = True
    while made_progress and pending:
        made_progress = False
        for index in range(len(pending) - 1, -1, -1):
            revision, target = pending[index]
            if target not in accepted:
                continue
            accepted[revision.record_hash] = revision
            children.setdefault(target, []).append(revision.record_hash)
            parent[revision.record_hash] = target
            del pending[index]
            made_progress = True
    for revision, target in pending:
        excluded.append(
            {
                "record_hash": revision.record_hash,
                "target_record_hash": target,
                "reason": "target_not_accepted",
            }
        )

    for hashes in children.values():
        hashes.sort(key=lambda h: _order_key(accepted[h]))

    unresolved_roots = [h for h in requested_roots if h not in accepted]
    if requested_roots:
        root_hashes = [h for h in requested_roots if h in accepted]
    else:
        root_hashes = [h for h in children if h not in parent]
    root_hashes.sort(key=lambda h: _order_key(accepted[h]), reverse=True)

    cells: list[dict[str, object]] = []
    for root_hash in root_hashes:
        root = accepted.get(root_hash)
        if root is None:
            continue
        component: dict[str, None] = {}
        stack = [root_hash]
        while stack:
            current = stack.pop()
            if current in component:
                continue
            component[current] = None
            stack.extend(children.get(current, ()))
        head_hashes = [h for h in component if not children.get(h)]
        head_hashes.sort(key=lambda h: _order_key(accepted[h]))
        excluded_count = sum(
            1
            for entry in excluded
            if "target_record_hash" in entry and entry["target_record_hash"] in component
        )
        returned_heads = head_hashes[:heads_limit]
        cells.append(
            {
                "root": _record_view(root, include_content),
                "status": "resolved" if len(head_hashes) == 1 else "conflict",
                "active_heads": [_record_view(accepted[h], include_content) for h in returned_heads],
                "total_active_heads": len(head_hashes),
                "active_heads_truncated": len(head_hashes) > len(returned_heads),
                "revision_count": len(component) - 1,
                "excluded_revision_count": excluded_count,
            }
        )

    excluded.sort(
        key=lambda e: (e["record_hash"], e.get("target_record_hash", ""), e["reason"])
    )
    excluded_details = excluded[:MAX_EXCLUSION_DETAILS]
    returned_cells = cells[:cell_limit]
    warnings: list[str] = []
    if trusted is None:
        warnings.append(
            "No trusted_creator_keys policy was supplied; every locally verified "
            "signer was accepted into this view."
        )
    warnings.append(
        "This projection verifies local signatures, not public-log inclusion. "
        "Treat it as local accepted state unless a separate proof policy "
        "verifies inclusion."
    )

    return {
        "schema": STATE_PROJECTION_SCHEMA,
        "acceptance_basis": {
            "signature_verification": "local_ed25519",
            "creator_policy": "caller_trust_set" if trusted is not None else "all_verified_local_signers",
            "context_policy": "caller_allowlist" if allowed is not None else "all_contexts",
            "log_inclusion_verified": False,
        },
        "warnings": warnings,
        "total_cells": len(cells),
        "returned_cells": len(returned_cells),
        "truncated": len(cells) > len(returned_cells),
        "conflict_count": sum(1 for cell in cells if cell["status"] == "conflict"),
        "unresolved_root_hashes": unresolved_roots,
        "total_excluded_revisions": len(excluded),
        "excluded_revisions_truncated": len(excluded) > len(excluded_details),
        "excluded_revisions": [dict(entry) for entry in excluded_details],
        "cells": returned_cells,
    }


def aggregate_revisions_by_record(loaded: Sequence[LoadedRecord]) -> Mapping[str, list[str]]:
    """Revision hashes per target, oldest first with hash tie-break."""
    bins: dict[str, list[tuple[float, str]]] = {}
    for entry in loaded:
        if entry.record.get("event_type") != EVENT_TYPE_REVISION_URI:
            continue
        target = revision_target(entry)
        if target is None:
            continue
        bins.setdefault(target, []).append((_timestamp(entry), entry.record_hash))
    return {target: [h for _, h in sorted(items)] for target, items in bins.items()}
