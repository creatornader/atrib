# SPDX-License-Identifier: Apache-2.0
"""Person-key signer client (§1.13.11, D196).

Port of ``packages/verify/src/person-signer.ts``. A tool that needs a
person-key signature, such as a relay passing a machine's join to the
person's holder, asks the holder over a Unix socket and never reads the key.
The holder is an app that asks the person for a press. Every answer is checked
against the pinned person key before it is returned.

One newline-terminated JSON request per connection, one JSON answer::

    join-commit     {"v":1,"op":"join-commit","commitment":"sha256:<hex>"}
                    -> {"v":1,"ok":true,"holder_nonce":"<b64u 32 bytes>"}
    join-reveal     {"v":1,"op":"join-reveal","commitment":...,"join_request":J,"machine_nonce":"<b64u>"}
                    -> {"v":1,"ok":true,"statement":{machine statement with the person's entry}}
    sign-statement  {"v":1,"op":"sign-statement","payload":"<b64u of the JCS claims>"}
                    -> {"v":1,"ok":true,"statement":{the statement with the person's entry}}
    refusal         {"v":1,"ok":false,"error":"<reason>"}

The holder signs machine statements, after the §1.13.6 join, and revocations
the person key signs alone. Never another statement, a record or other bytes.

Configuration comes from the environment through ``person_signer_from_env``:

    ATRIB_PERSON_SIGNER_SOCK        socket path.
    ATRIB_PERSON_SIGNER_PUBKEY      pinned person key ``x`` (base64url). Required.
    ATRIB_PERSON_SIGNER_TIMEOUT_MS  bound on one request, the person's press
                                    included. Default 120000.
"""

from __future__ import annotations

import os
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import cast

from ._holder_socket import (
    caller_uids,
    check_holder_socket,
    check_pinned_key,
    check_timeout,
    request_holder,
)
from ._js_parity import (
    canonical_base64url,
    canonical_bytes,
    is_record,
    is_safe_integer,
    parse_json,
    to_number,
)
from .encoding import base64url_encode
from .person_machine import (
    APPROVAL_KEY_REVOCATION_TYPE,
    MACHINE_REVOCATION_TYPE,
    MACHINE_STATEMENT_TYPE,
    Statement,
    decode_statement,
    entry_verifies,
    is_ed25519_jwk,
    is_machine_name,
    is_numeric_date,
    join_commitment,
    machine_statement_matches_join,
    statement_errors,
    statement_header,
)
from .signer_socket import SignerSocketError

ATRIB_PERSON_SIGNER_SOCK_ENV = "ATRIB_PERSON_SIGNER_SOCK"
ATRIB_PERSON_SIGNER_PUBKEY_ENV = "ATRIB_PERSON_SIGNER_PUBKEY"
ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV = "ATRIB_PERSON_SIGNER_TIMEOUT_MS"

DEFAULT_PERSON_TIMEOUT_MS = 120_000
_LABEL = "person signer"
_COMMITMENT_RE = re.compile(r"sha256:[0-9a-f]{64}")
_MACHINE_CLAIMS = frozenset(
    {
        "counter",
        "exp",
        "machine_key",
        "machine_name",
        "nbf",
        "person_key",
        "scope",
        "statement_type",
    }
)


