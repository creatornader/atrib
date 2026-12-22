# SPDX-License-Identifier: Apache-2.0
"""Checkpoint note and witness cosignature verification (§2.9).

Python port of ``packages/verify/src/witness.ts``.

Trust roots are caller supplied. The log and witness HTTP endpoints never
become trust authorities merely because they publish a key.
"""

from __future__ import annotations

import base64
import re
import time
from collections.abc import Sequence
from dataclasses import dataclass, field

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from .._ed25519 import ed25519_ok
from ..encoding import base64url_decode
from ..hashes import sha256
from ..signing import get_public_key
from .merkle import merkle_hash_from_leaf_hashes

_MAX_SAFE_INTEGER = 2**53 - 1
_BASE64_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_TREE_SIZE_RE = re.compile(r"0|[1-9][0-9]*")
_SIGNATURE_LINE_RE = re.compile("\u2014 (\\S+) (\\S+)")


@dataclass(frozen=True)
class TrustedCheckpointKey:
    name: str
    public_key: bytes | str  # raw 32 bytes, or unpadded base64url


@dataclass(frozen=True)
class ParsedCheckpointNote:
    body: str
    origin: str
    tree_size: int
    root_hash: bytes
    signature_lines: list[str]


@dataclass(frozen=True)
class OperatorCheckpointVerification:
    valid: bool
    checkpoint: ParsedCheckpointNote | None = None
    reason: str | None = None


@dataclass(frozen=True)
class WitnessCosignatureVerification:
    name: str
    key_id: str
    valid: bool
    timestamp_seconds: int | None = None
    reason: str | None = None


@dataclass(frozen=True)
class WitnessThresholdVerification:
    operator: OperatorCheckpointVerification
    valid_witnesses: int
    required_witnesses: int
    threshold_met: bool
    witnesses: list[WitnessCosignatureVerification] = field(default_factory=list)


@dataclass(frozen=True)
class CheckpointView:
    tree_size: int
    root_hash: bytes


def checkpoint_key_id(name: str, public_key: bytes) -> bytes:
    """C2SP signed-note key id: ``SHA-256(name || \\n || 0x01 || key)[:4]``."""
    if len(name) == 0 or "\n" in name:
        raise ValueError("checkpoint key name must be non-empty and single-line")
    if len(public_key) != 32:
        raise ValueError("checkpoint public key must be 32 bytes")
    return sha256(name.encode("utf-8") + b"\x0a\x01" + public_key)[:4]


def parse_checkpoint_note(note: str) -> ParsedCheckpointNote:
    """Parse a signed checkpoint note. Raises ValueError when malformed."""
    separator = note.find("\n\n")
    if separator < 0:
        raise ValueError("checkpoint note omitted the signature separator")
    body = note[: separator + 1]
    lines = body.split("\n")
    if len(lines) != 4 or lines[3] != "":
        raise ValueError("checkpoint body must contain exactly three newline-terminated lines")
    origin, tree_size_text, root_hash_text = lines[0], lines[1], lines[2]
    if not origin or "\r" in origin:
        raise ValueError("checkpoint origin is malformed")
    if _TREE_SIZE_RE.fullmatch(tree_size_text) is None:
        raise ValueError("checkpoint tree size is malformed")
    tree_size = int(tree_size_text)
    if not 1 <= tree_size <= _MAX_SAFE_INTEGER:
        raise ValueError("checkpoint tree size is outside the supported range")
    root_hash = _decode_base64(root_hash_text, 32, "checkpoint root hash")
    signature_text = note[separator + 2 :]
    if not signature_text.endswith("\n"):
        raise ValueError("checkpoint signature block must end with a newline")
    signature_lines = signature_text[:-1].split("\n")
    if any(line == "" for line in signature_lines):
        raise ValueError("checkpoint signature block contains a blank line")
    return ParsedCheckpointNote(body, origin, tree_size, root_hash, signature_lines)


