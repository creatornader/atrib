# SPDX-License-Identifier: Apache-2.0
"""Person and machine statements (§1.13, D193, D194, D195).

Python port of the statement half of ``packages/verify/src/person-machine.ts``;
:mod:`atrib.person_walk` holds the walks that read a set of statements.

A person key certifies machine keys through machine statements that the
machine key co-signs. Every statement is a JWS (RFC 7515) in the General JSON
Serialization: the payload is the JCS form of the claims, keys inside the
claims are JWKs, and each signature entry names its signer by RFC 7638
thumbprint. Entries come in a fixed role order per statement type.

Approval keys (D195) are P-256 keys that never leave their device. A Secure
Enclave key signs an ``ES256`` entry. A passkey signs a WebAuthn assertion
whose challenge is the tagged statement challenge.

This module decodes, signs, hashes and checks one statement at a time, and
holds the §1.13.6 join code. It never fetches, and nothing here alters record
validity.
"""

from __future__ import annotations

import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ec import (
    ECDSA,
    SECP256R1,
    EllipticCurvePublicNumbers,
)
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.hashes import SHA256
from typing_extensions import NotRequired, TypedDict, TypeGuard

from ._ed25519 import ed25519_ok
from ._js_parity import (
    MISSING,
    canonical_base64url,
    canonical_bytes,
    is_number,
    is_record,
    is_safe_integer,
    less,
    member,
    parse_json,
    same,
)
from .canon import jcs
from .encoding import base64url_encode, hex_encode
from .hashes import sha256
from .signing import get_public_key

PERSON_STATEMENT_TYPE = "atrib/person-statement/v1"
PERSON_ROTATION_TYPE = "atrib/person-rotation/v1"
MACHINE_STATEMENT_TYPE = "atrib/machine-statement/v1"
MACHINE_REVOCATION_TYPE = "atrib/machine-revocation/v1"
APPROVAL_KEY_STATEMENT_TYPE = "atrib/approval-key-statement/v1"
APPROVAL_KEY_REVOCATION_TYPE = "atrib/approval-key-revocation/v1"
PERSON_FREEZE_TYPE = "atrib/person-freeze/v1"
PERSON_UNFREEZE_TYPE = "atrib/person-unfreeze/v1"

#: The JWS ``typ`` header value each statement type carries (§1.13.1).
STATEMENT_TYP: Mapping[str, str] = {
    PERSON_STATEMENT_TYPE: "atrib-person-statement+json",
    PERSON_ROTATION_TYPE: "atrib-person-rotation+json",
    MACHINE_STATEMENT_TYPE: "atrib-machine-statement+json",
    MACHINE_REVOCATION_TYPE: "atrib-machine-revocation+json",
    APPROVAL_KEY_STATEMENT_TYPE: "atrib-approval-key-statement+json",
    APPROVAL_KEY_REVOCATION_TYPE: "atrib-approval-key-revocation+json",
    PERSON_FREEZE_TYPE: "atrib-person-freeze+json",
    PERSON_UNFREEZE_TYPE: "atrib-person-unfreeze+json",
}

#: The RFC 9864 fully specified JOSE algorithm identifier.
STATEMENT_ALG = "Ed25519"
#: The RFC 7518 algorithm identifier for an approval key's JWS entry.
APPROVAL_ALG = "ES256"
#: The domain tag that starts every statement challenge (§1.13.1 Assertions).
STATEMENT_CHALLENGE_TAG = "atrib-statement-assertion/v1"


class Ed25519Jwk(TypedDict):
    """An Ed25519 public key as a JWK (RFC 8037), with no other members."""

    crv: str
    kty: str
    x: str


class P256Jwk(TypedDict):
    """A P-256 approval key as a JWK (RFC 7518 §6.2), with no other members."""

    crv: str
    kty: str
    x: str
    y: str


class StatementAssertion(TypedDict):
    """A WebAuthn assertion by a passkey approval key. The byte fields are the
    base64url of the bytes the authenticator returned."""

    authenticator_data: str
    client_data_json: str
    kid: str
    signature: str


class StatementSignature(TypedDict):
    """One entry of a JWS General JSON Serialization ``signatures`` array."""

    protected: str
    signature: str


class Statement(TypedDict):
    """A statement: a JWS in the General JSON Serialization."""

    assertions: NotRequired[list[StatementAssertion]]
    payload: str
    signatures: list[StatementSignature]


class PersonStatementClaims(TypedDict):
    counter: int
    person_key: Ed25519Jwk
    prev: NotRequired[str]
    recovery_key: Ed25519Jwk
    statement_type: str


class PersonRotationClaims(TypedDict):
    counter: int
    person_key: Ed25519Jwk
    prev: str
    statement_type: str
    successor_key: Ed25519Jwk
    successor_recovery_key: Ed25519Jwk


class MachineStatementClaims(TypedDict):
    """``exp`` and ``nbf`` are NumericDates: seconds since the epoch."""

    counter: int
    exp: int
    machine_key: Ed25519Jwk
    machine_name: str
    nbf: NotRequired[int]
    person_key: Ed25519Jwk
    scope: NotRequired[Mapping[str, object]]
    statement_type: str