@dataclass(frozen=True)
class PersonSigner:
    """A client for a person-key holder reached over a local socket.

    The holder runs as the calling user, so a socket the caller owns is
    accepted: the pinned key and the person's press are the checks. Another
    account must not be able to plant it, so the socket and its directory must
    belong to the caller or root, and no group or other user may write the
    directory. Every method raises :class:`SignerSocketError` when the request
    or the answer is refused."""

    socket_path: str
    #: Pinned person key ``x`` (base64url, 32 bytes).
    person_key: str
    timeout_ms: float = DEFAULT_PERSON_TIMEOUT_MS

    def __post_init__(self) -> None:
        object.__setattr__(self, "person_key", check_pinned_key(self.person_key, _LABEL))
        object.__setattr__(self, "timeout_ms", check_timeout(self.timeout_ms, _LABEL))

    def join_commit(self, commitment: str) -> bytes:
        """§1.13.6 step 2: pass the joining machine's commitment, get the
        holder's 32-byte nonce."""
        if _COMMITMENT_RE.fullmatch(commitment) is None:
            raise SignerSocketError(
                "atrib: join commitment must be sha256: and 64 lowercase hex digits"
            )
        response = self._ask({"op": "join-commit", "commitment": commitment})
        nonce = canonical_base64url(response.get("holder_nonce"))
        if nonce is None or len(nonce) != 32:
            raise SignerSocketError(
                "atrib: person signer returned a holder nonce that is not 32 bytes"
            )
        return nonce

    def join_reveal(
        self, commitment: str, request: Mapping[str, object], machine_nonce: bytes
    ) -> Statement:
        """§1.13.6 steps 3 to 5: pass the reveal. The person types the code
        the joining machine shows into the holder, which answers with the
        machine statement carrying the person's entry. The machine still adds
        its own."""
        if _key_x(request.get("person_key")) != self.person_key:
            raise SignerSocketError(
                "atrib: join request names another person key than the pinned one"
            )
        try:
            matches = join_commitment(request, machine_nonce) == commitment
        except ValueError as exc:
            raise SignerSocketError(f"atrib: join request is not canonical JSON: {exc}") from exc
        if not matches:
            raise SignerSocketError("atrib: the reveal does not match the join commitment")
        response = self._ask(
            {
                "op": "join-reveal",
                "commitment": commitment,
                "join_request": dict(request),
                "machine_nonce": base64url_encode(machine_nonce),
            }
        )
        statement = response.get("statement")
        claims = self._person_entry_claims(statement, MACHINE_STATEMENT_TYPE)
        if not _machine_claims_well_formed(claims):
            raise SignerSocketError(
                "atrib: person signer returned a malformed machine statement"
            )
        if not machine_statement_matches_join(claims, request):
            raise SignerSocketError(
                "atrib: person signer returned a machine statement that does not match the join"
            )
        return cast(Statement, statement)

    def sign_statement(self, claims: Mapping[str, object]) -> Statement:
        """Ask for a revocation the person key signs alone: a machine
        revocation or an approval-key revocation without ``signer_key``."""
        statement_type = claims.get("statement_type")
        if statement_type not in (MACHINE_REVOCATION_TYPE, APPROVAL_KEY_REVOCATION_TYPE):
            raise SignerSocketError(
                "atrib: the person signer signs only machine revocations "
                "and approval-key revocations"
            )
        if "signer_key" in claims or "signer_statement_hash" in claims:
            raise SignerSocketError(
                "atrib: a revocation with signer_key is signed by its approval key"
            )
        if _key_x(claims.get("person_key")) != self.person_key:
            raise SignerSocketError(
                "atrib: revocation names another person key than the pinned one"
            )
        data = canonical_bytes(dict(claims))
        if data is None:
            raise SignerSocketError("atrib: revocation claims are not canonical JSON")
        payload = base64url_encode(data)
        statement = self._ask({"op": "sign-statement", "payload": payload}).get("statement")
        if not is_record(statement) or statement.get("payload") != payload:
            raise SignerSocketError("atrib: person signer returned a statement over other claims")
        self._person_entry_claims(statement, str(statement_type))
        errors = statement_errors(statement)
        if errors:
            raise SignerSocketError(
                f"atrib: person signer returned an invalid statement: {', '.join(errors)}"
            )
        return cast(Statement, statement)

    def _ask(self, body: dict[str, object]) -> dict[str, object]:
        check_holder_socket(self.socket_path, _LABEL, caller_uids())
        response = request_holder(self.socket_path, {"v": 1, **body}, self.timeout_ms, _LABEL)
        if response.get("ok") is not True:
            error = response.get("error")
            reason = error if isinstance(error, str) else "malformed response"
            counter = response.get("counter")
            required = f" (counter {int(counter)})" if is_safe_integer(counter) else ""
            raise SignerSocketError(f"atrib: person signer refused: {reason}{required}")
        return response

    def _person_entry_claims(self, statement: object, statement_type: str) -> dict[str, object]:
        """The claims of ``statement``, once it has exactly ``payload`` and
        ``signatures`` and one entry, by the pinned key, over a statement of
        this type for that person."""

        def refuse(why: str) -> SignerSocketError:
            return SignerSocketError(f"atrib: person signer returned a statement {why}")

        if not is_record(statement):
            raise refuse("that is not an object")
        if set(statement) != {"payload", "signatures"}:
            raise refuse("with members other than payload and signatures")
        payload = canonical_base64url(statement["payload"])
        if payload is None:
            raise refuse("whose payload is not canonical base64url")
        try:
            claims = parse_json(payload)
        except ValueError:
            raise refuse("whose payload is not JSON") from None
        if canonical_bytes(claims) != payload:
            raise refuse("whose payload is not JCS")
        if not is_record(claims) or claims.get("statement_type") != statement_type:
            raise refuse(f"that is not of type {statement_type}")
        if _key_x(claims.get("person_key")) != self.person_key:
            raise refuse("for another person key than the pinned one")
        signatures = statement["signatures"]
        if not isinstance(signatures, list) or len(signatures) != 1:
            raise refuse("without exactly one signature entry")
        entry = signatures[0]
        if not is_record(entry) or set(entry) != {"protected", "signature"}:
            raise refuse("whose entry has members other than protected and signature")
        if entry["protected"] != statement_header(self.person_key, statement_type):
            raise refuse("whose protected header is not the pinned key's")
        if not entry_verifies(decode_statement(statement), 0, self.person_key):
            raise refuse("whose entry does not verify under the pinned person key")
        return claims


