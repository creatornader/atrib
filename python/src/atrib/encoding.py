# SPDX-License-Identifier: Apache-2.0
"""base64url (RFC 4648 §5, no padding) and lowercase-hex codecs.

Byte-for-byte parity with ``@atrib/mcp``'s base64url.ts / hash.ts encoders.
"""

from __future__ import annotations

import base64
import re
from typing import overload

_BASE64URL_RE = re.compile(r"[A-Za-z0-9_-]*")


def base64url_encode(data: bytes) -> str:
    """Encode bytes as base64url without padding."""
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def base64url_decode(value: str) -> bytes:
    """Decode unpadded base64url. Raises ValueError on malformed input.

    Rejects padding, whitespace, any other character and impossible lengths,
    as the TypeScript decoder does. The stdlib decoder skips them, which let
    a signature with extra characters verify.
    """
    if _BASE64URL_RE.fullmatch(value) is None or len(value) % 4 == 1:
        raise ValueError("atrib: invalid base64url input")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def base64url_decode_canonical(value: str) -> bytes:
    """Decode a key or signature that must be in canonical base64url.

    The last character of a 32-byte or 64-byte value has unused bits, which a
    conforming encoder sets to zero (RFC 4648 §3.5). Accepting other spellings
    would give one key several names and one signed record several hashes.
    Raises ValueError on any other spelling.
    """
    data = base64url_decode(value)
    if base64url_encode(data) != value:
        raise ValueError("atrib: non-canonical base64url input")
    return data


@overload
def canonical_key(key: str) -> str: ...
@overload
def canonical_key(key: object) -> object: ...
def canonical_key(key: object) -> object:
    """The canonical spelling of a base64url key. The last character of a
    32-byte key has unused bits, so a revoked key could otherwise be
    respelled to miss its own revocation. Anything else comes back as is."""
    if not isinstance(key, str):
        return key
    try:
        return base64url_encode(base64url_decode(key))
    except ValueError:
        return key


def hex_encode(data: bytes) -> str:
    """Encode bytes as lowercase hex."""
    return data.hex()


def hex_decode(value: str) -> bytes:
    """Decode lowercase (or mixed-case) hex. Raises ValueError on malformed input."""
    try:
        return bytes.fromhex(value)
    except ValueError as exc:
        raise ValueError(f"atrib: invalid hex input: {exc}") from exc
