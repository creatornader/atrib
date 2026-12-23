# SPDX-License-Identifier: Apache-2.0
"""The part of the WHATWG URL parser that evidence locators need (§1.12).

``isEvidenceLocator`` in ``packages/mcp/src/evidence-body.ts`` leans on
``new URL(value, 'https://atrib.invalid/')``: it needs to know whether the
parse fails, whether the URL carries credentials, and the names in its query
and fragment. ``urllib.parse`` accepts input a WHATWG parser rejects (bad
ports, malformed IPv6), so this follows the standard's states instead.

The standard library has no UTS #46 tables, so internationalized hosts get an
approximate check: a few that a browser rejects are accepted here.
"""

from __future__ import annotations

import ipaddress
import re
import unicodedata
from dataclasses import dataclass
from urllib.parse import unquote_plus, unquote_to_bytes

_SCHEME_RE = re.compile(r"([A-Za-z][A-Za-z0-9+.\-]*):")
_SPECIAL_SCHEMES = frozenset(("http", "https", "ws", "wss", "ftp", "file"))
_EDGE_STRIP = "".join(chr(code) for code in range(0x21))
_FORBIDDEN_HOST = frozenset("\0\t\n\r #/:<>?@[\\]^|")
_FORBIDDEN_DOMAIN = _FORBIDDEN_HOST | {chr(code) for code in range(0x20)} | {"%", "\x7f"}
_LABEL_DOTS_RE = re.compile("[\u3002\uff0e\uff61]")
_DRIVE_LETTER_RE = re.compile(r"[A-Za-z][:|]")


@dataclass(frozen=True)
class UrlParts:
    has_credentials: bool
    query: str
    fragment: str


def parse_url_parts(value: str) -> UrlParts | None:
    """Parse ``value`` against an ``https`` base. ``None`` means the parse fails."""
    # A URL is a USVString: lone surrogates become U+FFFD before parsing.
    text = re.sub("[\ud800-\udfff]", "\ufffd", value).strip(_EDGE_STRIP)
    text = re.sub(r"[\t\n\r]", "", text)
    text, _, fragment = text.partition("#")
    text, _, query = text.partition("?")

    match = _SCHEME_RE.match(text)
    scheme = match.group(1).lower() if match else "https"
    rest = text[match.end() :] if match else text
    special = scheme in _SPECIAL_SCHEMES
    slashes = "/\\" if special else "/"
    authority: str | None = None
    if scheme == "file":
        if len(rest) >= 2 and rest[0] in slashes and rest[1] in slashes:
            host = re.split(r"[/\\]", rest[2:], maxsplit=1)[0]
            is_drive = _DRIVE_LETTER_RE.fullmatch(host) is not None
            if host and not is_drive and not _valid_special_host(host):
                return None
    elif special and scheme != "https":
        authority = rest.lstrip(slashes)
    elif special:
        # The base's own scheme, or none: relative unless two slashes follow.
        if len(rest) >= 2 and rest[0] in slashes and rest[1] in slashes:
            authority = rest.lstrip(slashes)
    elif rest.startswith("//"):
        authority = rest[2:]

    has_credentials = False
    if authority is not None:
        authority = re.split(r"[/\\]" if special else "/", authority, maxsplit=1)[0]
        userinfo, at_sign, host_port = authority.rpartition("@")
        if at_sign and not host_port:
            return None
        has_credentials = userinfo not in ("", ":")
        if not _valid_host_port(host_port, special=special):
            return None
    return UrlParts(has_credentials=has_credentials, query=query, fragment=fragment)


def form_keys(query: str) -> list[str]:
    """Names in an ``application/x-www-form-urlencoded`` string."""
    return [unquote_plus(part.partition("=")[0]) for part in query.split("&") if part]


def _valid_host_port(host_port: str, *, special: bool) -> bool:
    match = re.fullmatch(r"((?:\[[^\]]*\]?|[^:\[])*)(?::(.*))?", host_port, re.DOTALL)
    if match is None:
        return False
    host, port = match.group(1), match.group(2)
    if port is not None:
        if re.fullmatch(r"[0-9]*", port) is None or len(port.lstrip("0")) > 5:
            return False
        if int(port or "0") > 65535:
            return False
    if not host:
        return port is None and not special
    if special:
        return _valid_special_host(host)
    if host.startswith("["):
        return _valid_ipv6(host)
    return not any(char in _FORBIDDEN_HOST for char in host)


def _valid_ipv6(host: str) -> bool:
    if not host.endswith("]") or re.fullmatch(r"[0-9A-Fa-f:.]+", host[1:-1]) is None:
        return False
    try:
        ipaddress.IPv6Address(host[1:-1])
        return True
    except ValueError:
        return False


def _valid_special_host(host: str) -> bool:
    if host.startswith("["):
        return _valid_ipv6(host)
    domain = unquote_to_bytes(host).decode("utf-8", "replace")
    if not domain.isascii():
        domain = _LABEL_DOTS_RE.sub(".", unicodedata.normalize("NFKC", domain))
        domain = re.sub("[\u00ad\u200b\u2060\ufeff\ufe00-\ufe0f]", "", domain)
        if any(_never_in_domain(char) for char in domain):
            return False
    domain = domain.lower()
    if not domain or any(char in _FORBIDDEN_DOMAIN for char in domain):
        return False
    labels = domain.split(".")
    if not all(_valid_punycode(label) for label in labels if label.startswith("xn--")):
        return False
    if labels[-1] == "" and len(labels) > 1:
        labels.pop()
    if re.fullmatch(r"[0-9]+|0x[0-9a-f]*", labels[-1]) is None:
        return True
    return _valid_ipv4(labels)


def _never_in_domain(char: str) -> bool:
    """Controls, separators, surrogates, private use and unassigned characters."""
    return char == "\ufffd" or unicodedata.category(char)[0] in "CZ"


def _valid_punycode(label: str) -> bool:
    if not label.isascii():
        return False
    try:
        decoded = label[4:].encode("ascii").decode("punycode")
        encoded = decoded.encode("punycode").decode("ascii")
    except (UnicodeError, ValueError, OverflowError):
        return False
    return (
        not decoded.isascii()
        and encoded == label[4:]
        and unicodedata.normalize("NFKC", decoded).lower() == decoded
        and not any(_never_in_domain(char) for char in decoded)
        and unicodedata.category(decoded[0])[0] != "M"
    )


def _valid_ipv4(parts: list[str]) -> bool:
    if len(parts) > 4:
        return False
    numbers: list[int] = []
    for part in parts:
        if re.fullmatch(r"0x[0-9a-f]*", part):
            digits, base = part[2:] or "0", 16
        elif re.fullmatch(r"0[0-7]+", part):
            digits, base = part, 8
        elif re.fullmatch(r"0|[1-9][0-9]*", part):
            digits, base = part, 10
        else:
            return False
        if len(digits.lstrip("0")) > 11:
            return False
        numbers.append(int(digits, base))
    return all(number <= 255 for number in numbers[:-1]) and numbers[-1] < 256 ** (
        5 - len(numbers)
    )
