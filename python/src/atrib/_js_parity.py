# SPDX-License-Identifier: Apache-2.0
"""Small helpers that keep verifiers ported from TypeScript on the same
verdict as the reference for hostile input.

JSON read by Python differs from JSON read by JavaScript in ways a verifier
can observe: ``True == 1``, ``None`` stands for both null and absent,
``json.loads`` accepts NaN and unbounded integers, and ``base64`` skips
characters outside its alphabet. Each helper closes one of those gaps.
"""

from __future__ import annotations

import base64
import json
import math
import re
from typing import Final

from typing_extensions import TypeGuard

from .canon import jcs
from .encoding import base64url_encode

MAX_SAFE_INTEGER = 2**53 - 1


class _Missing:
    """JavaScript ``undefined``: a member that is absent, as opposed to null."""

    def __repr__(self) -> str:
        return "MISSING"


MISSING: Final = _Missing()

_B64U_RE = re.compile(r"[A-Za-z0-9_-]*")
_DECIMAL_RE = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")


def is_record(value: object) -> TypeGuard[dict[str, object]]:
    """A JSON object: not null, not an array."""
    return isinstance(value, dict)


def member(value: object, name: str) -> object:
    """``value.name`` in JavaScript: MISSING when absent, a TypeError on null."""
    if value is None or value is MISSING:
        raise TypeError(f"cannot read member {name!r} of null")
    if is_record(value):
        return value.get(name, MISSING)
    return MISSING


def is_number(value: object) -> TypeGuard[int | float]:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def is_safe_integer(value: object) -> TypeGuard[int | float]:
    """``Number.isSafeInteger``: integral floats count, booleans do not."""
    if not is_number(value):
        return False
    if isinstance(value, float) and not value.is_integer():
        return False
    return abs(value) <= MAX_SAFE_INTEGER


def same(a: object, b: object) -> bool:
    """``a === b``: no coercion between booleans and numbers, and objects
    only by identity."""
    if a is b:
        return not (isinstance(a, float) and math.isnan(a))
    if is_number(a) and is_number(b):
        return a == b
    return isinstance(a, str) and isinstance(b, str) and a == b


def truthy(value: object) -> bool:
    """JavaScript truthiness: empty objects and arrays are truthy."""
    if isinstance(value, (dict, list, tuple)):
        return True
    if isinstance(value, float) and math.isnan(value):
        return False
    return value is not MISSING and bool(value)


def includes(container: object, item: object) -> bool:
    """``container.includes(item)`` for an array or string; TypeError otherwise."""
    if isinstance(container, (list, tuple)):
        return any(same(entry, item) for entry in container)
    if isinstance(container, str):
        return isinstance(item, str) and item in container
    raise TypeError("value has no includes()")


def _to_string(value: object) -> str:
    """``String(value)`` for a member of a JSON array."""
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        number = to_number(value)
        return jcs(number).decode() if math.isfinite(number) else str(number)
    if isinstance(value, str):
        return value
    return str(_to_primitive(value))


def _to_primitive(value: object) -> object:
    """What JavaScript compares in place of ``value``: an array becomes its
    joined members, and an object a fixed string."""
    if isinstance(value, (list, tuple)):
        return ",".join(_to_string(item) for item in value)
    return "[object Object]" if is_record(value) else value


def to_number(value: object) -> float:
    """``Number(value)`` for JSON scalars; NaN for everything else."""
    if value is None:
        return 0.0
    if isinstance(value, (bool, int, float)):
        try:
            return float(value)
        except OverflowError:
            return math.inf if value > 0 else -math.inf
    if isinstance(value, str):
        text = value.strip()
        if text == "":
            return 0.0
        if _DECIMAL_RE.fullmatch(text):
            return float(text)
    return math.nan


def _utf16(value: str) -> bytes:
    return value.encode("utf-16-be", "surrogatepass")


def less(a: object, b: object) -> bool:
    """``a < b`` with JavaScript's coercion; False when either is not a number."""
    a, b = _to_primitive(a), _to_primitive(b)
    if isinstance(a, str) and isinstance(b, str):
        return _utf16(a) < _utf16(b)
    return to_number(a) < to_number(b)


def less_equal(a: object, b: object) -> bool:
    """``a <= b`` with JavaScript's coercion; False when either is not a number."""
    a, b = _to_primitive(a), _to_primitive(b)
    if isinstance(a, str) and isinstance(b, str):
        return _utf16(a) <= _utf16(b)
    return to_number(a) <= to_number(b)


def decode_base64url(value: str) -> bytes:
    """``base64urlDecode``: rejects characters outside the alphabet and
    impossible lengths, ignores trailing bits. Raises ValueError."""
    if _B64U_RE.fullmatch(value) is None or len(value) % 4 == 1:
        raise ValueError("atrib: invalid base64url input")
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def canonical_base64url(value: object) -> bytes | None:
    """Bytes of an unpadded base64url string that re-encodes to itself, or None."""
    if not isinstance(value, str):
        return None
    try:
        data = decode_base64url(value)
    except ValueError:
        return None
    return data if base64url_encode(data) == value else None


def _parse_int(text: str) -> int | float:
    # JavaScript numbers are doubles. The length test also keeps int() away
    # from digit strings past Python's conversion limit.
    if len(text) <= 17:
        number = int(text)
        if abs(number) <= MAX_SAFE_INTEGER:
            return number
    return float(text)


def _reject_constant(text: str) -> object:
    raise ValueError(f"{text} is not JSON")


def _unique_members(pairs: list[tuple[str, object]]) -> dict[str, object]:
    out = dict(pairs)
    if len(out) != len(pairs):
        raise ValueError("an object names a member twice")
    return out


def parse_json(data: bytes, *, unique_members: bool = False) -> object:
    """``JSON.parse`` over fatal UTF-8. A byte order mark is not JSON. Raises
    ValueError, also for nesting past Python's recursion limit."""
    try:
        parsed: object = json.loads(
            data.decode("utf-8"),
            parse_int=_parse_int,
            parse_constant=_reject_constant,
            object_pairs_hook=_unique_members if unique_members else None,
        )
    except RecursionError as exc:
        raise ValueError("JSON is nested too deeply") from exc
    return parsed


def canonical_bytes(value: object) -> bytes | None:
    """JCS bytes, or None where the reference canonicalizer would throw."""
    try:
        return jcs(value)
    except (ValueError, TypeError, OverflowError, RecursionError):
        return None
