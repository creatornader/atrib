# SPDX-License-Identifier: Apache-2.0
"""Machine-key signer client (§1.13.12, D197).

Port of ``packages/verify/src/machine-signer.ts``. A machine key certifies the
run keys that sign a machine's records and co-signs its machine statements. A
holder keeps it, and the run seeds, out of reach of the processes that sign
records, and answers a few typed operations over a Unix socket::

    public-key      {"v":1,"op":"public-key"}
                    -> {"v":1,"ok":true,"machine_key":"<x>"}
    load-statement  {"v":1,"op":"load-statement","statement":S,"chain":[...]}
                    -> {"v":1,"ok":true}
    run-key         {"v":1,"op":"run-key","namespace":"<ns>","session_id":"<id>"}
                    -> {"v":1,"ok":true,"certificate":C}
    sign-run        {"v":1,"op":"sign-run","namespace":"<ns>","session_id":"<id>","record":R}
                    -> {"v":1,"ok":true,"signature":"<b64u>"}
    cosign          {"v":1,"op":"cosign","statement":S}
                    -> {"v":1,"ok":true,"statement":S with the machine's entry added}
    refusal         {"v":1,"ok":false,"error":"<reason>","retryable":true|false}

The holder derives a run's context from the namespace and session id itself,
so a caller cannot name another producer's context. Every answer is checked
against the pinned machine key before it is returned.

Configuration comes from the environment through ``machine_signer_from_env``:

    ATRIB_MACHINE_SIGNER_SOCK        socket path.
    ATRIB_MACHINE_SIGNER_PUBKEY      pinned machine key ``x`` (base64url). Required.
    ATRIB_MACHINE_SIGNER_UID         uid of the service account the holder runs
                                     as, when it is neither root nor the caller.
    ATRIB_MACHINE_SIGNER_TIMEOUT_MS  bound on one request. Default 10000.
"""

from __future__ import annotations

import json
import math
import os
import re
import time
from collections.abc import Callable, Mapping, Sequence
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
    is_number,
    is_record,
    to_number,
)
from .canon import canonical_signing_input
from .chain import genesis_chain_root
from .delegation import (
    EVENT_TYPE_KEY_REVOCATION_URI,
    DelegationCertificate,
    delegation_cert_errors,
    delegation_cert_hash,
)
from .encoding import base64url_encode, hex_encode
from .hashes import sha256
from .person_machine import (
    MACHINE_STATEMENT_TYPE,
    Statement,
    decode_statement,
    statement_errors,
    statement_header,
)
from .signer_socket import SignerSocketError
from .signing import _verify_ed25519
from .types import EVENT_TYPE_TRANSACTION_URI, AtribRecord

ATRIB_MACHINE_SIGNER_SOCK_ENV = "ATRIB_MACHINE_SIGNER_SOCK"
ATRIB_MACHINE_SIGNER_PUBKEY_ENV = "ATRIB_MACHINE_SIGNER_PUBKEY"
ATRIB_MACHINE_SIGNER_UID_ENV = "ATRIB_MACHINE_SIGNER_UID"
ATRIB_MACHINE_SIGNER_TIMEOUT_MS_ENV = "ATRIB_MACHINE_SIGNER_TIMEOUT_MS"

DEFAULT_MACHINE_TIMEOUT_MS = 10_000
_LABEL = "machine signer"
_NAMESPACE_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
_SESSION_ID_RE = re.compile(r"[\x21-\x7e]{1,256}")
_DIGITS_RE = re.compile(r"[0-9]+")

#: The members a record may carry in a ``sign-run`` request: the §1.2.1
#: table, ``annotates`` and ``revises``, less ``signers``.
SIGN_RUN_RECORD_FIELDS: tuple[str, ...] = (
    "annotates",
    "args_hash",
    "args_salt",
    "chain_root",
    "checkpoint",
    "content_id",
    "context_id",
    "creator_key",
    "delegation_cert_hash",
    "event_type",
    "informed_by",
    "provenance_token",
    "result_hash",
    "result_salt",
    "revises",
    "session_token",
    "signature",
    "spec_version",
    "timestamp",
    "timestamp_granularity",
    "tool_name",
)

