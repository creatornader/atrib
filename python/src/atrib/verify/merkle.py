# SPDX-License-Identifier: Apache-2.0
"""RFC 6962 Merkle tree hashing and proof verification (§2.3.2).

Python port of ``packages/mcp/src/merkle.ts`` plus the RFC 6962 §2.1.4.2
consistency-proof walk from ``packages/verify/src/session-checkpoint.ts``.
Domain separation: ``0x00`` for leaves, ``0x01`` for internal nodes.
"""

from __future__ import annotations

from collections.abc import Sequence

from ..hashes import sha256


def leaf_hash(entry_bytes: bytes) -> bytes:
    """``SHA-256(0x00 || entry)``."""
    return sha256(b"\x00" + entry_bytes)


def node_hash(left: bytes, right: bytes) -> bytes:
    """``SHA-256(0x01 || left || right)``."""
    return sha256(b"\x01" + left + right)


def largest_power_of_two_less_than(n: int) -> int:
    if n < 2:
        raise ValueError("atrib: largest_power_of_two_less_than: n must be >= 2")
    return 1 << ((n - 1).bit_length() - 1)


def merkle_hash_from_leaf_hashes(hashes: Sequence[bytes]) -> bytes:
    """RFC 6962 tree hash over hashes that already carry the leaf prefix."""
    if len(hashes) == 0:
        raise ValueError("atrib: empty tree has no root")
    if len(hashes) == 1:
        return hashes[0]
    split = largest_power_of_two_less_than(len(hashes))
    return node_hash(
        merkle_hash_from_leaf_hashes(hashes[:split]),
        merkle_hash_from_leaf_hashes(hashes[split:]),
    )


def compute_root(leaves: Sequence[bytes]) -> bytes:
    """Merkle Tree Hash over raw entry bytes (not pre-hashed)."""
    if len(leaves) == 0:
        raise ValueError("atrib: compute_root: empty tree has no root")
    return merkle_hash_from_leaf_hashes([leaf_hash(leaf) for leaf in leaves])


def compute_inclusion_proof(index: int, leaves: Sequence[bytes]) -> list[bytes]:
    """Sibling hashes from leaf to root for the leaf at ``index``."""
    if len(leaves) == 0:
        raise ValueError("atrib: compute_inclusion_proof: empty tree")
    if index < 0 or index >= len(leaves):
        raise ValueError(
            f"atrib: compute_inclusion_proof: index {index} out of range [0, {len(leaves)})"
        )
    if len(leaves) == 1:
        return []
    k = largest_power_of_two_less_than(len(leaves))
    if index < k:
        return [*compute_inclusion_proof(index, leaves[:k]), compute_root(leaves[k:])]
    return [*compute_inclusion_proof(index - k, leaves[k:]), compute_root(leaves[:k])]


def _constant_time_equal(left: bytes, right: bytes) -> bool:
    if len(left) != len(right):
        return False
    diff = 0
    for a, b in zip(left, right):
        diff |= a ^ b
    return diff == 0


def _verify_path(
    index: int, size: int, leaf_hash_value: bytes, proof: Sequence[bytes]
) -> bytes | None:
    path: list[tuple[int, int]] = []
    idx, sz = index, size
    while sz > 1:
        path.append((idx, sz))
        k = largest_power_of_two_less_than(sz)
        if idx < k:
            sz = k
        else:
            idx -= k
            sz -= k
    path.reverse()
    if len(path) != len(proof):
        return None
    current = leaf_hash_value
    for (path_idx, path_sz), sibling in zip(path, proof):
        k = largest_power_of_two_less_than(path_sz)
        current = node_hash(current, sibling) if path_idx < k else node_hash(sibling, current)
    return current


def verify_inclusion(
    index: int,
    tree_size: int,
    leaf_hash_value: bytes,
    proof: Sequence[bytes],
    expected_root: bytes,
) -> bool:
    """RFC 6962 §2.1.3 inclusion proof verification. Never raises."""
    try:
        if tree_size <= 0 or index < 0 or index >= tree_size:
            return False
        if len(leaf_hash_value) != 32 or len(expected_root) != 32:
            return False
        computed = _verify_path(index, tree_size, leaf_hash_value, proof)
        if computed is None:
            return False
        return _constant_time_equal(computed, expected_root)
    except (TypeError, ValueError, AttributeError):
        return False


def verify_consistency(
    first_tree_size: int,
    second_tree_size: int,
    first_root: bytes,
    second_root: bytes,
    proof: Sequence[bytes],
) -> bool:
    """RFC 6962 §2.1.4.2 consistency-proof verification: proves the tree
    of ``second_tree_size`` leaves is an append-only extension of the tree
    of ``first_tree_size`` leaves. Never raises; malformed input is False."""
    try:
        m, n = first_tree_size, second_tree_size
        if isinstance(m, bool) or isinstance(n, bool):
            return False
        if m == n:
            return len(proof) == 0 and _constant_time_equal(first_root, second_root)
        if m < 1 or m > n:
            return False
        chain = list(proof)
        if (m & (m - 1)) == 0:
            chain = [first_root, *chain]
        if len(chain) == 0:
            return False
        fn, sn = m - 1, n - 1
        while fn & 1:
            fn >>= 1
            sn >>= 1
        fr = sr = chain[0]
        for node in chain[1:]:
            if sn == 0:
                return False
            if (fn & 1) == 1 or fn == sn:
                fr = node_hash(node, fr)
                sr = node_hash(node, sr)
                if (fn & 1) == 0:
                    while fn != 0 and (fn & 1) == 0:
                        fn >>= 1
                        sn >>= 1
            else:
                sr = node_hash(sr, node)
            fn >>= 1
            sn >>= 1
        return (
            _constant_time_equal(fr, first_root)
            and _constant_time_equal(sr, second_root)
            and sn == 0
        )
    except (TypeError, ValueError, AttributeError):
        return False
