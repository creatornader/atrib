# SPDX-License-Identifier: Apache-2.0
"""§1.9.2 rule 2: a ``compromise`` revocation signed by a pre-registered
emergency key.

Python port of ``packages/verify/src/emergency-key.ts`` (D199). The
emergency key must appear in the ``emergency_keys`` of the identity claim for
``revoked_key`` in a directory state anchored to the log before the
revocation's log index. The evidence is one anchored directory state:

1. a ``directory_anchor`` body signed by the caller-pinned directory operator
   key, with its log proof bundle under the caller-pinned log key, at a log
   index below the revocation's;
2. the directory's lookup of ``revoked_key`` at that anchor's epoch, whose AKD
   proof verifies against the anchored root and commits to exactly the claim
   presented;
3. that claim, signed by ``revoked_key``, listing the emergency key.

Any one such state is enough: a later claim version that drops the key does
not undo it, because a thief holding ``revoked_key`` could publish one.

This package has no AKD verifier, so the caller injects
``verify_lookup_proof_value``: given the VRF key, anchored root, epoch, label
and proof bytes, it returns the proved value (the claim's JCS bytes) or None.
``verifyLookupProofValue`` in ``@atrib/directory`` is the reference.
"""

from __future__ import annotations

import base64
import re
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from typing import cast

from typing_extensions import NotRequired, TypedDict

from ._ed25519 import ed25519_ok
from ._js_parity import is_record, is_safe_integer
from .canon import jcs
from .encoding import base64url_decode, base64url_decode_canonical, canonical_key
from .hashes import sha256
from .log_entry import serialize_entry
from .types import EVENT_TYPE_DIRECTORY_ANCHOR_URI
from .verify.merkle import leaf_hash, verify_inclusion
from .verify.witness import TrustedCheckpointKey, verify_operator_checkpoint

_BASE64_RE = re.compile(r"^[A-Za-z0-9+/]+={0,2}$")
_ROOT_HEX_RE = re.compile(r"[0-9a-fA-F]{64}")
_HEX_RE = re.compile(r"(?:[0-9a-fA-F]{2})*")


class VerifiedLookup(TypedDict):
    """What a lookup proof proves: the value (claim JCS bytes) and version."""

    value: bytes
    version: int
    epoch: NotRequired[int]


VerifyLookupProofValue = Callable[[bytes, bytes, int, str, bytes], "VerifiedLookup | None"]
"""``(vrf_public_key, root_hash, current_epoch, label, proof) -> VerifiedLookup | None``."""


@dataclass(frozen=True)
class EmergencyKeyTrust:
    """Keys and the proof callback the caller pins to check registration evidence."""

    directory_operator_key: str
    """Directory operator key that signs ``directory_anchor`` records."""
    directory_origin: str
    """The directory's signed-note origin, e.g. ``directory.atrib.dev/v6``."""
    log_checkpoint_key: TrustedCheckpointKey
    """Log checkpoint key the anchor's inclusion is checked against."""
    directory_vrf_public_key: bytes
    """Directory operator's VRF public key (32 bytes)."""
    verify_lookup_proof_value: VerifyLookupProofValue


class EmergencyKeyRegistrationResult(TypedDict):
    registered: bool
    reason: NotRequired[str]
    anchor_log_index: NotRequired[int]
    directory_epoch: NotRequired[int]


def _fail(reason: str) -> EmergencyKeyRegistrationResult:
    return {"registered": False, "reason": reason}


def verify_emergency_key_registration(
    revocation: Mapping[str, object],
    revocation_log_index: object,
    evidence: object,
    trust: EmergencyKeyTrust,
) -> EmergencyKeyRegistrationResult:
    """Check §1.9.2 rule 2 for one revocation. The revocation record's own
    signature is the caller's (``verify_record``); this decides whether its
    signer was a registered emergency key. ``revocation_log_index`` must come
    from the revocation's verified inclusion proof in the log that
    ``trust.log_checkpoint_key`` pins, since the anchor must precede it in that
    log. Never raises (§5.8)."""
    try:
        return _check(revocation, revocation_log_index, evidence, trust)
    except Exception:  # hostile input: a reason, never a raise
        return _fail("evidence_malformed")


