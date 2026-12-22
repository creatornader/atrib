# SPDX-License-Identifier: Apache-2.0
"""base64url (RFC 4648 §5, no padding) and lowercase-hex codecs.

Byte-for-byte parity with ``@atrib/mcp``'s base64url.ts / hash.ts encoders.
"""

from __future__ import annotations

import base64
import re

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


def hex_encode(data: bytes) -> str:
    """Encode bytes as lowercase hex."""
    return data.hex()


def hex_decode(value: str) -> bytes:
    """Decode lowercase (or mixed-case) hex. Raises ValueError on malformed input."""
    try:
        return bytes.fromhex(value)
    except ValueError as exc:
        raise ValueError(f"atrib: invalid hex input: {exc}") from exc