# The holder signs only records timestamped within this of its own time.
_MAX_SKEW_MS = 5 * 60 * 1000
# The holder stops treating a run key as live this long before it ends.
_LIVE_MARGIN_MS = 10 * 60 * 1000


class MachineSignerRefusal(SignerSocketError):
    """A refusal from the holder. ``retryable`` is True when the holder was
    not ready or rate-limited."""

    def __init__(self, reason: str, retryable: bool) -> None:
        suffix = " (retryable)" if retryable else ""
        super().__init__(f"atrib: machine signer refused: {reason}{suffix}")
        self.reason = reason
        self.retryable = retryable


def run_context_id(namespace: str, session_id: str) -> str:
    """The context of a run (§1.13.12): the first 32 hex digits of
    ``SHA-256(UTF-8(namespace + ":" + session_id))``. Raises ValueError on a
    namespace or session id outside the allowed form."""
    if _NAMESPACE_RE.fullmatch(namespace) is None:
        raise ValueError("atrib: run namespace must match ^[a-z0-9][a-z0-9-]{0,63}$")
    if _SESSION_ID_RE.fullmatch(session_id) is None:
        raise ValueError("atrib: run session id must be 1 to 256 printable ASCII characters")
    return hex_encode(sha256(f"{namespace}:{session_id}".encode()))[:32]


def _now_ms() -> float:
    return time.time() * 1000