def _key_x(key: object) -> object:
    return key.get("x") if is_record(key) else None


def _machine_claims_well_formed(claims: Mapping[str, object]) -> bool:
    """The §1.13.4 shapes the person's entry alone can be checked for. The
    machine's own entry and the scope's shape are checked once the joining
    machine completes the statement."""
    counter, exp, nbf = claims.get("counter"), claims.get("exp"), claims.get("nbf", 0)
    machine_key, person_key = claims.get("machine_key"), claims.get("person_key")
    return (
        claims.keys() <= _MACHINE_CLAIMS
        and is_safe_integer(counter)
        and counter >= 0
        and is_numeric_date(exp)
        and is_numeric_date(nbf)
        and nbf < exp
        and is_ed25519_jwk(machine_key)
        and is_ed25519_jwk(person_key)
        and machine_key["x"] != person_key["x"]
        and is_machine_name(claims.get("machine_name"))
    )


def person_signer_from_env(env: Mapping[str, str] | None = None) -> PersonSigner | None:
    """Build a person signer from the environment. Returns None when
    ATRIB_PERSON_SIGNER_SOCK is unset. Raises ValueError when it is set but the
    pinned key or the timeout is missing or invalid, so callers fail closed."""
    environment: Mapping[str, str] = os.environ if env is None else env
    socket_path = environment.get(ATRIB_PERSON_SIGNER_SOCK_ENV)
    if not socket_path:
        return None
    person_key = environment.get(ATRIB_PERSON_SIGNER_PUBKEY_ENV)
    if not person_key:
        raise ValueError(
            f"atrib: {ATRIB_PERSON_SIGNER_SOCK_ENV} is set but "
            f"{ATRIB_PERSON_SIGNER_PUBKEY_ENV} is not; "
            "refusing to ask without a pinned person key"
        )
    raw_timeout = environment.get(ATRIB_PERSON_SIGNER_TIMEOUT_MS_ENV)
    return PersonSigner(
        socket_path=socket_path,
        person_key=person_key,
        timeout_ms=check_timeout(
            to_number(raw_timeout) if raw_timeout else DEFAULT_PERSON_TIMEOUT_MS,
            _LABEL,
        ),
    )
