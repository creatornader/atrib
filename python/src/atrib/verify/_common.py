# SPDX-License-Identifier: Apache-2.0
"""Helpers shared by the verifier modules."""

from __future__ import annotations

import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

TRANSACTION = "https://atrib.dev/v1/types/transaction"
SHA256_REF_RE = re.compile(r"sha256:[0-9a-f]{64}")


def ed25519_ok(signature: bytes, message: bytes, public_key: bytes) -> bool:
    """True iff the signature verifies. Malformed keys are False."""
    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
        return True
    except (InvalidSignature, ValueError):
        return False
