# SPDX-License-Identifier: Apache-2.0
"""Verification of one ``log_proofs`` element (§2.11.7-§2.11.10).

Python port of ``verifyAnchorProofElement`` from
``packages/verify/src/anchor-plurality.ts``. The result depends only on the
element, the record hash and the caller's trust material: no network, clock
or randomness. The bundle-level plurality verdict is not ported here.

``rfc3161-tsa`` and ``opentimestamps`` proofs are checked structurally, as in
TypeScript: the commitment field must match and the token bytes are opaque.
"""

from __future__ import annotations

import base64
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Literal

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from typing_extensions import TypeGuard

from .anchors import ANCHOR_CLAIM_PREFIX, ANCHOR_TYPES
from .canon import jcs
from .commitment import strict_base64url_decode
from .hashes import sha256

AnchorElementStatus = Literal["verified", "pending", "invalid", "malformed", "unknown"]

_SIGNATURE_LINE_RE = re.compile(r"[\u2014-] ([^\s\ufeff]+) ([^\s\ufeff]+)[\s\ufeff]*")
_NON_BASE64_RE = re.compile(r"[^A-Za-z0-9+/]")


@dataclass(frozen=True)
class AnchorElementResult:
    status: AnchorElementStatus
    anchor_type: str
    anchor_id: str
    attested_time_ms: int | float | None = None
    #: Committed entry bytes, atrib-log elements only.
    entry_bytes_b64: str | None = None


@dataclass(frozen=True)
class _Checkpoint:
    tree_size: int
    root: bytes


def verify_anchor_proof_element(
    element: object, record_hash: str, trust: Mapping[str, object]
) -> AnchorElementResult:
    """Verify one element against ``record_hash`` and
    ``trust["trust_material"]``. Never raises: an unexpected failure is
    ``invalid`` (§5.8)."""
    fields: Mapping[str, object] = element if isinstance(element, dict) else {}
    anchor_type = fields.get("anchor_type", "atrib-log")
    is_log = anchor_type == "atrib-log"
    anchor_id = fields.get("log_id" if is_log else "anchor_id")
    status: AnchorElementStatus
    attested: int | float | None = None
    try:
        if is_log:
            status = _log_status(fields, record_hash, trust)
        else:
            status, attested = _discriminated_status(anchor_type, fields, record_hash, trust)
    except (ValueError, TypeError, KeyError, AttributeError, RecursionError):
        status = "invalid"
    entry = fields.get("entry_bytes_b64")
    return AnchorElementResult(
        status=status,
        anchor_type=anchor_type if isinstance(anchor_type, str) else "",
        anchor_id=anchor_id if isinstance(anchor_id, str) else "",
        attested_time_ms=attested,
        entry_bytes_b64=(
            entry if is_log and status != "malformed" and isinstance(entry, str) else None
        ),
    )


def _log_status(
    fields: Mapping[str, object], record_hash: str, trust: Mapping[str, object]
) -> AnchorElementStatus:
    log_id = fields.get("log_id")
    checkpoint = fields.get("checkpoint")
    proof = fields.get("inclusion_proof")
    if (
        not isinstance(log_id, str)
        or not isinstance(checkpoint, str)
        or not isinstance(proof, list)
        or ("anchor_type" not in fields and "proof" in fields)
    ):
        return "malformed"
    entry_b64 = fields.get("entry_bytes_b64")
    if not isinstance(entry_b64, str):
        return "invalid"
    parsed = _verify_checkpoint(checkpoint, _material(trust, "logs", log_id))
    entry = _b64decode(entry_b64)
    # The 90-byte entry embeds record_hash at bytes [1..33] (§2.3.1).
    if (
        parsed is None
        or len(entry) != 90
        or entry[1:33].hex() != record_hash.removeprefix("sha256:")
        or not _verify_inclusion(fields.get("log_index"), parsed, entry, proof)
    ):
        return "invalid"
    return "verified"


def _discriminated_status(
    anchor_type: object,
    fields: Mapping[str, object],
    record_hash: str,
    trust: Mapping[str, object],
) -> tuple[AnchorElementStatus, int | float | None]:
    anchor_id = fields.get("anchor_id")
    proof = fields.get("proof")
    # Malformation takes precedence over an unregistered type (§2.11.9(e)).
    if not isinstance(anchor_id, str) or not isinstance(proof, (dict, list)):
        return "malformed", None
    if anchor_type not in ANCHOR_TYPES:
        return "unknown", None
    if not isinstance(proof, dict):
        return "invalid", None

    if anchor_type == "sigstore-rekor":
        return _rekor_status(proof, record_hash, _material(trust, "rekor", anchor_id))

    record_hash_hex = record_hash.removeprefix("sha256:")
    if anchor_type == "rfc3161-tsa":
        time_ms = proof.get("gen_time_ms")
        bound = proof.get("hashed_message_hex") == record_hash_hex
        if bound and _nonempty_b64(proof.get("timestamp_token_b64")) and _is_number(time_ms):
            return "verified", time_ms
        return "invalid", None

    if proof.get("commitment_hex") != record_hash_hex or not _nonempty_b64(proof.get("ots_b64")):
        return "invalid", None
    if proof.get("status") == "pending":
        return "pending", None
    time_ms = proof.get("attested_time_ms")
    if proof.get("status") == "complete" and _is_number(time_ms):
        return "verified", time_ms
    return "invalid", None