class MachineRevocationClaims(TypedDict):
    counter: int
    machine_key: Ed25519Jwk
    machine_statement_hash: str
    person_key: Ed25519Jwk
    revocation_reason: str
    signer_key: NotRequired[P256Jwk]
    signer_statement_hash: NotRequired[str]
    statement_type: str


class ApprovalKeyStatementClaims(TypedDict):
    approval_key: P256Jwk
    approval_kind: str
    approval_name: NotRequired[str]
    counter: int
    may_approve: NotRequired[list[str]]
    origins: NotRequired[list[str]]
    person_key: Ed25519Jwk
    recovery_key: Ed25519Jwk
    rp_id: NotRequired[str]
    statement_type: str


class ApprovalKeyRevocationClaims(TypedDict):
    approval_key: P256Jwk
    approval_key_statement_hash: str
    counter: int
    person_key: Ed25519Jwk
    revocation_reason: str
    signer_key: NotRequired[P256Jwk]
    signer_statement_hash: NotRequired[str]
    statement_type: str


class PersonFreezeClaims(TypedDict):
    counter: int
    person_key: Ed25519Jwk
    signer_key: NotRequired[P256Jwk]
    signer_statement_hash: NotRequired[str]
    statement_type: str


class PersonUnfreezeClaims(TypedDict):
    counter: int
    freeze_hash: str
    person_key: Ed25519Jwk
    recovery_key: Ed25519Jwk
    statement_type: str


class JoinRequest(TypedDict):
    """A joining machine's request (§1.13.6). ``exp`` and ``nbf`` are seconds."""

    exp: NotRequired[int]
    machine_key: Ed25519Jwk
    machine_name: str
    nbf: NotRequired[int]
    person_key: Ed25519Jwk
    scope: NotRequired[Mapping[str, object]]


# Signer roles in the fixed order of their arrays (§1.13.1). ``recovery`` is
# the recovery key a genesis names, and otherwise the one in force at
# ``prev``, which only the walk knows. ``recovery_key`` is the one an
# approval-key statement or unfreeze names. ``signer`` is ``signer_key`` when
# present and ``person_key`` otherwise.
_ROLES: Mapping[str, tuple[str, ...]] = {
    PERSON_STATEMENT_TYPE: ("person_key", "recovery"),
    PERSON_ROTATION_TYPE: (
        "person_key",
        "recovery",
        "successor_key",
        "successor_recovery_key",
    ),
    MACHINE_STATEMENT_TYPE: ("person_key", "machine_key"),
    MACHINE_REVOCATION_TYPE: ("signer",),
    APPROVAL_KEY_STATEMENT_TYPE: ("person_key", "recovery_key", "approval_key"),
    APPROVAL_KEY_REVOCATION_TYPE: ("signer",),
    PERSON_FREEZE_TYPE: ("signer",),
    PERSON_UNFREEZE_TYPE: ("person_key", "recovery_key"),
}

_ROLE_ERROR: Mapping[str, str] = {
    "person_key": "signature_invalid",
    "machine_key": "machine_signature_invalid",
    "recovery": "recovery_signature_invalid",
    "successor_key": "successor_signature_invalid",
    "successor_recovery_key": "successor_signature_invalid",
    "recovery_key": "recovery_signature_invalid",
    "approval_key": "approval_signature_invalid",
    "signer": "signature_invalid",
}

_SIGNER_FIELDS = frozenset({"signer_key", "signer_statement_hash"})

# (required, optional) claims per statement type.
_FIELDS: Mapping[str, tuple[frozenset[str], frozenset[str]]] = {
    PERSON_STATEMENT_TYPE: (
        frozenset({"counter", "person_key", "recovery_key", "statement_type"}),
        frozenset({"prev"}),
    ),
    PERSON_ROTATION_TYPE: (
        frozenset(
            {
                "counter",
                "person_key",
                "prev",
                "statement_type",
                "successor_key",
                "successor_recovery_key",
            }
        ),
        frozenset(),
    ),
    MACHINE_STATEMENT_TYPE: (
        frozenset(
            {"counter", "exp", "machine_key", "machine_name", "person_key", "statement_type"}
        ),
        frozenset({"nbf", "scope"}),
    ),
    MACHINE_REVOCATION_TYPE: (
        frozenset(
            {
                "counter",
                "machine_key",
                "machine_statement_hash",
                "person_key",
                "revocation_reason",
                "statement_type",
            }
        ),
        _SIGNER_FIELDS,
    ),
    APPROVAL_KEY_STATEMENT_TYPE: (
        frozenset(
            {
                "approval_key",
                "approval_kind",
                "counter",
                "person_key",
                "recovery_key",
                "statement_type",
            }
        ),
        frozenset({"approval_name", "may_approve", "origins", "rp_id"}),
    ),
    APPROVAL_KEY_REVOCATION_TYPE: (
        frozenset(
            {
                "approval_key",
                "approval_key_statement_hash",
                "counter",
                "person_key",
                "revocation_reason",
                "statement_type",
            }
        ),
        _SIGNER_FIELDS,
    ),
    PERSON_FREEZE_TYPE: (
        frozenset({"counter", "person_key", "statement_type"}),
        _SIGNER_FIELDS,
    ),
    PERSON_UNFREEZE_TYPE: (
        frozenset({"counter", "freeze_hash", "person_key", "recovery_key", "statement_type"}),
        frozenset(),
    ),
}

