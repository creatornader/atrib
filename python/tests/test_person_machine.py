# SPDX-License-Identifier: Apache-2.0
"""§1.13 statements checked against an independent JWS reader.

Port of ``packages/verify/test/person-machine-jose.test.ts``. The reader here
follows RFC 7515, RFC 7518 and WebAuthn Level 3 directly on ``cryptography``
and shares no code with ``atrib.person_machine``. Every corpus statement that
``statement_errors`` accepts must verify with it, and statements it signs must
pass ``statement_errors``. The rest pins hostile JSON the corpus does not hold.
"""

from __future__ import annotations

import base64
import hashlib
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric import ec, ed25519
from cryptography.hazmat.primitives.asymmetric.utils import (
    decode_dss_signature,
    encode_dss_signature,
)
from cryptography.hazmat.primitives.hashes import SHA256

from atrib import (
    APPROVAL_KEY_STATEMENT_TYPE,
    MACHINE_STATEMENT_TYPE,
    PERSON_FREEZE_TYPE,
    PERSON_ROTATION_TYPE,
    PERSON_STATEMENT_TYPE,
    STATEMENT_TYP,
    base64url_encode,
    ed25519_jwk,
    evaluate_approval_keys,
    evaluate_person,
    get_public_key,
    jcs,
    jwk_thumbprint,
    machine_statement_matches_join,
    p256_thumbprint,
    scope_within,
    sign_statement,
    statement_challenge,
    statement_errors,
    statement_hash,
    statement_view,
)

ROOT = Path(__file__).resolve().parents[2] / "spec" / "conformance" / "person-machine"
MANIFEST = json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


