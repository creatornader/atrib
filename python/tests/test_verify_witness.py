# SPDX-License-Identifier: Apache-2.0
"""Port of ``packages/verify/test/witness.test.ts``, plus proof-bundle and
Merkle round trips."""

from __future__ import annotations

import base64

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from atrib import get_public_key
from atrib.verify import (
    CheckpointView,
    TrustedCheckpointKey,
    checkpoint_key_id,
    checkpoint_root_from_leaf_hashes,
    compute_inclusion_proof,
    compute_root,
    create_witness_cosignature,
    leaf_hash,
    node_hash,
    verify_checkpoint_consistency_from_leaf_hashes,
    verify_checkpoint_witness_threshold,
    verify_inclusion,
    verify_operator_checkpoint,
)

LOG_SEED = bytes([11]) * 32
LOG_NAME = "log.example/v1"
WITNESS_A, WITNESS_B = "witness-a.example", "witness-b.example"
SEED_A, SEED_B = bytes([21]) * 32, bytes([22]) * 32
NOW = 1_800_000_000
LOG_KEY = TrustedCheckpointKey(LOG_NAME, get_public_key(LOG_SEED))
KEY_A = TrustedCheckpointKey(WITNESS_A, get_public_key(SEED_A))
KEY_B = TrustedCheckpointKey(WITNESS_B, get_public_key(SEED_B))


def signed_checkpoint(tree_size: int = 3, root: bytes = bytes([7]) * 32) -> str:
    body = f"{LOG_NAME}\n{tree_size}\n{base64.b64encode(root).decode()}\n"
    signature = Ed25519PrivateKey.from_private_bytes(LOG_SEED).sign(body.encode())
    payload = checkpoint_key_id(LOG_NAME, get_public_key(LOG_SEED)) + signature
    return f"{body}\n\u2014 {LOG_NAME} {base64.b64encode(payload).decode()}\n"


def body_of(note: str) -> str:
    return note[: note.index("\n\n") + 1]


def test_operator_checkpoint_needs_the_pinned_key() -> None:
    note = signed_checkpoint()
    assert verify_operator_checkpoint(note, LOG_KEY).valid
    other = TrustedCheckpointKey(LOG_NAME, get_public_key(bytes([12]) * 32))
    result = verify_operator_checkpoint(note, other)
    assert not result.valid
    assert result.reason == "checkpoint has no signature from the pinned log key"


@pytest.mark.parametrize(
    ("old", "new", "reason"),
    [
        ("\n3\n", "\n4\n", "checkpoint operator signature is invalid"),
        ("\u2014 ", "- ", "checkpoint has no signature from the pinned log key"),
    ],
)
def test_operator_checkpoint_rejects_changes(old: str, new: str, reason: str) -> None:
    result = verify_operator_checkpoint(signed_checkpoint().replace(old, new), LOG_KEY)
    assert (result.valid, result.reason) == (False, reason)


def test_operator_checkpoint_rejects_missing_newline() -> None:
    result = verify_operator_checkpoint(signed_checkpoint().rstrip(), LOG_KEY)
    assert result.reason == "checkpoint signature block must end with a newline"


def test_threshold_counts_distinct_trusted_witnesses() -> None:
    note = signed_checkpoint()
    lines = [
        create_witness_cosignature(
            checkpoint_body=body_of(note),
            witness_name=name,
            private_key=seed,
            timestamp_seconds=NOW - age,
        )
        for name, seed, age in ((WITNESS_A, SEED_A, 60), (WITNESS_B, SEED_B, 30))
    ]
    result = verify_checkpoint_witness_threshold(
        note.rstrip() + "\n" + lines[0] + lines[0] + lines[1],
        operator_key=LOG_KEY,
        witness_keys=[KEY_A, KEY_B],
        required_witnesses=2,
        now_seconds=NOW,
    )
    assert result.operator.valid
    assert (result.valid_witnesses, result.threshold_met) == (2, True)
    assert any(
        w.name == WITNESS_A and w.reason == "duplicate witness signature"
        for w in result.witnesses
    )


@pytest.mark.parametrize(
    ("timestamp", "reason"),
    [
        (NOW - 90_000, "witness cosignature is stale"),
        (NOW + 1_000, "witness timestamp is in the future"),
    ],
)
def test_stale_and_future_cosignatures(timestamp: int, reason: str) -> None:
    note = signed_checkpoint()
    cosignature = create_witness_cosignature(
        checkpoint_body=body_of(note),
        witness_name=WITNESS_A,
        private_key=SEED_A,
        timestamp_seconds=timestamp,
    )
    result = verify_checkpoint_witness_threshold(
        note.rstrip() + "\n" + cosignature,
        operator_key=LOG_KEY,
        witness_keys=[KEY_A],
        now_seconds=NOW,
    )
    assert not result.threshold_met
    assert (result.witnesses[0].valid, result.witnesses[0].reason) == (False, reason)


def test_tile_prefix_consistency() -> None:
    hashes = [leaf_hash(bytes([value])) for value in range(1, 6)]
    prior = CheckpointView(3, checkpoint_root_from_leaf_hashes(hashes[:3]))
    current = CheckpointView(5, checkpoint_root_from_leaf_hashes(hashes))
    assert verify_checkpoint_consistency_from_leaf_hashes(prior, current, hashes)
    rewritten = list(hashes)
    rewritten[1] = node_hash(hashes[0], hashes[1])
    assert not verify_checkpoint_consistency_from_leaf_hashes(
        prior, CheckpointView(5, checkpoint_root_from_leaf_hashes(rewritten)), rewritten
    )


@pytest.mark.parametrize("size", [1, 2, 3, 5, 8, 13])
def test_inclusion_proofs_round_trip(size: int) -> None:
    leaves = [bytes([value]) for value in range(size)]
    root = compute_root(leaves)
    for index, leaf in enumerate(leaves):
        proof = compute_inclusion_proof(index, leaves)
        assert verify_inclusion(index, size, leaf_hash(leaf), proof, root)
        assert not verify_inclusion(index, size, leaf_hash(b"x"), proof, root)