def verify_operator_checkpoint(
    note: str, trusted_key: TrustedCheckpointKey
) -> OperatorCheckpointVerification:
    """Verify the log operator's signature against a pinned key. Never raises."""
    try:
        checkpoint = parse_checkpoint_note(note)
        if checkpoint.origin != trusted_key.name:
            return OperatorCheckpointVerification(
                False, reason="checkpoint origin does not match the pinned log name"
            )
        public_key = _normalize_public_key(trusted_key.public_key)
        expected_key_id = checkpoint_key_id(trusted_key.name, public_key)
        for line in checkpoint.signature_lines:
            parsed = _parse_signature_line(line)
            if parsed is None:
                continue
            name, payload = parsed
            if len(payload) == 68 and name == trusted_key.name and payload[:4] == expected_key_id:
                if ed25519_ok(payload[4:], checkpoint.body.encode("utf-8"), public_key):
                    return OperatorCheckpointVerification(True, checkpoint=checkpoint)
                return OperatorCheckpointVerification(
                    False, reason="checkpoint operator signature is invalid"
                )
        return OperatorCheckpointVerification(
            False, reason="checkpoint has no signature from the pinned log key"
        )
    except Exception as error:  # hostile input: error-shaped result
        return OperatorCheckpointVerification(False, reason=str(error))


def witness_cosignature_input(checkpoint_body: str, timestamp_seconds: int) -> bytes:
    """The bytes a witness signs (``cosignature/v1``)."""
    _parse_checkpoint_body_only(checkpoint_body)
    _require_non_negative(timestamp_seconds, "witness timestamp")
    return f"cosignature/v1\n{timestamp_seconds}\n\n{checkpoint_body}".encode()


def create_witness_cosignature(
    *,
    checkpoint_body: str,
    witness_name: str,
    private_key: bytes,
    timestamp_seconds: int | None = None,
) -> str:
    """Return one newline-terminated cosignature line for a checkpoint body."""
    _parse_checkpoint_body_only(checkpoint_body)
    if len(private_key) != 32:
        raise ValueError("witness private key must be a 32-byte Ed25519 seed")
    timestamp = int(time.time()) if timestamp_seconds is None else timestamp_seconds
    signing_input = witness_cosignature_input(checkpoint_body, timestamp)
    key_id = checkpoint_key_id(witness_name, get_public_key(private_key))
    signature = Ed25519PrivateKey.from_private_bytes(private_key).sign(signing_input)
    payload = key_id + timestamp.to_bytes(8, "big") + signature
    return f"\u2014 {witness_name} {base64.b64encode(payload).decode('ascii')}\n"


def verify_checkpoint_witness_threshold(
    note: str,
    *,
    operator_key: TrustedCheckpointKey,
    witness_keys: Sequence[TrustedCheckpointKey],
    required_witnesses: int = 1,
    now_seconds: int | None = None,
    max_age_seconds: int = 24 * 60 * 60,
    future_skew_seconds: int = 5 * 60,
) -> WitnessThresholdVerification:
    """Verify the operator signature, then count distinct trusted, fresh
    witness cosignatures. Raises ValueError only on bad caller options."""
    if (
        isinstance(required_witnesses, bool)
        or not isinstance(required_witnesses, int)
        or required_witnesses < 0
    ):
        raise ValueError("requiredWitnesses must be a non-negative integer")
    operator = verify_operator_checkpoint(note, operator_key)
    if not operator.valid or operator.checkpoint is None:
        return WitnessThresholdVerification(operator, 0, required_witnesses, False)

    now = int(time.time()) if now_seconds is None else now_seconds
    _require_non_negative(now, "nowSeconds")
    _require_non_negative(max_age_seconds, "maxAgeSeconds")
    _require_non_negative(future_skew_seconds, "futureSkewSeconds")
    trusted: dict[tuple[str, str], bytes] = {}
    for key in witness_keys:
        public_key = _normalize_public_key(key.public_key)
        trusted[(key.name, checkpoint_key_id(key.name, public_key).hex())] = public_key

    witnesses: list[WitnessCosignatureVerification] = []
    counted: set[tuple[str, str]] = set()
    for line in operator.checkpoint.signature_lines:
        parsed = _parse_signature_line(line)
        if parsed is None or len(parsed[1]) != 76:
            continue
        name, payload = parsed
        key_id = payload[:4].hex()
        identity = (name, key_id)
        witness_key = trusted.get(identity)
        if witness_key is None:
            witnesses.append(
                WitnessCosignatureVerification(name, key_id, False, reason="untrusted witness key")
            )
            continue
        timestamp = int.from_bytes(payload[4:12], "big")
        if timestamp > _MAX_SAFE_INTEGER:
            witnesses.append(
                WitnessCosignatureVerification(
                    name, key_id, False, reason="timestamp is too large"
                )
            )
            continue
        reason: str | None = None
        if timestamp > now + future_skew_seconds:
            reason = "witness timestamp is in the future"
        elif now - timestamp > max_age_seconds:
            reason = "witness cosignature is stale"
        elif identity in counted:
            reason = "duplicate witness signature"
        elif not ed25519_ok(
            payload[12:],
            witness_cosignature_input(operator.checkpoint.body, timestamp),
            witness_key,
        ):
            reason = "witness signature is invalid"
        if reason is None:
            counted.add(identity)
        witnesses.append(
            WitnessCosignatureVerification(name, key_id, reason is None, timestamp, reason)
        )

    return WitnessThresholdVerification(
        operator,
        len(counted),
        required_witnesses,
        len(counted) >= required_witnesses,
        witnesses,
    )