_KEY_FIELDS = (
    "machine_key",
    "person_key",
    "recovery_key",
    "successor_key",
    "successor_recovery_key",
)
# Fields that hold a P-256 approval key, compared by thumbprint.
_P256_KEY_FIELDS = ("approval_key", "signer_key")
_HASH_FIELDS = (
    "prev",
    "machine_statement_hash",
    "approval_key_statement_hash",
    "freeze_hash",
    "signer_statement_hash",
)
_APPROVAL_KINDS = ("secure-enclave", "passkey")
_REVOCATION_REASONS = ("retirement", "compromise")

# Used with fullmatch: Python's ``$`` also matches before a trailing newline.
_MACHINE_NAME_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,31}")
_LABEL_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
_ORIGIN_RE = re.compile(r"https://([^:]*)(?::([1-9][0-9]{0,4}))?")
_HASH_RE = re.compile(r"sha256:[0-9a-f]{64}")
_DIGITS_RE = re.compile(r"[0-9]+")

# P-256 (SEC 2, FIPS 186-4): y^2 = x^3 - 3x + b over the field of order p.
_P256_P = 0xFFFFFFFF00000001000000000000000000000000FFFFFFFFFFFFFFFFFFFFFFFF
_P256_B = 0x5AC635D8AA3A93E7B3EBBD55769886BC651D06B0CC53B0F63BCE3C3E27D2604B


def _is_host_name(value: object) -> TypeGuard[str]:
    """§1.13.8: at most 253 characters of dot-separated labels, the last not
    all digits, so no IPv4 address is one."""
    if not isinstance(value, str) or not 0 < len(value) <= 253:
        return False
    labels = value.split(".")
    return all(_LABEL_RE.fullmatch(label) for label in labels) and not _DIGITS_RE.fullmatch(
        labels[-1]
    )


def _is_origin(value: object) -> bool:
    """§1.13.8: the form browsers serialize, ``https://``, a host name and an
    optional port that is never the default 443. No path, not even ``/``."""
    if not isinstance(value, str):
        return False
    match = _ORIGIN_RE.fullmatch(value)
    if match is None or not _is_host_name(match.group(1)):
        return False
    if match.group(2) is None:
        return True
    port = int(match.group(2))
    return port <= 65535 and port != 443


def _is_key_x(value: object) -> TypeGuard[str]:
    data = canonical_base64url(value)
    return data is not None and len(data) == 32


def is_ed25519_jwk(value: object) -> TypeGuard[Ed25519Jwk]:
    """An Ed25519 JWK with exactly ``crv``, ``kty`` and a canonical 32-byte ``x``."""
    return (
        is_record(value)
        and set(value) == {"crv", "kty", "x"}
        and value["crv"] == "Ed25519"
        and value["kty"] == "OKP"
        and _is_key_x(value["x"])
    )


def _is_p256_jwk(value: object) -> TypeGuard[P256Jwk]:
    """A P-256 JWK with exactly ``crv``, ``kty``, ``x`` and ``y``, naming a
    point on the curve."""
    if (
        not is_record(value)
        or set(value) != {"crv", "kty", "x", "y"}
        or value["crv"] != "P-256"
        or value["kty"] != "EC"
    ):
        return False
    x_bytes = canonical_base64url(value["x"])
    y_bytes = canonical_base64url(value["y"])
    if x_bytes is None or y_bytes is None or len(x_bytes) != 32 or len(y_bytes) != 32:
        return False
    x = int.from_bytes(x_bytes, "big")
    y = int.from_bytes(y_bytes, "big")
    if x >= _P256_P or y >= _P256_P:
        return False
    return (y * y - (x * x * x - 3 * x + _P256_B)) % _P256_P == 0


def ed25519_jwk(x: str) -> Ed25519Jwk:
    """The Ed25519 JWK for a §1.4.1 base64url public key."""
    return {"crv": "Ed25519", "kty": "OKP", "x": x}


def jwk_thumbprint(x: str) -> str:
    """RFC 7638 thumbprint (SHA-256, base64url) of an Ed25519 key given by its ``x``."""
    return base64url_encode(sha256(f'{{"crv":"Ed25519","kty":"OKP","x":"{x}"}}'.encode()))


def p256_thumbprint(key: P256Jwk) -> str:
    """RFC 7638 thumbprint (SHA-256, base64url) of a P-256 approval key."""
    text = f'{{"crv":"P-256","kty":"EC","x":"{key["x"]}","y":"{key["y"]}"}}'
    return base64url_encode(sha256(text.encode()))


def is_numeric_date(value: object) -> TypeGuard[int | float]:
    """Non-negative integer seconds whose value in milliseconds is a safe integer."""
    return is_safe_integer(value) and value >= 0 and is_safe_integer(value * 1000)


@dataclass
class _Entry:
    protected: str
    header: dict[str, object] | None
    signature: str


