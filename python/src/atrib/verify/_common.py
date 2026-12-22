# SPDX-License-Identifier: Apache-2.0
"""Helpers shared by the verifier modules.

``atrib.encoding.base64url_decode`` follows the stdlib and drops characters
outside the alphabet. The TypeScript reference rejects them, so the verifier
decodes through :func:`strict_base64url_decode`.
"""

from __future__ import annotations

import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

from ..encoding import base64url_decode

TRANSACTION = "https://atrib.dev/v1/types/transaction"
SHA256_REF_RE = re.compile(r"sha256:[0-9a-f]{64}")
_BASE64URL_RE = re.compile(r"[A-Za-z0-9_-]*")


def strict_base64url_decode(value: str) -> bytes:
    """Port of ``base64urlDecode``: unpadded base64url, nothing else."""
    if _BASE64URL_RE.fullmatch(value) is None or len(value) % 4 == 1:
        raise ValueError("atrib: invalid base64url input")
    return base64url_decode(value)


def ed25519_ok(signature: bytes, message: bytes, public_key: bytes) -> bool:
    """True iff the signature verifies. Malformed keys are False."""
    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
        return True
    except (InvalidSignature, ValueError):
        return False