def b64d(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def collect(value: object) -> Iterator[dict[str, Any]]:
    """Every object that has the shape of a JWS statement."""
    if isinstance(value, dict):
        if isinstance(value.get("payload"), str) and isinstance(value.get("signatures"), list):
            yield value
        for item in value.values():
            yield from collect(item)
    elif isinstance(value, list):
        for item in value:
            yield from collect(item)


def valid_statements() -> list[dict[str, Any]]:
    seen: dict[str, dict[str, Any]] = {}
    for entry in MANIFEST["cases"]:
        case = json.loads((ROOT / entry["file"]).read_text(encoding="utf-8"))
        for statement in collect(case["input"]):
            seen.setdefault(json.dumps(statement), statement)
    return [s for s in seen.values() if not statement_errors(s)]


VALID = valid_statements()


def ed25519_ok(x: str, signature: str, data: bytes) -> bool:
    try:
        ed25519.Ed25519PublicKey.from_public_bytes(b64d(x)).verify(b64d(signature), data)
        return True
    except InvalidSignature:
        return False


def p256_key(jwk: dict[str, str]) -> ec.EllipticCurvePublicKey:
    x, y = (int.from_bytes(b64d(jwk[c]), "big") for c in "xy")
    return ec.EllipticCurvePublicNumbers(x, y, ec.SECP256R1()).public_key()


def test_the_corpus_has_valid_statements_of_every_type() -> None:
    types = {json.loads(b64d(s["payload"]))["statement_type"] for s in VALID}
    assert types == set(STATEMENT_TYP)
    assert any("assertions" in s for s in VALID)


def test_an_independent_reader_verifies_every_entry_of_every_valid_statement() -> None:
    by_kid = {
        jwk_thumbprint(x): x
        for name, x in MANIFEST["keys"].items()
        if not name.startswith("approval_")
    }
    for statement in VALID:
        claims = json.loads(b64d(statement["payload"]))
        # The second entry of a later person statement or a rotation is by the
        # recovery key in force, which only the walk checks.
        walk_checked = claims["statement_type"] == PERSON_ROTATION_TYPE or (
            claims["statement_type"] == PERSON_STATEMENT_TYPE and "prev" in claims
        )
        approval_key = claims.get("signer_key") or claims.get("approval_key")
        for index, entry in enumerate(statement["signatures"]):
            header = json.loads(b64d(entry["protected"]))
            data = f"{entry['protected']}.{statement['payload']}".encode()
            if header["alg"] == "ES256":
                assert header["kid"] == p256_thumbprint(approval_key)
                raw = b64d(entry["signature"])
                assert len(raw) == 64
                der = encode_dss_signature(
                    int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big")
                )
                p256_key(approval_key).verify(der, data, ec.ECDSA(SHA256()))
            else:
                assert header["alg"] == "Ed25519"
                verifies = ed25519_ok(by_kid[header["kid"]], entry["signature"], data)
                assert verifies or (walk_checked and index == 1)
        for assertion in statement.get("assertions", []):
            assert assertion["kid"] == p256_thumbprint(approval_key)
            client = b64d(assertion["client_data_json"])
            assert json.loads(client)["challenge"] == statement_challenge(statement)
            signed = b64d(assertion["authenticator_data"]) + hashlib.sha256(client).digest()
            # The DER signature as the authenticator returned it.
            p256_key(approval_key).verify(
                b64d(assertion["signature"]), signed, ec.ECDSA(SHA256())
            )


PERSON_SEED, MACHINE_SEED = bytes([0x41]) * 32, bytes([0x42]) * 32
PERSON = base64url_encode(get_public_key(PERSON_SEED))
MACHINE = base64url_encode(get_public_key(MACHINE_SEED))


def machine_claims(**changes: object) -> dict[str, object]:
    return {
        "counter": 1,
        "exp": 1_800_000_000,
        "machine_key": ed25519_jwk(MACHINE),
        "machine_name": "laptop",
        "person_key": ed25519_jwk(PERSON),
        "statement_type": MACHINE_STATEMENT_TYPE,
        **changes,
    }


def test_statements_from_an_independent_signer_are_valid() -> None:
    payload = base64url_encode(jcs(machine_claims()))
    signatures = []
    for seed, x in ((PERSON_SEED, PERSON), (MACHINE_SEED, MACHINE)):
        header = {"alg": "Ed25519", "kid": jwk_thumbprint(x), "typ": "atrib-machine-statement+json"}
        protected = base64url_encode(jcs(header))
        key = ed25519.Ed25519PrivateKey.from_private_bytes(seed)
        signature = base64url_encode(key.sign(f"{protected}.{payload}".encode()))
        signatures.append({"protected": protected, "signature": signature})
    statement = {"payload": payload, "signatures": signatures}
    assert statement_errors(statement) == []
    # Ed25519 is deterministic, so signing the same claims gives the same bytes.
    assert sign_statement(machine_claims(), [PERSON_SEED, MACHINE_SEED]) == statement


def freeze(high_s: bool) -> dict[str, Any]:
    order = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551
    key = ec.generate_private_key(ec.SECP256R1())
    numbers = key.public_key().public_numbers()
    jwk = {
        "crv": "P-256",
        "kty": "EC",
        "x": base64url_encode(numbers.x.to_bytes(32, "big")),
        "y": base64url_encode(numbers.y.to_bytes(32, "big")),
    }
    claims = {
        "counter": 1,
        "person_key": ed25519_jwk(PERSON),
        "signer_key": jwk,
        "signer_statement_hash": "sha256:" + "ab" * 32,
        "statement_type": PERSON_FREEZE_TYPE,
    }
    payload = base64url_encode(jcs(claims))
    header = {"alg": "ES256", "kid": p256_thumbprint(jwk), "typ": "atrib-person-freeze+json"}  # type: ignore[arg-type]
    protected = base64url_encode(jcs(header))
    r, s = decode_dss_signature(
        key.sign(f"{protected}.{payload}".encode(), ec.ECDSA(SHA256()))
    )
    if (s > order // 2) != high_s:
        s = order - s
    signature = base64url_encode(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return {"payload": payload, "signatures": [{"protected": protected, "signature": signature}]}


@pytest.mark.parametrize("high_s", [False, True])
def test_an_es256_freeze_is_valid_with_a_low_or_a_high_s(high_s: bool) -> None:
    assert statement_errors(freeze(high_s)) == []


# ── Hostile JSON ─────────────────────────────────────────────────────


def signed_payload(text: str) -> dict[str, Any]:
    """A machine statement over exactly these payload bytes, correctly signed."""
    payload = base64url_encode(text.encode())
    signatures = []
    for seed in (PERSON_SEED, MACHINE_SEED):
        entry = sign_statement(machine_claims(), [seed])["signatures"][0]
        key = ed25519.Ed25519PrivateKey.from_private_bytes(seed)
        data = f"{entry['protected']}.{payload}".encode()
        signatures.append(
            {"protected": entry["protected"], "signature": base64url_encode(key.sign(data))}
        )
    return {"payload": payload, "signatures": signatures}


CANONICAL = jcs(machine_claims()).decode()


@pytest.mark.parametrize(
    ("text", "errors"),
    [
        (CANONICAL, []),
        (CANONICAL.replace(":1,", ":1.0,", 1), ["statement_malformed"]),
        (CANONICAL.replace(":1,", ":true,", 1), ["counter_invalid"]),
        (CANONICAL.replace(":1,", ":null,", 1), ["counter_invalid"]),
        (CANONICAL.replace(":1,", ":NaN,", 1), ["statement_malformed"]),
        (CANONICAL.replace(":1,", ":Infinity,", 1), ["statement_malformed"]),
        # JavaScript reads integers as doubles: this one is exact and JCS, and
        # past the safe range; the next is neither exact nor JCS.
        (CANONICAL.replace(":1,", ":9007199254740992,", 1), ["counter_invalid"]),
        (CANONICAL.replace(":1,", ":9007199254740993,", 1), ["statement_malformed"]),
        (CANONICAL.replace(":1,", ":" + "9" * 5000 + ",", 1), ["statement_malformed"]),
        (CANONICAL.replace("laptop", "laptop\\n"), ["machine_name_invalid"]),
        (CANONICAL.replace("laptop", "\\ud800"), ["statement_malformed"]),
        (CANONICAL.replace('"machine_name":"laptop"', '"machine_name":null'), ["statement_malformed"]),
        (CANONICAL + "\n", ["statement_malformed"]),
        ("[" * 100_000, ["statement_malformed"]),
    ],
)
def test_payload_bytes_that_json_readers_disagree_on(text: str, errors: list[str]) -> None:
    assert statement_errors(signed_payload(text)) == errors


def test_nothing_a_statement_holds_makes_the_checks_raise() -> None:
    good = sign_statement(machine_claims(), [PERSON_SEED, MACHINE_SEED])
    entry = good["signatures"][0]
    hostile: list[object] = [
        None,
        [],
        "x",
        {},
        {1: 2, "payload": good["payload"]},
        {**good, "payload": None},
        {**good, "payload": "\ud800"},
        {**good, "payload": good["payload"] + "="},
        {**good, "payload": good["payload"] + "\n"},
        {**good, "signatures": {}},
        {**good, "signatures": [None, entry]},
        {**good, "signatures": [{"protected": "e30", "signature": ""}, entry]},
        {**good, "signatures": [{"protected": 1, "signature": 2}, entry]},
        {**good, "assertions": None},
        {**good, "assertions": []},
        {**good, "assertions": [[]]},
    ]
    for statement in hostile:
        assert statement_errors(statement) == ["statement_malformed"]
        statement_view(statement)
    assert evaluate_approval_keys(hostile) == []
    record = {"creator_key": MACHINE, "timestamp": 1_767_225_600_000}
    outcome = evaluate_person(record, None, [], [*hostile, good])
    assert outcome is not None
    assert outcome["machine_name"] == "laptop"
    assert evaluate_person(record, None, [], hostile[:4]) is None


def test_a_bare_string_names_no_key() -> None:
    statement = signed_payload(jcs(machine_claims(machine_key=MACHINE)).decode())
    assert statement_view(statement)["machine_key"] is None
    assert evaluate_person({"creator_key": MACHINE, "timestamp": 0}, None, [], [statement]) is None


@pytest.mark.parametrize("name", ["Studio", "", "a" * 33, "-a", "studio\n", "stüdio"])
def test_an_approval_name_follows_the_machine_name_rule(name: str) -> None:
    corpus = next(
        json.loads(b64d(s["payload"]))
        for s in VALID
        if json.loads(b64d(s["payload"]))["statement_type"] == APPROVAL_KEY_STATEMENT_TYPE
        and "assertions" not in s
    )
    statement = sign_statement({**corpus, "approval_name": name}, [PERSON_SEED, MACHINE_SEED])
    third = {"alg": "ES256", "kid": "x", "typ": STATEMENT_TYP[APPROVAL_KEY_STATEMENT_TYPE]}
    statement["signatures"].append({"protected": base64url_encode(jcs(third)), "signature": ""})
    assert "machine_name_invalid" in statement_errors(statement)


def test_signing_refuses_an_unknown_type_and_a_bad_seed() -> None:
    with pytest.raises(ValueError, match="statement_type"):
        sign_statement({"statement_type": "atrib/other/v1"}, [PERSON_SEED])
    with pytest.raises(ValueError, match="32-byte"):
        sign_statement(machine_claims(), [b"short"])


def test_statement_hash_names_the_claims_not_the_signatures() -> None:
    both = sign_statement(machine_claims(), [PERSON_SEED, MACHINE_SEED])
    one = sign_statement(machine_claims(), [PERSON_SEED])
    assert statement_hash(both) == statement_hash(one)
    assert statement_hash(both).removeprefix("sha256:") == hashlib.sha256(
        jcs(machine_claims())
    ).hexdigest()


# ── Scope and join ───────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("child", "parent", "within"),
    [
        (None, None, True),
        (None, {}, True),
        (None, {"tool_names": ["a"]}, False),
        ({"tool_names": ["a"], "expires_at": 1}, {"tool_names": ["a", "b"]}, True),
        ({"tool_names": ["c"]}, {"tool_names": ["a", "b"]}, False),
        ({"tool_names": [1]}, {"tool_names": [True]}, False),
        ({"expires_at": 5}, {"expires_at": 5}, True),
        ({"expires_at": True}, {"expires_at": 5}, False),
        (
            {"max_amount": {"currency": "USD", "value": 1}},
            {"max_amount": {"currency": "EUR", "value": 2}},
            False,
        ),
        ({"cost_policy": {}}, {"cost_policy": {"max_tokens": 5}}, False),
        ({"cost_policy": {"max_tokens": 4}}, {"cost_policy": {"max_tokens": 5}}, True),
        ({"region": {"b": 1, "a": 2}}, {"region": {"a": 2, "b": 1}}, True),
        ({"region": "eu"}, {"region": "us"}, False),
    ],
)
def test_scope_within(child: object, parent: object, within: bool) -> None:
    assert scope_within(child, parent) is within


@pytest.mark.parametrize(
    ("claims", "request_changes", "matches"),
    [
        ({}, {}, True),
        ({}, {"machine_name": "studio"}, False),
        ({}, {"machine_key": ed25519_jwk(PERSON)}, False),
        ({}, {"person_key": ed25519_jwk(MACHINE)}, False),
        ({}, {"exp": 1_800_000_000}, True),
        ({}, {"exp": 1_799_999_999}, False),
        ({}, {"nbf": 5}, False),
        ({"nbf": 5}, {"nbf": 5}, True),
        ({}, {"scope": {}}, True),
        ({}, {"scope": None}, False),
        ({}, {"scope": {"tool_names": ["a"]}}, False),
        ({"scope": {"tool_names": ["a"]}}, {"scope": {"tool_names": ["a", "b"]}}, True),
    ],
)
def test_machine_statement_matches_join(
    claims: dict[str, object], request_changes: dict[str, object], matches: bool
) -> None:
    request = {
        "machine_key": ed25519_jwk(MACHINE),
        "machine_name": "laptop",
        "person_key": ed25519_jwk(PERSON),
        **request_changes,
    }
    assert machine_statement_matches_join(machine_claims(**claims), request) is matches