@dataclass
class DecodedStatement:
    """A statement taken apart, leniently. ``statement_errors`` judges it."""

    # The envelope has exactly its members, each well formed.
    envelope_ok: bool = False
    payload: str | None = None
    # Exact payload bytes, or None when not canonical base64url.
    payload_bytes: bytes | None = None
    claims: dict[str, object] | None = None
    entries: list[_Entry] = field(default_factory=list)
    assertions: list[StatementAssertion] = field(default_factory=list)


def _parse_header(protected: str) -> dict[str, object] | None:
    """The protected header, only when its bytes are the JCS form of its
    members: a repeated member or another spelling is malformed."""
    data = canonical_base64url(protected)
    if data is None:
        return None
    try:
        parsed = parse_json(data)
    except ValueError:
        return None
    return parsed if is_record(parsed) and canonical_bytes(parsed) == data else None


def _as_assertion(value: object) -> StatementAssertion | None:
    if not is_record(value) or set(value) != {
        "authenticator_data",
        "client_data_json",
        "kid",
        "signature",
    }:
        return None
    auth, client = value["authenticator_data"], value["client_data_json"]
    kid, signature = value["kid"], value["signature"]
    if not (
        isinstance(auth, str)
        and isinstance(client, str)
        and isinstance(kid, str)
        and isinstance(signature, str)
    ):
        return None
    return {
        "authenticator_data": auth,
        "client_data_json": client,
        "kid": kid,
        "signature": signature,
    }


def decode_statement(statement: object) -> DecodedStatement:
    """Take a statement apart without judging it. Never raises."""
    out = DecodedStatement()
    if not is_record(statement):
        return out
    payload = statement.get("payload")
    if isinstance(payload, str):
        out.payload = payload
        out.payload_bytes = canonical_base64url(payload)
        if out.payload_bytes is not None:
            try:
                parsed = parse_json(out.payload_bytes)
            except ValueError:
                parsed = None
            if is_record(parsed):
                out.claims = parsed
    ok = True
    signatures = statement.get("signatures")
    if isinstance(signatures, list):
        for item in signatures:
            protected = item.get("protected") if is_record(item) else None
            signature = item.get("signature") if is_record(item) else None
            if len(item if is_record(item) else ()) != 2 or not (
                isinstance(protected, str) and isinstance(signature, str)
            ):
                ok = False
                continue
            out.entries.append(_Entry(protected, _parse_header(protected), signature))
    else:
        ok = False
    expected = {"payload", "signatures"}
    if "assertions" in statement:
        expected.add("assertions")
        assertions = statement["assertions"]
        if isinstance(assertions, list) and len(assertions) > 0:
            for item in assertions:
                assertion = _as_assertion(item)
                if assertion is None:
                    ok = False
                else:
                    out.assertions.append(assertion)
        else:
            ok = False
    out.envelope_ok = (
        ok
        and set(statement) == expected
        and out.payload is not None
        and len(out.entries) + len(out.assertions) > 0
    )
    return out


def _view_of(claims: dict[str, object] | None) -> dict[str, object]:
    if claims is None:
        return {}
    view = dict(claims)
    # A key not in §1.13.1 form names no key: it becomes None, so a bare
    # string can never match a key the walks compare against.
    for name in _KEY_FIELDS:
        if name in view:
            key = view[name]
            view[name] = key["x"] if is_ed25519_jwk(key) else None
    for name in _P256_KEY_FIELDS:
        if name in view:
            key = view[name]
            view[name] = p256_thumbprint(key) if _is_p256_jwk(key) else None
    for name, ms_name in (("nbf", "not_before"), ("exp", "not_after")):
        view.pop(name, None)
        if name in claims:
            seconds = claims[name]
            view[ms_name] = seconds * 1000 if is_numeric_date(seconds) else seconds
    return view


def statement_view(statement: object) -> dict[str, object]:
    """The claims with each Ed25519 JWK replaced by its ``x`` (the form
    records use), each approval key by its thumbprint, and ``nbf`` / ``exp``
    in milliseconds as ``not_before`` / ``not_after``. Lenient: an undecodable
    statement gives ``{}``. Validity is ``statement_errors``'s job."""
    return _view_of(decode_statement(statement).claims)


def _payload_bytes(statement: object) -> bytes:
    data = decode_statement(statement).payload_bytes
    if data is None:
        raise ValueError("atrib: statement payload is not canonical base64url")
    return data


def statement_hash(statement: object) -> str:
    """§1.13.1: ``"sha256:" + hex(SHA-256(payload bytes))``. The hash names
    the claims, not one set of signatures over them. Raises ValueError when
    the payload is not canonical base64url."""
    return f"sha256:{hex_encode(sha256(_payload_bytes(statement)))}"


def _challenge_of(payload_bytes: bytes) -> str:
    return base64url_encode(sha256(STATEMENT_CHALLENGE_TAG.encode() + b"\x00" + payload_bytes))


def statement_challenge(statement: object) -> str:
    """The WebAuthn challenge a passkey signs for a statement (§1.13.1). Its
    tag keeps those bytes from ever being another format's challenge. Raises
    ValueError when the payload is not canonical base64url."""
    return _challenge_of(_payload_bytes(statement))


