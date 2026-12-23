# SPDX-License-Identifier: Apache-2.0
"""Binary log entry serialization (§2.3.1).

Python port of ``packages/mcp/src/entry.ts``. The 90-byte entry is the
preimage of a log leaf (``SHA-256(0x00 || entry)``), so a verifier needs it
to check that a proof bundle really covers a given record.
"""

from __future__ import annotations

import struct

from .encoding import base64url_decode, hex_decode
from .types import event_type_uri_to_byte

ENTRY_VERSION = 0x01
ENTRY_SIZE = 90


def serialize_entry(
    *,
    record_hash_hex: str,
    creator_key_b64url: str,
    context_id: str,
    timestamp: int,
    event_type: str,
) -> bytes:
    """Serialize a record's log entry: version, record hash, creator key,
    context id, big-endian millisecond timestamp, event_type byte. Raises
    ValueError on malformed input, like the TypeScript reference."""
    record_hash = hex_decode(record_hash_hex)
    if len(record_hash) != 32:
        raise ValueError(
            f"atrib: serialize_entry: record_hash_hex must be 64 hex chars, got {len(record_hash_hex)}"
        )
    creator_key = base64url_decode(creator_key_b64url)
    if len(creator_key) != 32:
        raise ValueError(
            f"atrib: serialize_entry: creator_key must decode to 32 bytes, got {len(creator_key)}"
        )
    context = hex_decode(context_id)
    if len(context) != 16:
        raise ValueError(
            f"atrib: serialize_entry: context_id must be 32 hex chars, got {len(context_id)}"
        )
    if isinstance(timestamp, bool) or not isinstance(timestamp, int) or not 0 <= timestamp < 2**64:
        raise ValueError("atrib: serialize_entry: timestamp must be a u64 integer")
    entry = (
        bytes([ENTRY_VERSION])
        + record_hash
        + creator_key
        + context
        + struct.pack(">Q", timestamp)
        + bytes([event_type_uri_to_byte(event_type)])
    )
    assert len(entry) == ENTRY_SIZE
    return entry
