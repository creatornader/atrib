# SPDX-License-Identifier: Apache-2.0
"""§8.3 JSON commitments and §8.2 hashed names.

Python port of ``packages/mcp/src/commitment.ts``. The committed bytes are
the JCS form of the value, optionally behind a 16-byte salt.
"""

from __future__ import annotations

import re
import secrets
from collections.abc import Callable, Mapping
from typing import Literal, TypedDict

from typing_extensions import NotRequired

from .canon import jcs
from .encoding import base64url_decode, base64url_encode, hex_encode
from .hashes import sha256

JsonCommitmentScheme = Literal["plain-sha256", "salted-sha256"]

_BASE64URL_RE = re.compile(r"[A-Za-z0-9_-]*")


class JsonCommitment(TypedDict):
    """``salt`` is present only for the salted scheme."""

    hash: str
    salt: NotRequired[str]


def strict_base64url_decode(value: str) -> bytes:
    """Unpadded base64url with no other characters, as the TS decoder requires."""
    if _BASE64URL_RE.fullmatch(value) is None or len(value) % 4 == 1:
        raise ValueError("atrib: invalid base64url input")
    return base64url_decode(value)


def _sha256_ref(data: bytes) -> str:
    return f"sha256:{hex_encode(sha256(data))}"


def create_json_commitment(
    value: object,
    scheme: JsonCommitmentScheme,
    random_bytes: Callable[[int], bytes] = secrets.token_bytes,
) -> JsonCommitment:
    """Commit to a JSON value. Raises ``ValueError`` outside the JCS domain."""
    value_bytes = jcs(value)
    if scheme == "plain-sha256":
        return {"hash": _sha256_ref(value_bytes)}
    salt = random_bytes(16)
    if not isinstance(salt, bytes) or len(salt) != 16:
        raise TypeError("atrib: commitment random source must return 16 bytes")
    return {"hash": _sha256_ref(salt + value_bytes), "salt": base64url_encode(salt)}


def create_tool_name_commitment(name: str) -> str:
    """Hash a verbatim tool or action name using the §8.2 hashed-name posture."""
    return _sha256_ref(name.encode("utf-8"))


def verify_json_commitment(value: object, commitment: Mapping[str, object]) -> bool:
    """Replay a plain or salted commitment. Bad input returns ``False``."""
    try:
        value_bytes = jcs(value)
        salt = commitment.get("salt")
        if "salt" in commitment:
            if not isinstance(salt, str):
                return False
            salt_bytes = strict_base64url_decode(salt)
            if len(salt_bytes) != 16:
                return False
            value_bytes = salt_bytes + value_bytes
        return _sha256_ref(value_bytes) == commitment.get("hash")
    except (ValueError, TypeError, RecursionError):
        return False