def statement_header(x: str, statement_type: str) -> str:
    """The protected header an Ed25519 signer ``x`` writes on a statement type."""
    return base64url_encode(
        jcs(
            {
                "alg": STATEMENT_ALG,
                "kid": jwk_thumbprint(x),
                "typ": STATEMENT_TYP[statement_type],
            }
        )
    )


def sign_statement(claims: Mapping[str, object], seeds: Sequence[bytes]) -> Statement:
    """Build a signed statement (§1.13.1).

    ``seeds`` are the 32-byte Ed25519 seeds of the signers in the statement
    type's role order: person then recovery key for a person statement;
    person, recovery key in force, successor and successor recovery key for a
    rotation; person then machine key for a machine statement; the person key
    for a revocation or freeze without ``signer_key``; person then the named
    ``recovery_key`` for an unfreeze and for an approval-key statement's first
    two entries. An approval key's own entry or assertion is made on its
    device and added by the caller. Raises ValueError on an unknown type or a
    seed that is not 32 bytes."""
    statement_type = claims.get("statement_type")
    if not isinstance(statement_type, str) or statement_type not in STATEMENT_TYP:
        raise ValueError("atrib: unknown statement_type")
    payload = base64url_encode(jcs(dict(claims)))
    signatures: list[StatementSignature] = []
    for seed in seeds:
        protected = statement_header(base64url_encode(get_public_key(seed)), statement_type)
        key = Ed25519PrivateKey.from_private_bytes(seed)
        signature = base64url_encode(key.sign(f"{protected}.{payload}".encode("ascii")))
        signatures.append({"protected": protected, "signature": signature})
    return {"payload": payload, "signatures": signatures}


def _entry_bytes(d: DecodedStatement, index: int, kid: str) -> tuple[bytes, bytes] | None:
    """(signature, signing input) of the JWS entry at ``index`` when it names
    ``kid`` and carries 64 canonical bytes."""
    if index >= len(d.entries) or d.payload_bytes is None:
        return None
    entry = d.entries[index]
    if entry.header is None or entry.header.get("kid") != kid:
        return None
    signature = canonical_base64url(entry.signature)
    if signature is None or len(signature) != 64:
        return None
    return signature, f"{entry.protected}.{d.payload}".encode("ascii")


def entry_verifies(d: DecodedStatement, index: int, x: object) -> bool:
    """Whether the signature entry at ``index`` is by the Ed25519 key ``x``."""
    if not _is_key_x(x):
        return False
    parts = _entry_bytes(d, index, jwk_thumbprint(x))
    public_key = canonical_base64url(x)
    if parts is None or public_key is None:
        return False
    return ed25519_ok(parts[0], parts[1], public_key)


def _es256_verify(key: P256Jwk, signature: bytes, data: bytes) -> bool:
    """ECDSA P-256 with SHA-256, ``signature`` the 64-byte ``R || S``. A high
    S is accepted: neither WebAuthn nor RFC 7518 requires a low one."""
    x, y = canonical_base64url(key["x"]), canonical_base64url(key["y"])
    if x is None or y is None:
        return False
    der = encode_dss_signature(
        int.from_bytes(signature[:32], "big"), int.from_bytes(signature[32:], "big")
    )
    try:
        EllipticCurvePublicNumbers(
            int.from_bytes(x, "big"), int.from_bytes(y, "big"), SECP256R1()
        ).public_key().verify(der, data, ECDSA(SHA256()))
        return True
    except (InvalidSignature, ValueError):
        return False


def _es256_entry_verifies(d: DecodedStatement, index: int, key: object) -> bool:
    if not _is_p256_jwk(key):
        return False
    parts = _entry_bytes(d, index, p256_thumbprint(key))
    return parts is not None and _es256_verify(key, parts[0], parts[1])


def _der_to_raw(der: bytes) -> bytes | None:
    """A strict DER ``ECDSA-Sig-Value`` (two positive minimal INTEGERs) as
    64-byte ``R || S``, or None."""
    if len(der) < 8 or der[0] != 0x30 or der[1] != len(der) - 2:
        return None
    out = b""
    at = 2
    for _ in range(2):
        if at + 1 >= len(der) or der[at] != 0x02:
            return None
        length = der[at + 1]
        number = der[at + 2 : at + 2 + length]
        if not 1 <= length <= 33 or len(number) != length:
            return None
        # Positive and minimal: no sign bit, and a leading zero only before one.
        if number[0] & 0x80:
            return None
        if number[0] == 0:
            if length == 1 or not number[1] & 0x80:
                return None
            number = number[1:]
        if len(number) > 32:
            return None
        out += number.rjust(32, b"\x00")
        at += 2 + length
    return out if at == len(der) else None


@dataclass(frozen=True)
class RelyingParty:
    """The relying party a passkey assertion must be for."""

    rp_id: str
    origins: tuple[str, ...]