def _rekor_status(
    proof: Mapping[str, object], record_hash: str, material: Mapping[str, object]
) -> tuple[AnchorElementStatus, int | float | None]:
    body_b64 = proof.get("entry_body_b64")
    checkpoint = proof.get("checkpoint")
    inclusion = proof.get("inclusion_proof")
    time_ms = proof.get("integrated_time_ms")
    set_b64 = proof.get("signed_entry_timestamp_b64")
    if (
        not isinstance(body_b64, str)
        or not isinstance(checkpoint, str)
        or not isinstance(inclusion, list)
        or not _is_number(time_ms)
        or not isinstance(set_b64, str)
    ):
        return "invalid", None
    body_bytes = _b64decode(body_b64)
    body = json.loads(body_bytes.decode("utf-8-sig", "replace"))
    # The artifact must reconstruct from this record hash, and carries a fresh
    # signature that is never the record's own (§2.11.10).
    artifact = _b64decode(body["artifact_b64"])
    if artifact != (ANCHOR_CLAIM_PREFIX + record_hash).encode("utf-8"):
        return "invalid", None
    if not _ed25519_ok(
        strict_base64url_decode(body["signature_b64url"]),
        artifact,
        strict_base64url_decode(body["public_key_b64url"]),
    ):
        return "invalid", None
    parsed = _verify_checkpoint(checkpoint, material)
    log_index = proof.get("log_index")
    if parsed is None or not _verify_inclusion(log_index, parsed, body_bytes, inclusion):
        return "invalid", None
    set_input = jcs(
        {"entry_body_b64": body_b64, "integrated_time_ms": time_ms, "log_index": log_index}
    )
    if not _ed25519_ok(_b64decode(set_b64), set_input, _b64decode(material["pubkey_b64"])):
        return "invalid", None
    return "verified", time_ms


# ── Primitives ───────────────────────────────────────────────────────────


def _material(trust: Mapping[str, object], group: str, name: str) -> Mapping[str, object]:
    """The pinned entry for one log. Raises ``KeyError`` when nothing is pinned."""
    material = trust["trust_material"]
    entries = material[group] if isinstance(material, Mapping) else None
    entry = entries[name] if isinstance(entries, Mapping) else None
    if not isinstance(entry, Mapping):
        raise KeyError(name)
    return entry


def _is_number(value: object) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _nonempty_b64(value: object) -> bool:
    return isinstance(value, str) and len(_b64decode(value)) > 0


def _b64decode(value: object) -> bytes:
    """Node's ``Buffer.from(value, 'base64')``: both alphabets, stop at ``=``,
    skip other characters, drop a dangling one. Every caller then checks a
    length, a signature or a hash over the bytes."""
    if not isinstance(value, str):
        raise TypeError("atrib: expected a base64 string")
    text = value.partition("=")[0].replace("-", "+").replace("_", "/")
    text = _NON_BASE64_RE.sub("", text)
    if len(text) % 4 == 1:
        text = text[:-1]
    return base64.b64decode(text + "=" * (-len(text) % 4))


def _ed25519_ok(signature: bytes, message: bytes, public_key: bytes) -> bool:
    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
        return True
    except (InvalidSignature, ValueError):
        return False


def _verify_checkpoint(checkpoint: str, material: Mapping[str, object]) -> _Checkpoint | None:
    """Check a §2.4.3 signed note against a pinned origin and key."""
    lines = checkpoint.split("\n")
    if len(lines) < 5 or lines[3] != "":
        return None
    origin, size, root_b64 = lines[:3]
    match = _SIGNATURE_LINE_RE.fullmatch(lines[4])
    if match is None or match.group(1) != origin or origin != material["origin"]:
        return None
    note_signature = _b64decode(match.group(2))
    if len(note_signature) != 4 + 64 or re.fullmatch(r"[0-9]+", size) is None:
        return None
    public_key = _b64decode(material["pubkey_b64"])
    # §2.4.2 key_id = SHA-256(key_name || 0x0A || 0x01 || public_key)[:4]
    if note_signature[:4] != sha256(origin.encode("utf-8") + b"\n\x01" + public_key)[:4]:
        return None
    body = f"{origin}\n{size}\n{root_b64}\n".encode()
    if not _ed25519_ok(note_signature[4:], body, public_key):
        return None
    return _Checkpoint(tree_size=int(size), root=_b64decode(root_b64))


def _verify_inclusion(
    index: object, checkpoint: _Checkpoint, entry: bytes, proof: list[object]
) -> bool:
    """RFC 6962 §2.1.1 inclusion of ``entry`` under the checkpoint root."""
    if isinstance(index, float) and index.is_integer():
        index = int(index)
    if isinstance(index, bool) or not isinstance(index, int):
        return False
    size = checkpoint.tree_size
    if not 0 <= index < size or len(checkpoint.root) != 32:
        return False
    # Walk root to leaf, noting which side the sibling is on at each level.
    sibling_on_right: list[bool] = []
    while size > 1:
        split = 1 << ((size - 1).bit_length() - 1)
        goes_left = index < split
        sibling_on_right.append(goes_left)
        if goes_left:
            size = split
        else:
            index -= split
            size -= split
    if len(sibling_on_right) != len(proof):
        return False
    current = sha256(b"\x00" + entry)
    for on_right, encoded in zip(reversed(sibling_on_right), proof, strict=True):
        sibling = _b64decode(encoded)
        pair = current + sibling if on_right else sibling + current
        current = sha256(b"\x01" + pair)
    return current == checkpoint.root
