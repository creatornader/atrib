# SPDX-License-Identifier: Apache-2.0
"""Framing and socket checks shared by the holder clients (§1.13.11, §1.13.12).

Port of ``packages/verify/src/signer-socket.ts``: one newline-terminated JSON
request per connection, answered by one newline-terminated JSON response with
``"v":1``, and the checks a client makes on the socket before it asks.
"""

from __future__ import annotations

import json
import math
import os
import socket
import stat
import time
from collections.abc import Collection

from ._js_parity import canonical_base64url, is_record, parse_json, same
from .signer_socket import MAX_RESPONSE_BYTES, SignerSocketError

#: The reference client's largest timer, kept as the cap on a timeout.
MAX_TIMEOUT_MS = 2**31 - 1


def check_pinned_key(key: str, label: str) -> str:
    """The pinned key a client checks every answer against, trimmed."""
    pinned = key.strip()
    data = canonical_base64url(pinned)
    if data is None or len(data) != 32:
        raise ValueError(f"atrib: {label} key must be the canonical base64url of 32 bytes")
    return pinned


def check_timeout(timeout_ms: float, label: str) -> float:
    if not math.isfinite(timeout_ms) or timeout_ms <= 0:
        raise ValueError(f"atrib: {label} timeout must be a positive number")
    return min(timeout_ms, MAX_TIMEOUT_MS)


def caller_uids() -> set[int]:
    """Root and the calling user."""
    return {0, os.getuid()} if hasattr(os, "getuid") else {0}


def check_holder_socket(socket_path: str, label: str, allowed_uids: Collection[int]) -> None:
    """Refuse a socket that is a symbolic link, that belongs to an account not
    in ``allowed_uids``, or whose directory belongs to such an account or can
    be written by a group or other users. Only that directory is checked, not
    its ancestors."""
    try:
        sock = os.lstat(socket_path)
        directory = os.stat(os.path.dirname(socket_path) or ".")
    except (OSError, ValueError) as exc:
        raise SignerSocketError(f"atrib: {label} socket: {exc}") from exc
    if stat.S_ISLNK(sock.st_mode):
        raise SignerSocketError(f"atrib: {label} socket is a symbolic link")
    if hasattr(os, "getuid"):
        if sock.st_uid not in allowed_uids:
            raise SignerSocketError(f"atrib: {label} socket belongs to another account")
        if directory.st_uid not in allowed_uids:
            raise SignerSocketError(f"atrib: {label} socket directory belongs to another account")
    if directory.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise SignerSocketError(f"atrib: {label} socket directory is writable by group or others")


def request_holder(
    socket_path: str, body: object, timeout_ms: float, label: str
) -> dict[str, object]:
    """Send one request and read one v1 answer, all within ``timeout_ms``."""
    try:
        payload = json.dumps(body, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
        data = payload.encode("utf-8") + b"\n"
    except (TypeError, ValueError, RecursionError) as exc:
        raise SignerSocketError(f"atrib: {label} request is not JSON: {exc}") from exc
    deadline = time.monotonic() + timeout_ms / 1000
    received = bytearray()
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(timeout_ms / 1000)
            conn.connect(socket_path)
            conn.sendall(data)
            while b"\n" not in received:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                conn.settimeout(remaining)
                chunk = conn.recv(4096)
                if not chunk:
                    raise SignerSocketError(
                        f"atrib: {label} closed the connection without answering"
                    )
                received.extend(chunk)
                if len(received) > MAX_RESPONSE_BYTES:
                    raise SignerSocketError(f"atrib: {label} response too large")
    except (TimeoutError, socket.timeout) as exc:
        raise SignerSocketError(f"atrib: {label} timed out after {timeout_ms:g}ms") from exc
    except OSError as exc:
        raise SignerSocketError(f"atrib: {label} socket: {exc}") from exc
    try:
        parsed = parse_json(bytes(received[: received.index(b"\n")]))
    except ValueError as exc:
        raise SignerSocketError(f"atrib: {label} response is not JSON") from exc
    if not is_record(parsed) or not same(parsed.get("v"), 1):
        raise SignerSocketError(f"atrib: {label} response is not a v1 object")
    return parsed