def assertion_verifies(
    d: DecodedStatement, index: int, key: object, rp: RelyingParty | None = None
) -> bool:
    """Whether the assertion at ``index`` is by the approval key (§1.13.1).
    With ``rp``, also checks the relying party ID hash and the origin; without
    it, checks the rest, and the walk completes the check once it knows the
    key's statement. The signature counter and backup flags are not checked."""
    if index >= len(d.assertions) or d.payload_bytes is None or not _is_p256_jwk(key):
        return False
    assertion = d.assertions[index]
    if assertion["kid"] != p256_thumbprint(key):
        return False
    auth_data = canonical_base64url(assertion["authenticator_data"])
    client_data = canonical_base64url(assertion["client_data_json"])
    der = canonical_base64url(assertion["signature"])
    if auth_data is None or client_data is None or der is None:
        return False
    # rpIdHash (32 bytes), flags (1), signCount (4); UP and UV set.
    if len(auth_data) < 37 or auth_data[32] & 0x05 != 0x05:
        return False
    if rp is not None and auth_data[:32] != sha256(rp.rp_id.encode("utf-8")):
        return False
    try:
        client = parse_json(client_data, unique_members=True)
    except ValueError:
        return False
    if (
        not is_record(client)
        or client.get("type") != "webauthn.get"
        or client.get("challenge") != _challenge_of(d.payload_bytes)
    ):
        return False
    origin = client.get("origin")
    if not isinstance(origin, str) or (rp is not None and origin not in rp.origins):
        return False
    if client.get("crossOrigin", False) is not False or "topOrigin" in client:
        return False
    raw = _der_to_raw(der)
    return raw is not None and _es256_verify(key, raw, auth_data + sha256(client_data))


@dataclass(frozen=True)
class _Slot:
    """Where a role's entry lives."""

    role: str
    kind: str  # 'ed25519' | 'es256' | 'assertion'
    index: int


def _slots_of(
    d: DecodedStatement, claims: Mapping[str, object], roles: Sequence[str]
) -> list[_Slot] | None:
    """The slot of each signer role, or None when the entry counts do not fit.
    An approval key's role is an assertion for a passkey and an ``ES256``
    entry otherwise; a ``signer_key`` signs with whichever the statement
    carries. Every other role is an Ed25519 entry."""
    slots: list[_Slot] = []
    jws = 0
    assertions = 0
    for role in roles:
        kind = "ed25519"
        if role == "approval_key":
            kind = "assertion" if claims.get("approval_kind") == "passkey" else "es256"
        elif role == "signer" and "signer_key" in claims:
            kind = "es256" if d.entries else "assertion"
        if kind == "assertion":
            slots.append(_Slot(role, kind, assertions))
            assertions += 1
        else:
            slots.append(_Slot(role, kind, jws))
            jws += 1
    fits = jws == len(d.entries) and assertions == len(d.assertions)
    return slots if fits else None


def _string_list(value: object) -> list[str] | None:
    """A non-empty array of distinct strings, or None."""
    if not isinstance(value, list) or not value:
        return None
    strings = [entry for entry in value if isinstance(entry, str)]
    if len(strings) != len(value) or len(set(strings)) != len(strings):
        return None
    return strings


def _claims_malformed(statement_type: str, claims: Mapping[str, object]) -> bool:
    """Whether a claim has the wrong shape for its field."""
    required, optional = _FIELDS[statement_type]
    if any(name not in claims for name in required):
        return True
    present = {name: claims[name] for name in required | optional if name in claims}
    if any(name in present and not is_ed25519_jwk(present[name]) for name in _KEY_FIELDS):
        return True
    if any(name in present and not _is_p256_jwk(present[name]) for name in _P256_KEY_FIELDS):
        return True
    for name in _HASH_FIELDS:
        value = present.get(name, "")
        if name in present and not (isinstance(value, str) and _HASH_RE.fullmatch(value)):
            return True
    # signer_statement_hash names the approval-key statement behind
    # signer_key, so each comes only with the other (§1.13.9).
    if ("signer_key" in claims) != ("signer_statement_hash" in claims):
        return True
    if statement_type == MACHINE_STATEMENT_TYPE:
        return (
            not isinstance(claims["machine_name"], str)
            or not is_numeric_date(claims["exp"])
            or ("nbf" in claims and not is_numeric_date(claims["nbf"]))
            or ("scope" in claims and not is_record(claims["scope"]))
        )
    if statement_type in (MACHINE_REVOCATION_TYPE, APPROVAL_KEY_REVOCATION_TYPE):
        return claims["revocation_reason"] not in _REVOCATION_REASONS
    if statement_type == APPROVAL_KEY_STATEMENT_TYPE:
        if claims["approval_kind"] not in _APPROVAL_KINDS:
            return True
        if "approval_name" in claims and not isinstance(claims["approval_name"], str):
            return True
        if "may_approve" in claims:
            may_approve = _string_list(claims["may_approve"])
            if may_approve is None or "" in may_approve:
                return True
        if claims["approval_kind"] != "passkey":
            return "rp_id" in claims or "origins" in claims
        origins = _string_list(claims.get("origins"))
        return (
            not _is_host_name(claims.get("rp_id"))
            or origins is None
            or not all(_is_origin(origin) for origin in origins)
        )
    return False


