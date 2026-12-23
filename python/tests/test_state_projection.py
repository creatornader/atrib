# SPDX-License-Identifier: Apache-2.0
"""Ported from ``services/atrib-recall/test/state-projection.test.ts``, plus
the ``recall(shape="state")`` fallback over mirror files."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest

import atrib
from atrib.state_projection import aggregate_revisions_by_record, loaded_record

CONTEXT = "a" * 32
OTHER_CONTEXT = "b" * 32
KEY_A = bytes([31]) * 32
KEY_B = bytes([32]) * 32


def make(
    timestamp: int,
    *,
    key: bytes = KEY_A,
    context_id: str = CONTEXT,
    revises: str | None = None,
    content: object = None,
) -> atrib.LoadedRecord:
    record = atrib.AtribRecord(
        spec_version="atrib/1.0",
        event_type=atrib.EVENT_TYPE_REVISION_URI if revises else atrib.EVENT_TYPE_OBSERVATION_URI,
        context_id=context_id,
        creator_key=atrib.base64url_encode(atrib.get_public_key(key)),
        chain_root=atrib.genesis_chain_root(context_id),
        content_id=f"sha256:{timestamp:064x}",
        timestamp=timestamp,
    )
    if revises:
        record["revises"] = revises
    signed = atrib.sign_record(record, key)
    return loaded_record(signed, content, has_content=content is not None)


def creator(entry: atrib.LoadedRecord) -> str:
    return str(entry.record["creator_key"])


# The projection is a JSON-shaped dict, as on the wire.
def project(loaded: list[atrib.LoadedRecord], **policy: Any) -> Any:
    return atrib.project_accepted_state(loaded, **policy)


def test_projects_a_linear_lineage_to_one_active_head() -> None:
    root = make(1, content={"what": "queued"})
    revision = make(2, revises=root.record_hash, content={"new_position": "running"})
    result = project([root, revision], trusted_creator_keys=[creator(root)])
    assert (result["total_cells"], result["conflict_count"]) == (1, 0)
    cell = result["cells"][0]
    assert (cell["status"], cell["revision_count"]) == ("resolved", 1)
    assert cell["root"]["record_hash"] == root.record_hash
    assert cell["root"]["content"] == {"what": "queued"}
    [head] = cell["active_heads"]
    assert head["record_hash"] == revision.record_hash
    assert head["content"] == {"new_position": "running"}


def test_keeps_every_active_head_when_trusted_signers_fork() -> None:
    root = make(1)
    left = make(2, revises=root.record_hash)
    right = make(3, key=KEY_B, revises=root.record_hash)
    result = project([root, left, right], trusted_creator_keys=[creator(root), creator(right)])
    assert result["conflict_count"] == 1
    assert result["cells"][0]["status"] == "conflict"
    assert [h["record_hash"] for h in result["cells"][0]["active_heads"]] == [
        left.record_hash,
        right.record_hash,
    ]


def test_excludes_an_untrusted_branch() -> None:
    root = make(1)
    trusted = make(2, revises=root.record_hash)
    untrusted = make(3, key=KEY_B, revises=root.record_hash)
    result = project([root, trusted, untrusted], trusted_creator_keys=[creator(root)])
    cell = result["cells"][0]
    assert cell["status"] == "resolved"
    assert cell["active_heads"][0]["record_hash"] == trusted.record_hash
    assert cell["excluded_revision_count"] == 1
    assert {
        "record_hash": untrusted.record_hash,
        "target_record_hash": root.record_hash,
        "reason": "creator_not_trusted",
    } in result["excluded_revisions"]


def test_applies_a_context_allowlist_to_every_revision() -> None:
    root = make(1)
    outside = make(2, context_id=OTHER_CONTEXT, revises=root.record_hash)
    result = project(
        [root, outside],
        trusted_creator_keys=[creator(root)],
        allowed_context_ids=[CONTEXT],
        root_record_hashes=[root.record_hash],
    )
    assert result["cells"][0]["active_heads"][0]["record_hash"] == root.record_hash
    assert result["excluded_revisions"][0]["reason"] == "context_not_allowed"


def test_rejects_a_tampered_revision() -> None:
    root = make(1)
    revision = make(2, revises=root.record_hash)
    record = revision.record.copy()
    record["timestamp"] = 3
    tampered = atrib.LoadedRecord(record, revision.record_hash)
    result = project(
        [root, tampered],
        trusted_creator_keys=[creator(root)],
        root_record_hashes=[root.record_hash],
    )
    assert result["cells"][0]["active_heads"][0]["record_hash"] == root.record_hash
    assert result["excluded_revisions"][0]["reason"] == "signature_invalid"


def test_projects_a_requested_singleton_without_revisions() -> None:
    root = make(1, content={"what": "accepted"})
    result = project(
        [root],
        root_record_hashes=[root.record_hash],
        trusted_creator_keys=[creator(root)],
        include_content=False,
    )
    [head] = result["cells"][0]["active_heads"]
    assert head["record_hash"] == root.record_hash
    assert head["content_available"] is True and "content" not in head


def test_orders_equal_timestamp_siblings_by_hash() -> None:
    root = make(1)
    first = make(2, revises=root.record_hash)
    second = make(2, key=KEY_B, revises=root.record_hash)
    expected = sorted([first.record_hash, second.record_hash])
    for loaded in ([root, first, second], [root, second, first]):
        assert aggregate_revisions_by_record(loaded)[root.record_hash] == expected


def test_bounds_fork_heads_and_reports_the_full_count() -> None:
    root = make(1)
    heads = [make(t, revises=root.record_hash) for t in (2, 3, 4)]
    result = project([root, *heads], trusted_creator_keys=[creator(root)], head_limit=2)
    cell = result["cells"][0]
    assert cell["status"] == "conflict" and cell["total_active_heads"] == 3
    assert cell["active_heads_truncated"] is True and len(cell["active_heads"]) == 2


def test_deduplicates_repeated_records() -> None:
    root = make(1)
    untrusted = make(2, key=KEY_B, revises=root.record_hash)
    result = project(
        [root, untrusted, untrusted],
        trusted_creator_keys=[creator(root)],
        root_record_hashes=[root.record_hash],
    )
    assert result["total_excluded_revisions"] == 1
    assert len(result["excluded_revisions"]) == 1


# ── recall(shape="state") ────────────────────────────────────────────────


def client(tmp_path: Path, **options: Any) -> atrib.AtribClient:
    options.setdefault("env", {})
    return atrib.AtribClient(daemon_mode="off", **options)


def test_recall_state_reads_the_named_mirror(tmp_path: Path) -> None:
    mirror = tmp_path / "mirror.jsonl"
    root = make(1)
    revision = make(2, revises=root.record_hash)
    atrib.append_mirror_line(mirror, root.record, sidecar={"content": {"what": "queued"}})
    atrib.append_mirror_line(
        mirror, revision.record, sidecar={"toolName": "t", "args": {"a": 1}}
    )
    outcome = client(tmp_path, mirror_write_path=mirror).recall(shape="state")
    assert (outcome.via, outcome.warnings) == ("in-process", [])
    data: Any = outcome.data
    assert data["schema"] == atrib.STATE_PROJECTION_SCHEMA
    assert data["cells"][0]["root"]["content"] == {"what": "queued"}
    assert data["cells"][0]["active_heads"][0]["record_hash"] == revision.record_hash


@pytest.mark.parametrize("variable", ["ATRIB_RECORD_FILE", "ATRIB_MIRROR_DIR"])
def test_recall_state_follows_the_recall_environment(tmp_path: Path, variable: str) -> None:
    root = make(1)
    revision = make(2, revises=root.record_hash)
    mirror = tmp_path / "any.jsonl"
    for entry in (root, revision):
        atrib.append_mirror_line(mirror, entry.record)
    value = mirror if variable == "ATRIB_RECORD_FILE" else tmp_path
    outcome = client(tmp_path, env={variable: str(value)}).recall(shape="state")
    data: Any = outcome.data
    assert data["total_cells"] == 1


@pytest.mark.parametrize(
    "policy", [{"limit": 0}, {"head_limit": 0}, {"root_record_hashes": ["nope"]}]
)
def test_recall_state_degrades_on_a_bad_argument(
    tmp_path: Path, policy: dict[str, Any]
) -> None:
    outcome = client(tmp_path, mirror_write_path=tmp_path / "m.jsonl").recall(
        shape="state", **policy
    )
    assert (outcome.via, outcome.data) == ("none", None)
    assert outcome.warnings[0].startswith("atrib: in-process state projection failed:")