def _check(
    revocation: Mapping[str, object],
    revocation_log_index: object,
    evidence: object,
    trust: EmergencyKeyTrust,
) -> EmergencyKeyRegistrationResult:
    if not is_safe_integer(revocation_log_index) or revocation_log_index < 0:
        return _fail("revocation_log_index_invalid")
    if not is_record(evidence):
        return _fail("evidence_malformed")
    anchor = evidence.get("anchor")
    proof_bundle = evidence.get("anchor_proof")
    lookup = evidence.get("lookup")
    if not (is_record(anchor) and is_record(proof_bundle) and is_record(lookup)):
        return _fail("evidence_malformed")
    metadata = anchor.get("metadata")
    claim = lookup.get("claim")
    if (
        not is_record(metadata)
        or not is_record(claim)
        or not isinstance(lookup.get("proof"), str)
        or not isinstance(metadata.get("directory_root"), str)
        or not is_safe_integer(metadata.get("directory_epoch"))
    ):
        return _fail("evidence_malformed")

    if revocation.get("revocation_reason") != "compromise":
        return _fail("reason_not_permitted")
    emergency_key = revocation.get("creator_key")
    if not isinstance(emergency_key, str) or revocation.get("emergency_signed_by") != emergency_key:
        return _fail("emergency_signed_by_mismatch")
    revoked_key = canonical_key(revocation.get("revoked_key"))

    # 1. The anchor: operator-signed, in the log, before the revocation.
    log_index = proof_bundle.get("log_index")
    if not is_safe_integer(log_index) or log_index < 0:
        return _fail("anchor_invalid")
    try:
        anchor_ok = _anchor_valid(anchor, metadata, proof_bundle, int(log_index), trust)
    except (ValueError, TypeError):
        anchor_ok = False
    if not anchor_ok:
        return _fail("anchor_invalid")
    if log_index >= revocation_log_index:
        return _fail("anchor_not_before_revocation")

    # 2. The lookup at the anchor's epoch proves exactly this claim.
    # A safe integer, checked with the evidence shape above.
    epoch = int(cast(float, metadata.get("directory_epoch")))
    lookup_epoch = lookup.get("epoch")
    if not is_safe_integer(lookup_epoch) or lookup_epoch != epoch:
        return _fail("lookup_epoch_mismatch")
    try:
        root_hex = str(metadata["directory_root"])
        if _ROOT_HEX_RE.fullmatch(root_hex) is None:
            return _fail("lookup_proof_invalid")
        root = bytes.fromhex(root_hex)
        proof = base64url_decode(str(lookup["proof"]))
        proved = trust.verify_lookup_proof_value(
            trust.directory_vrf_public_key, root, epoch, str(revoked_key), proof
        )
    except Exception:
        return _fail("lookup_proof_invalid")
    if proved is None:
        return _fail("lookup_proof_invalid")
    value = proved.get("value") if isinstance(proved, dict) else None
    if not isinstance(value, (bytes, bytearray, memoryview)) or bytes(value) != jcs(claim):
        return _fail("claim_not_proved")

    # 3. The claim is revoked_key's own and lists the emergency key.
    if claim.get("creator_key") != revoked_key:
        return _fail("claim_not_for_revoked_key")
    if not _claim_signature_valid(claim):
        return _fail("claim_signature_invalid")
    listed = claim.get("emergency_keys")
    keys = (
        {canonical_key(k) for k in listed if isinstance(k, str)} if isinstance(listed, list) else set()
    )
    if emergency_key not in keys:
        return _fail("emergency_key_not_registered")

    return {"registered": True, "anchor_log_index": int(log_index), "directory_epoch": epoch}


def _decode_proof_hash(value: object) -> bytes:
    if not isinstance(value, str) or _BASE64_RE.fullmatch(value) is None or len(value) % 4:
        raise ValueError("proof hash is not canonical base64")
    decoded = base64.b64decode(value)
    if len(decoded) != 32 or base64.b64encode(decoded).decode("ascii") != value:
        raise ValueError("proof hash must be canonical base64 for 32 bytes")
    return decoded


def _anchor_valid(
    anchor: Mapping[str, object],
    metadata: Mapping[str, object],
    proof_bundle: Mapping[str, object],
    log_index: int,
    trust: EmergencyKeyTrust,
) -> bool:
    """§6.2.4 body checks and §2 inclusion, as ``verifyAnchorBody`` and
    ``verifyAnchorProofBundle`` do in ``@atrib/verify``."""
    if (
        anchor.get("creator_key") != trust.directory_operator_key
        or anchor.get("event_type") != EVENT_TYPE_DIRECTORY_ANCHOR_URI
        or metadata.get("directory_origin") != trust.directory_origin
    ):
        return False
    signature = anchor.get("signature")
    if not isinstance(signature, str):
        return False
    unsigned = {k: v for k, v in anchor.items() if k != "signature"}
    if not ed25519_ok(
        base64url_decode_canonical(signature),
        jcs(unsigned),
        base64url_decode_canonical(trust.directory_operator_key),
    ):
        return False
    record_hash = sha256(jcs(anchor))

    checkpoint_note = proof_bundle.get("checkpoint")
    if not isinstance(checkpoint_note, str):
        return False
    operator = verify_operator_checkpoint(checkpoint_note, trust.log_checkpoint_key)
    if not operator.valid or operator.checkpoint is None:
        return False
    if operator.checkpoint.tree_size <= log_index:
        return False
    timestamp = anchor.get("timestamp")
    context_id = anchor.get("context_id")
    if (
        not is_safe_integer(timestamp)
        or not isinstance(context_id, str)
        or _HEX_RE.fullmatch(context_id) is None
    ):
        return False
    entry = serialize_entry(
        record_hash_hex=record_hash.hex(),
        creator_key_b64url=str(anchor["creator_key"]),
        context_id=context_id,
        timestamp=int(timestamp),
        event_type=EVENT_TYPE_DIRECTORY_ANCHOR_URI,
    )
    expected_leaf = leaf_hash(entry)
    if _decode_proof_hash(proof_bundle.get("leaf_hash")) != expected_leaf:
        return False
    path = proof_bundle.get("inclusion_proof")
    if not isinstance(path, list):
        return False
    return verify_inclusion(
        log_index,
        operator.checkpoint.tree_size,
        expected_leaf,
        [_decode_proof_hash(h) for h in path],
        operator.checkpoint.root_hash,
    )


def _claim_signature_valid(claim: Mapping[str, object]) -> bool:
    """§6.1: signed by ``creator_key`` over its JCS form with ``signature: ""``."""
    signature = claim.get("signature")
    creator_key = claim.get("creator_key")
    if not isinstance(signature, str) or not isinstance(creator_key, str):
        return False
    try:
        return ed25519_ok(
            base64url_decode_canonical(signature),
            jcs({**claim, "signature": ""}),
            base64url_decode_canonical(creator_key),
        )
    except ValueError:
        return False