def _slot_verifies(
    d: DecodedStatement, slot: _Slot, claims: Mapping[str, object], view: Mapping[str, object]
) -> bool:
    if slot.role == "approval_key":
        if slot.kind != "assertion":
            return _es256_entry_verifies(d, slot.index, claims["approval_key"])
        return assertion_verifies(d, slot.index, claims["approval_key"], relying_party(claims))
    if slot.role == "signer":
        if slot.kind == "assertion":
            return assertion_verifies(d, slot.index, claims["signer_key"])
        if slot.kind == "es256":
            return _es256_entry_verifies(d, slot.index, claims["signer_key"])
        return entry_verifies(d, slot.index, view["person_key"])
    name = "recovery_key" if slot.role == "recovery" else slot.role
    return entry_verifies(d, slot.index, view[name])


def relying_party(claims: Mapping[str, object]) -> RelyingParty | None:
    """The relying party a well-formed passkey approval-key statement names."""
    rp_id = claims.get("rp_id")
    origins = claims.get("origins")
    if not isinstance(rp_id, str) or not isinstance(origins, list):
        return None
    return RelyingParty(rp_id, tuple(o for o in origins if isinstance(o, str)))


def sorted_unique(codes: Iterable[str]) -> list[str]:
    return sorted(set(codes))


def statement_errors(statement: object) -> list[str]:
    """Standalone validity errors for one statement (empty = valid).

    Checks the JWS envelope and headers, the claims' type, field set and
    shapes, that keys differ where they must, counters, names, windows, and
    every signature whose key the statement itself names. What depends on
    other statements is checked by the walks: a later person statement's or
    rotation's recovery signature, whether a named recovery key is the current
    one, an off-log revocation's reference, and the relying party of a
    ``signer_key`` assertion. Never raises."""
    d = decode_statement(statement)
    if not d.envelope_ok:
        return ["statement_malformed"]
    header_types: set[str] = set()
    for entry in d.entries:
        header = entry.header
        if header is None or set(header) != {"alg", "kid", "typ"}:
            return ["statement_malformed"]
        typ = header["typ"]
        if (
            header["alg"] not in (STATEMENT_ALG, APPROVAL_ALG)
            or not isinstance(header["kid"], str)
            or not isinstance(typ, str)
        ):
            return ["statement_malformed"]
        header_types.add(typ)
    claims = d.claims
    # The payload bytes must be the JCS form of the claims they decode to.
    if claims is None or canonical_bytes(claims) != d.payload_bytes:
        return ["statement_malformed"]

    statement_type = claims.get("statement_type")
    if not isinstance(statement_type, str) or statement_type not in _FIELDS:
        return ["statement_type_unknown"]
    errors: list[str] = []
    required, optional = _FIELDS[statement_type]
    if not claims.keys() <= required | optional:
        errors.append("unknown_field")
    # typ is one value in every entry, the one statement_type maps to; a
    # statement of assertions only has no protected header to check.
    roles = _ROLES[statement_type]
    if (
        not header_types <= {STATEMENT_TYP[statement_type]}
        or len(d.entries) + len(d.assertions) != len(roles)
        or _claims_malformed(statement_type, claims)
    ):
        return sorted_unique([*errors, "statement_malformed"])
    # Each role's entry is in the array its key type requires, with the
    # matching alg.
    slots = _slots_of(d, claims, roles)
    if slots is None:
        return sorted_unique([*errors, "statement_malformed"])
    for slot in slots:
        if slot.kind == "assertion":
            continue
        slot_header = d.entries[slot.index].header
        alg = APPROVAL_ALG if slot.kind == "es256" else STATEMENT_ALG
        if slot_header is None or slot_header["alg"] != alg:
            return sorted_unique([*errors, "statement_malformed"])

    genesis = statement_type == PERSON_STATEMENT_TYPE and "prev" not in claims
    counter = claims["counter"]
    if not is_safe_integer(counter) or counter < 0 or (genesis and counter != 0):
        errors.append("counter_invalid")

    view = _view_of(claims)
    for slot in slots:
        if slot.role == "recovery" and not genesis:
            continue  # the walk checks it
        if not _slot_verifies(d, slot, claims, view):
            errors.append(_ROLE_ERROR[slot.role])

    if statement_type in (
        PERSON_STATEMENT_TYPE,
        APPROVAL_KEY_STATEMENT_TYPE,
        PERSON_UNFREEZE_TYPE,
    ):
        if view["recovery_key"] == view["person_key"]:
            errors.append("self_statement")
    if statement_type == PERSON_ROTATION_TYPE:
        keys = {view["person_key"], view["successor_key"], view["successor_recovery_key"]}
        if len(keys) != 3:
            errors.append("self_statement")
    elif statement_type == MACHINE_STATEMENT_TYPE:
        if view["machine_key"] == view["person_key"]:
            errors.append("self_statement")
        if not is_machine_name(claims["machine_name"]):
            errors.append("machine_name_invalid")
        if not less(claims.get("nbf", 0), claims["exp"]):
            errors.append("window_invalid")
    elif statement_type == APPROVAL_KEY_STATEMENT_TYPE:
        if "approval_name" in claims and not is_machine_name(claims["approval_name"]):
            errors.append("machine_name_invalid")
    return sorted_unique(errors)