class MachineSigner:
    """A client for a machine-key holder reached over a local socket.

    The socket and its directory must belong to root, the caller or
    ``holder_uid``, and no group or other user may write the directory. Every
    method raises :class:`SignerSocketError` when the request or the answer is
    refused, and its subclass :class:`MachineSignerRefusal` when the holder
    said no."""

    def __init__(
        self,
        socket_path: str,
        machine_key: str,
        *,
        holder_uid: int | None = None,
        timeout_ms: float = DEFAULT_MACHINE_TIMEOUT_MS,
        now_ms: Callable[[], float] = _now_ms,
    ) -> None:
        self.socket_path = socket_path
        #: Pinned machine key ``x`` (base64url, 32 bytes).
        self.machine_key = check_pinned_key(machine_key, _LABEL)
        self.timeout_ms = check_timeout(timeout_ms, _LABEL)
        self._allowed_uids = caller_uids()
        if holder_uid is not None:
            self._allowed_uids.add(holder_uid)
        self._now_ms = now_ms
        # The certificate the holder last returned for each run, by context.
        self._certified: dict[str, DelegationCertificate] = {}

    def public_key(self) -> str:
        """Ask the holder for its key; raises unless it is the pinned key."""
        if self._ask({"op": "public-key"}).get("machine_key") != self.machine_key:
            raise SignerSocketError("atrib: machine signer holds another key than the pinned one")
        return self.machine_key

    def load_statement(
        self, statement: Mapping[str, object], chain: Sequence[Mapping[str, object]]
    ) -> None:
        """Hand the holder its machine statement and the others the §1.13.7
        walk needs: the person chain, and any off-log machine revocation with
        what it references."""
        self._check_machine_statement(statement)
        errors = statement_errors(statement)
        if errors:
            raise SignerSocketError(f"atrib: statement to load is invalid: {', '.join(errors)}")
        self._ask({"op": "load-statement", "statement": statement, "chain": list(chain)})

    def run_key(self, namespace: str, session_id: str) -> DelegationCertificate:
        """The §1.11 certificate for this run's key, minted by the holder if
        needed."""
        context_id = run_context_id(namespace, session_id)
        response = self._ask({"op": "run-key", "namespace": namespace, "session_id": session_id})
        cert = self._check_certificate(response.get("certificate"), context_id)
        self._certified[context_id] = cert
        return cert

    def sign_run(
        self, namespace: str, session_id: str, record: Mapping[str, object]
    ) -> AtribRecord:
        """Sign one record under the run's live key and return it signed.

        The record's ``signature`` is ignored, and its ``creator_key`` must be
        the run key the holder certified. Asks ``run-key`` first when no open
        certificate for the run is held. Checks the holder's rules it can see
        before sending: record members only, no transaction or
        ``key_revocation``, a timestamp within five minutes, the run's context
        and key, and a genesis ``delegation_cert_hash`` that names the run's
        certificate. The statement's scope is the holder's to check."""
        context_id = run_context_id(namespace, session_id)
        for name in record:
            if name not in SIGN_RUN_RECORD_FIELDS:
                raise SignerSocketError(
                    f"atrib: the machine signer signs only record fields; {name} is not one"
                )
        event_type = record.get("event_type")
        if event_type == EVENT_TYPE_TRANSACTION_URI:
            raise SignerSocketError("atrib: the machine signer does not sign transaction records")
        if event_type in ("key_revocation", EVENT_TYPE_KEY_REVOCATION_URI):
            raise SignerSocketError(
                "atrib: the machine signer does not sign key_revocation records"
            )
        timestamp = record.get("timestamp")
        if not is_number(timestamp) or not abs(timestamp - self._now_ms()) <= _MAX_SKEW_MS:
            raise SignerSocketError("atrib: record timestamp is not within five minutes of now")
        if record.get("context_id") != context_id:
            raise SignerSocketError("atrib: record context_id is not the run's context")
        # Always against a certificate this client checked, so the signature
        # is verified under the key the holder certified, not under any key
        # the caller names. Past the live margin the holder has minted the
        # next key, so ask again.
        cert = self._certified.get(context_id)
        if cert is None or _certificate_end(cert) - _LIVE_MARGIN_MS <= self._now_ms():
            cert = self.run_key(namespace, session_id)
        if record.get("creator_key") != cert["run_pubkey"]:
            raise SignerSocketError(
                "atrib: record creator_key is not the run key the holder certified"
            )
        not_before = cert.get("not_before")
        if (is_number(not_before) and timestamp < not_before) or timestamp > _certificate_end(cert):
            raise SignerSocketError(
                "atrib: record timestamp is outside the run certificate's window"
            )
        if "delegation_cert_hash" in record:
            # §1.11.3: only the context's genesis record carries the hash.
            if record.get("chain_root") != genesis_chain_root(context_id):
                raise SignerSocketError(
                    "atrib: only a genesis record carries delegation_cert_hash"
                )
            if record["delegation_cert_hash"] != delegation_cert_hash(cert):
                raise SignerSocketError(
                    "atrib: record delegation_cert_hash is not the run certificate's hash"
                )
        try:
            signing_input = canonical_signing_input(record)
        except ValueError as exc:
            raise SignerSocketError(f"atrib: record is not canonical JSON: {exc}") from exc
        response = self._ask(
            {
                "op": "sign-run",
                "namespace": namespace,
                "session_id": session_id,
                "record": {**record, "signature": ""},
            }
        )
        signature = canonical_base64url(response.get("signature"))
        if signature is None or len(signature) != 64:
            raise SignerSocketError(
                "atrib: machine signer returned a signature that is not 64 bytes"
            )
        run_key = canonical_base64url(cert["run_pubkey"])
        if run_key is None or not _verify_ed25519(signature, signing_input, run_key):
            raise SignerSocketError(
                "atrib: machine signer returned a signature that does not verify"
            )
        return cast(AtribRecord, {**record, "signature": base64url_encode(signature)})

    def cosign(self, statement: Mapping[str, object]) -> Statement:
        """Add the machine's entry to a machine statement that carries the
        person's, and return it complete and valid."""
        self._check_machine_statement(statement)
        sent = statement.get("signatures")
        if not isinstance(sent, list):
            raise SignerSocketError("atrib: statement to co-sign has no signatures")
        answer = self._ask({"op": "cosign", "statement": statement}).get("statement")

        def refuse(why: str) -> SignerSocketError:
            return SignerSocketError(f"atrib: machine signer returned a statement {why}")

        if not is_record(answer) or answer.get("payload") != statement["payload"]:
            raise refuse("over other claims")
        entries = answer.get("signatures")
        if not isinstance(entries, list) or len(entries) != len(sent) + 1:
            raise refuse("without exactly one added entry")
        sent_texts = {json.dumps(entry) for entry in sent}
        added = [entry for entry in entries if json.dumps(entry) not in sent_texts]
        if len(added) != 1:
            raise refuse("that changed an entry it was sent")
        expected = statement_header(self.machine_key, MACHINE_STATEMENT_TYPE)
        if not is_record(added[0]) or added[0].get("protected") != expected:
            raise refuse("whose added entry is not the pinned machine key's")
        errors = statement_errors(answer)
        if errors:
            raise refuse(f"that is invalid: {', '.join(errors)}")
        return cast(Statement, answer)

    def _ask(self, body: dict[str, object]) -> dict[str, object]:
        check_holder_socket(self.socket_path, _LABEL, self._allowed_uids)
        response = request_holder(self.socket_path, {"v": 1, **body}, self.timeout_ms, _LABEL)
        if response.get("ok") is not True:
            error = response.get("error")
            reason = error if isinstance(error, str) else "malformed response"
            raise MachineSignerRefusal(reason, response.get("retryable") is True)
        return response

    def _check_machine_statement(self, statement: object) -> None:
        claims = decode_statement(statement).claims
        if claims is None or claims.get("statement_type") != MACHINE_STATEMENT_TYPE:
            raise SignerSocketError("atrib: the statement is not a machine statement")
        key = claims.get("machine_key")
        if not is_record(key) or key.get("x") != self.machine_key:
            raise SignerSocketError(
                "atrib: the statement names another machine key than the pinned one"
            )

    def _check_certificate(self, value: object, context_id: str) -> DelegationCertificate:
        def refuse(why: str) -> SignerSocketError:
            return SignerSocketError(f"atrib: machine signer returned a certificate {why}")

        errors = delegation_cert_errors(value)
        if errors or not is_record(value):
            raise refuse(f"that is invalid ({', '.join(errors)})")
        if value["principal_key"] != self.machine_key:
            raise refuse("by another key than the pinned machine key")
        if value.get("context_id") != context_id:
            raise refuse("for another context than the run's")
        now = self._now_ms()
        if _certificate_end(value) <= now:
            raise refuse("whose window has ended")
        # The holder sets not_before at most five minutes before its own time;
        # one far ahead of ours is not a certificate this run can use now.
        not_before = value.get("not_before")
        if is_number(not_before) and not_before > now + _MAX_SKEW_MS:
            raise refuse("whose window has not begun")
        return cast(DelegationCertificate, value)


