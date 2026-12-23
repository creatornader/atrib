# SPDX-License-Identifier: Apache-2.0
"""Ed25519 verification with the key checks OpenSSL leaves out.

A small-order public key verifies signatures nobody made: with the identity
point as the key, ``R`` = identity and ``S`` = 0 passes for every message.
OpenSSL accepts such keys, and accepts non-canonical encodings of the
y-coordinate. ``@atrib/mcp`` verifies with ``zip215: false``, which refuses
both, so this does too.
"""

from __future__ import annotations

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

_P = 2**255 - 19
# One y-coordinate of the order-8 points. The other is its negation.
_ORDER_8_Y = int.from_bytes(
    bytes.fromhex("26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05"), "little"
)
# y of the points of order 1, 2, 4 and 8. The sign bit does not matter.
_SMALL_ORDER_Y = frozenset({1, _P - 1, 0, _ORDER_8_Y, _P - _ORDER_8_Y})


def ed25519_ok(signature: bytes, message: bytes, public_key: bytes) -> bool:
    """True iff the signature verifies. Malformed and small-order keys are False."""
    y = int.from_bytes(public_key, "little") & (2**255 - 1)
    if y >= _P or y in _SMALL_ORDER_Y:
        return False
    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
        return True
    except (InvalidSignature, ValueError):
        return False