def is_machine_name(value: object) -> bool:
    """The §1.13.1 name rule."""
    return isinstance(value, str) and _MACHINE_NAME_RE.fullmatch(value) is not None


# ── Scope (§1.13.4) ──────────────────────────────────────────────────


def scope_is_empty(scope: object) -> bool:
    return scope is None or scope is MISSING or (is_record(scope) and len(scope) == 0)


def _list_within(child: object, parent: object) -> bool:
    return (
        isinstance(child, list)
        and isinstance(parent, list)
        and all(any(same(entry, allowed) for allowed in parent) for entry in child)
    )


def _number_within(child: object, parent: object) -> bool:
    return is_number(child) and is_number(parent) and child <= parent


def scope_within(child: object, parent: object) -> bool:
    """§1.13.4 "within": whether a certificate scope (``child``) stays inside
    a machine statement scope (``parent``); None means no scope. A parent with
    no fields limits nothing. Every field the parent carries must be present
    in the child and no broader. Fields only the child carries narrow it
    further."""
    if scope_is_empty(parent):
        return True
    if not is_record(child) or not is_record(parent):
        return False
    for name, limit in parent.items():
        if name not in child:
            return False
        value = child[name]
        if name in ("tool_names", "event_types", "counterparties"):
            within = _list_within(value, limit)
        elif name == "max_amount":
            within = (
                is_record(value)
                and is_record(limit)
                and same(member(value, "currency"), member(limit, "currency"))
                and _number_within(value.get("value"), limit.get("value"))
            )
        elif name == "expires_at":
            within = _number_within(value, limit)
        elif name == "cost_policy":
            within = (
                is_record(value)
                and is_record(limit)
                and (
                    "model_tiers" not in limit
                    or _list_within(value.get("model_tiers"), limit["model_tiers"])
                )
                and (
                    "max_tokens" not in limit
                    or _number_within(value.get("max_tokens"), limit["max_tokens"])
                )
            )
        else:
            # A field outside the §6.7.1 schema: within only when identical.
            canonical = canonical_bytes(value)
            within = canonical is not None and canonical == canonical_bytes(limit)
        if not within:
            return False
    return True


# ── Join code (§1.13.6) ──────────────────────────────────────────────

_CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"


def join_commitment(request: Mapping[str, object], machine_nonce: bytes) -> str:
    """Step 1: the joining machine's commitment to its request and nonce."""
    digest = sha256(
        jcs(
            {
                "join_request": dict(request),
                "machine_nonce": base64url_encode(machine_nonce),
                "v": "atrib/join-commit/v1",
            }
        )
    )
    return f"sha256:{hex_encode(digest)}"


def join_code(
    commitment: str,
    holder_nonce: bytes,
    request: Mapping[str, object],
    machine_nonce: bytes,
) -> str:
    """Step 4: the 8-character code both sides compute, the first 40 bits of
    the digest as eight 5-bit groups."""
    digest = sha256(
        jcs(
            {
                "commitment": commitment,
                "holder_nonce": base64url_encode(holder_nonce),
                "join_request": dict(request),
                "machine_nonce": base64url_encode(machine_nonce),
                "v": "atrib/join-code/v1",
            }
        )
    )
    bits = int.from_bytes(digest[:5], "big")
    return "".join(_CROCKFORD[(bits >> shift) & 31] for shift in range(35, -1, -5))


_JOIN_CODE_MAP = str.maketrans(
    "abcdefghijklmnopqrstuvwxyzILO", "ABCDEFGH1JK1MN0PQRSTUVWXYZ110", " -"
)


def normalize_join_code(typed: str) -> str:
    """Step 4, the holder's comparison form of a typed code: no spaces or
    hyphens, ASCII letters uppercased, ``I`` and ``L`` read as 1, ``O`` as 0."""
    return typed.translate(_JOIN_CODE_MAP)


def machine_statement_matches_join(
    claims: Mapping[str, object], request: Mapping[str, object]
) -> bool:
    """Step 5, the joining machine's check before it adds its signature entry:
    keys and name equal the request's, and scope and window no broader,
    earlier or later than the request's when it carries them."""

    def key_x(source: Mapping[str, object], name: str) -> object:
        key = source.get(name)
        return key.get("x", MISSING) if is_record(key) else MISSING

    if not same(key_x(claims, "machine_key"), key_x(request, "machine_key")):
        return False
    if not same(claims.get("machine_name", MISSING), request.get("machine_name", MISSING)):
        return False
    if not same(key_x(claims, "person_key"), key_x(request, "person_key")):
        return False
    if "scope" in request and not (is_record(request["scope"]) and not request["scope"]):
        if scope_is_empty(claims.get("scope")) or request["scope"] is None:
            return False
        if not scope_within(claims.get("scope"), request["scope"]):
            return False
    if "nbf" in request and less(claims.get("nbf") or 0, request["nbf"]):
        return False
    return not ("exp" in request and less(request["exp"], claims.get("exp", MISSING)))