def checkpoint_root_from_leaf_hashes(leaf_hashes: Sequence[bytes]) -> bytes:
    """RFC 6962 root over hashes that already carry the leaf prefix (the form
    a level-zero hash tile returns)."""
    if len(leaf_hashes) == 0:
        return sha256(b"")
    if any(len(value) != 32 for value in leaf_hashes):
        raise ValueError("checkpoint leaf hash must be 32 bytes")
    return merkle_hash_from_leaf_hashes(leaf_hashes)


def verify_checkpoint_consistency_from_leaf_hashes(
    prior: CheckpointView | None,
    current: CheckpointView,
    current_leaf_hashes: Sequence[bytes],
) -> bool:
    """True iff the current view matches its root and preserves the prior
    checkpoint's leaf prefix. Never raises."""
    try:
        if (
            not 1 <= current.tree_size <= _MAX_SAFE_INTEGER
            or len(current.root_hash) != 32
            or len(current_leaf_hashes) != current.tree_size
        ):
            return False
        if checkpoint_root_from_leaf_hashes(current_leaf_hashes) != current.root_hash:
            return False
        if prior is None:
            return True
        if not 1 <= prior.tree_size <= current.tree_size or len(prior.root_hash) != 32:
            return False
        prefix = current_leaf_hashes[: prior.tree_size]
        return checkpoint_root_from_leaf_hashes(prefix) == prior.root_hash
    except (TypeError, ValueError):
        return False


def _require_non_negative(value: int, label: str) -> None:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not 0 <= value <= _MAX_SAFE_INTEGER
    ):
        raise ValueError(f"{label} must be a non-negative safe integer")


def _parse_signature_line(line: str) -> tuple[str, bytes] | None:
    match = _SIGNATURE_LINE_RE.fullmatch(line)
    if match is None:
        return None
    try:
        return match.group(1), _decode_base64(match.group(2))
    except ValueError:
        return None


def _parse_checkpoint_body_only(body: str) -> None:
    if not body.endswith("\n") or "\n\n" in body:
        raise ValueError("checkpoint body must end in one newline and contain no blank line")
    lines = body.split("\n")
    if (
        len(lines) != 4
        or not lines[0]
        or "\r" in lines[0]
        or _TREE_SIZE_RE.fullmatch(lines[1]) is None
        or not 1 <= int(lines[1]) <= _MAX_SAFE_INTEGER
    ):
        raise ValueError("checkpoint body is malformed")
    _decode_base64(lines[2], 32, "checkpoint root hash")


def _normalize_public_key(value: bytes | str) -> bytes:
    if isinstance(value, bytes):
        if len(value) != 32:
            raise ValueError("checkpoint public key must be 32 bytes")
        return value
    if re.fullmatch(r"[A-Za-z0-9_-]{43}", value) is None:
        raise ValueError("checkpoint public key must be canonical unpadded base64url")
    return base64url_decode(value)


def _decode_base64(value: str, length: int | None = None, label: str = "base64 value") -> bytes:
    """Canonical padded base64 only."""
    if _BASE64_RE.fullmatch(value) is None or len(value) % 4 != 0:
        raise ValueError(f"{label} is not canonical base64")
    decoded = base64.b64decode(value)
    if base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError(f"{label} is not canonical base64")
    if length is not None and len(decoded) != length:
        raise ValueError(f"{label} must decode to {length} bytes")
    return decoded