def _certificate_end(cert: Mapping[str, object]) -> float:
    """§1.11.1: a certificate ends at the earlier of ``not_after`` and
    ``scope.expires_at``."""
    not_after = cert.get("not_after")
    end: float = not_after if is_number(not_after) else -math.inf
    scope = cert.get("scope")
    expires_at = scope.get("expires_at") if is_record(scope) else None
    return min(end, expires_at) if is_number(expires_at) else end


def _whole_number(text: str) -> float:
    return to_number(text) if _DIGITS_RE.fullmatch(text) else math.nan


def machine_signer_from_env(env: Mapping[str, str] | None = None) -> MachineSigner | None:
    """Build a machine signer from the environment. Returns None when
    ATRIB_MACHINE_SIGNER_SOCK is unset. Raises ValueError when it is set but
    another setting is missing or invalid, so callers fail closed."""
    environment: Mapping[str, str] = os.environ if env is None else env
    socket_path = environment.get(ATRIB_MACHINE_SIGNER_SOCK_ENV)
    if not socket_path:
        return None
    machine_key = environment.get(ATRIB_MACHINE_SIGNER_PUBKEY_ENV)
    if not machine_key:
        raise ValueError(
            f"atrib: {ATRIB_MACHINE_SIGNER_SOCK_ENV} is set but "
            f"{ATRIB_MACHINE_SIGNER_PUBKEY_ENV} is not; "
            "refusing to ask without a pinned machine key"
        )
    raw_uid = environment.get(ATRIB_MACHINE_SIGNER_UID_ENV)
    uid = _whole_number(raw_uid) if raw_uid else None
    if uid is not None and not uid <= 2**53 - 1:
        raise ValueError(f"atrib: {ATRIB_MACHINE_SIGNER_UID_ENV} must be a non-negative integer")
    raw_timeout = environment.get(ATRIB_MACHINE_SIGNER_TIMEOUT_MS_ENV)
    return MachineSigner(
        socket_path,
        machine_key,
        holder_uid=None if uid is None else int(uid),
        timeout_ms=_whole_number(raw_timeout) if raw_timeout else DEFAULT_MACHINE_TIMEOUT_MS,
    )
