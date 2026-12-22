# SPDX-License-Identifier: Apache-2.0
"""Person-key and machine-key holder clients (D196, D197).

Port of ``packages/verify/test/person-signer.test.ts`` and
``machine-signer.test.ts``. Each test runs a small holder on a real socket
that answers as §1.13.11 or §1.13.12 describes, then rewrites its answers.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import pytest
from cryptography.hazmat.primitives.asymmetric import ec

from atrib import (
    APPROVAL_KEY_REVOCATION_TYPE,
    MACHINE_REVOCATION_TYPE,
    MACHINE_STATEMENT_TYPE,
    PERSON_FREEZE_TYPE,
    MachineSigner,
    MachineSignerRefusal,
    PersonSigner,
    SignerSocketError,
    base64url_encode,
    delegation_cert_hash,
    ed25519_jwk,
    genesis_chain_root,
    get_public_key,
    join_code,
    join_commitment,
    machine_signer_from_env,
    normalize_join_code,
    person_signer_from_env,
    run_context_id,
    sign_record,
    sign_statement,
    statement_errors,
    statement_hash,
    verify_record,
)
from atrib.encoding import base64url_decode
from atrib.signing import _verify_ed25519
from atrib.canon import canonical_signing_input

PERSON_SEED, MACHINE_SEED = bytes([0x31]) * 32, bytes([0x32]) * 32
OTHER_SEED, RUN_SEED = bytes([0x33]) * 32, bytes([0x34]) * 32


def pub(seed: bytes) -> str:
    return base64url_encode(get_public_key(seed))


PERSON, MACHINE, OTHER, RUN = pub(PERSON_SEED), pub(MACHINE_SEED), pub(OTHER_SEED), pub(RUN_SEED)

Answer = dict[str, Any]


class Holder:
    """A holder socket. ``handle`` answers a request; ``raw`` answers with
    exactly these bytes instead, and ``silent`` never answers."""

    def __init__(self, path: str) -> None:
        self.path = path
        self.requests: list[Answer] = []
        self.handle: Callable[[Answer], Answer] = lambda request: {"ok": False, "error": "unset"}
        self.raw: bytes | None = None
        self.silent = threading.Event()
        self.delay_s = 0.0
        self._server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._server.bind(path)
        self._server.listen()
        threading.Thread(target=self._serve, daemon=True).start()

    def _serve(self) -> None:
        while True:
            try:
                conn, _ = self._server.accept()
            except OSError:
                return
            with conn:
                data = b""
                while b"\n" not in data:
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                if b"\n" not in data:
                    continue
                request = json.loads(data)
                self.requests.append(request)
                time.sleep(self.delay_s)
                if self.silent.is_set():
                    conn.settimeout(5)
                    conn.recv(1)  # until the client gives up
                    continue
                answer = self.raw
                if answer is None:
                    answer = json.dumps({"v": 1, **self.handle(request)}).encode() + b"\n"
                try:
                    conn.sendall(answer)
                except OSError:
                    pass

    def ops(self) -> list[object]:
        return [request["op"] for request in self.requests]

    def close(self) -> None:
        self._server.close()


@pytest.fixture
def directory() -> Iterator[str]:
    # AF_UNIX paths are short; pytest's tmp_path can exceed the limit.
    path = tempfile.mkdtemp(prefix="atrib-holder-")
    yield path
    os.chmod(path, 0o700)
    shutil.rmtree(path)


@pytest.fixture
def holder(directory: str) -> Iterator[Holder]:
    running = Holder(os.path.join(directory, "holder.sock"))
    yield running
    running.close()


# ── Person-key holder ────────────────────────────────────────────────


class PersonHolder:
    """A person at a holder, who types what ``typed`` returns."""

    def __init__(self, holder: Holder) -> None:
        self.holder = holder
        self.seed = PERSON_SEED
        self.nonce = bytes([0x44]) * 32
        self.typed: Callable[[str], str] = lambda code: code
        self.claims: Callable[[Answer], Answer] = lambda claims: claims
        self.answer: Callable[[Answer], object] = lambda statement: statement
        self._open: object = None
        holder.handle = self._handle

    def _handle(self, request: Answer) -> Answer:
        if request["op"] == "join-commit":
            self._open = request["commitment"]
            return {"ok": True, "holder_nonce": base64url_encode(self.nonce)}
        if request["op"] == "sign-statement":
            claims = json.loads(base64url_decode(request["payload"]))
        else:
            join = request["join_request"]
            machine_nonce = base64url_decode(request["machine_nonce"])
            commitment = join_commitment(join, machine_nonce)
            if not commitment == request["commitment"] == self._open:
                return {"ok": False, "error": "commitment does not match"}
            code = join_code(commitment, self.nonce, join, machine_nonce)
            if normalize_join_code(self.typed(code)) != code:
                return {"ok": False, "error": "code mismatch"}
            claims = self.claims(
                {
                    "counter": 1,
                    "exp": 1_900_000_000,
                    "machine_key": join["machine_key"],
                    "machine_name": join["machine_name"],
                    "person_key": join["person_key"],
                    "statement_type": MACHINE_STATEMENT_TYPE,
                }
            )
        statement = dict(sign_statement(claims, [self.seed]))
        return {"ok": True, "statement": self.answer(statement)}


@pytest.fixture
def person(holder: Holder) -> PersonHolder:
    return PersonHolder(holder)


def person_signer(person: PersonHolder, **options: Any) -> PersonSigner:
    return PersonSigner(person.holder.path, PERSON, **options)


def join(person: PersonHolder, **changes: object) -> Answer:
    """The joining machine's side and the relay, end to end."""
    request = {
        "machine_key": ed25519_jwk(MACHINE),
        "machine_name": "studio",
        "person_key": ed25519_jwk(PERSON),
        **changes,
    }
    signer = person_signer(person)
    machine_nonce = bytes([0x55]) * 32
    commitment = join_commitment(request, machine_nonce)
    assert signer.join_commit(commitment) == person.nonce
    return dict(signer.join_reveal(commitment, request, machine_nonce))


def test_a_join_returns_a_statement_the_machine_completes(person: PersonHolder) -> None:
    statement = join(person)
    assert len(statement["signatures"]) == 1
    claims = json.loads(base64url_decode(statement["payload"]))
    own = sign_statement(claims, [MACHINE_SEED])
    statement["signatures"] += own["signatures"]
    assert statement_errors(statement) == []


def test_a_wrong_code_is_refused(person: PersonHolder) -> None:
    person.typed = lambda code: "AAAA-AAAA"
    with pytest.raises(SignerSocketError, match="refused: code mismatch"):
        join(person)


def test_a_statement_by_another_key_is_refused(person: PersonHolder) -> None:
    person.seed = OTHER_SEED
    with pytest.raises(SignerSocketError, match="protected header is not"):
        join(person)
    person.claims = lambda c: {**c, "person_key": ed25519_jwk(OTHER)}
    with pytest.raises(SignerSocketError, match="another person key"):
        join(person)


@pytest.mark.parametrize(
    ("claims", "request_changes"),
    [
        ({"machine_name": "laptop"}, {}),
        ({"machine_key": ed25519_jwk(OTHER)}, {}),
        ({}, {"exp": 1_800_000_000}),
        ({}, {"scope": {"tool_names": ["search"]}}),
    ],
)
def test_a_statement_that_does_not_match_the_join_is_refused(
    person: PersonHolder, claims: Answer, request_changes: Answer
) -> None:
    person.claims = lambda c: {**c, **claims}
    with pytest.raises(SignerSocketError, match="does not match the join"):
        join(person, **request_changes)


def rewrite_payload(statement: Answer) -> Answer:
    claims = json.loads(base64url_decode(statement["payload"]))
    text = json.dumps(dict(reversed(claims.items())), separators=(",", ":"))
    return {**statement, "payload": base64url_encode(text.encode())}


@pytest.mark.parametrize(
    ("answer", "message"),
    [
        (lambda s: None, "not an object"),
        (lambda s: {**s, "header": {}}, "members other than payload"),
        (lambda s: {**s, "payload": s["payload"] + "="}, "not canonical base64url"),
        (lambda s: {**s, "payload": "AAAA"}, "not JSON"),
        (rewrite_payload, "not JCS"),
        (lambda s: {**s, "signatures": s["signatures"] * 2}, "exactly one signature entry"),
        (
            lambda s: {**s, "signatures": [{**s["signatures"][0], "header": {}}]},
            "members other than protected and signature",
        ),
        (
            lambda s: {**s, "signatures": [{**s["signatures"][0], "signature": "A" * 86}]},
            "does not verify",
        ),
    ],
)
def test_a_broken_answer_is_refused(
    person: PersonHolder, answer: Callable[[Answer], object], message: str
) -> None:
    person.answer = answer
    with pytest.raises(SignerSocketError, match=message):
        join(person)


def test_a_statement_of_another_type_is_refused(person: PersonHolder) -> None:
    person.claims = lambda c: {**c, "statement_type": MACHINE_REVOCATION_TYPE}
    with pytest.raises(SignerSocketError, match="not of type"):
        join(person)


@pytest.mark.parametrize(
    "changes",
    [
        {"machine_key": {**ed25519_jwk(MACHINE), "d": "AAAA"}},
        {"person_key": {**ed25519_jwk(PERSON), "use": "sig"}},
        {"machine_key": ed25519_jwk(PERSON)},
        {"exp": None},
        {"counter": 1.5},
        {"counter": True},
        {"extra": 1},
        {"nbf": -1},
        {"nbf": None},
        {"nbf": 1_900_000_000},
        {"machine_name": "Studio"},
        {"machine_name": "studio\n"},
    ],
)
def test_malformed_machine_claims_are_refused(person: PersonHolder, changes: Answer) -> None:
    person.claims = lambda c: {**c, **changes}
    with pytest.raises(SignerSocketError, match="malformed machine statement"):
        join(person)


def test_a_reveal_is_checked_before_asking(person: PersonHolder) -> None:
    signer = person_signer(person)
    request: Answer = {
        "machine_key": ed25519_jwk(MACHINE),
        "machine_name": "studio",
        "person_key": ed25519_jwk(PERSON),
    }
    commitment = join_commitment(request, bytes([1]) * 32)
    with pytest.raises(SignerSocketError, match="does not match the join commitment"):
        signer.join_reveal(commitment, request, bytes([2]) * 32)
    request["person_key"] = ed25519_jwk(OTHER)
    with pytest.raises(SignerSocketError, match="another person key"):
        signer.join_reveal(commitment, request, bytes([1]) * 32)
    for bad in ("sha256:XYZ", commitment + "\n"):
        with pytest.raises(SignerSocketError, match="64 lowercase hex"):
            signer.join_commit(bad)
    assert person.holder.requests == []


def test_a_short_holder_nonce_is_refused(person: PersonHolder) -> None:
    person.nonce = bytes(16)
    with pytest.raises(SignerSocketError, match="not 32 bytes"):
        person_signer(person).join_commit("sha256:" + "2" * 64)


def machine_revocation(person: PersonHolder) -> Answer:
    return {
        "counter": 2,
        "machine_key": ed25519_jwk(MACHINE),
        "machine_statement_hash": statement_hash(join(person)),
        "person_key": ed25519_jwk(PERSON),
        "revocation_reason": "compromise",
        "statement_type": MACHINE_REVOCATION_TYPE,
    }


def approval_revocation() -> Answer:
    numbers = ec.generate_private_key(ec.SECP256R1()).public_key().public_numbers()
    return {
        "approval_key": {
            "crv": "P-256",
            "kty": "EC",
            "x": base64url_encode(numbers.x.to_bytes(32, "big")),
            "y": base64url_encode(numbers.y.to_bytes(32, "big")),
        },
        "approval_key_statement_hash": "sha256:" + "4" * 64,
        "counter": 1,
        "person_key": ed25519_jwk(PERSON),
        "revocation_reason": "retirement",
        "statement_type": APPROVAL_KEY_REVOCATION_TYPE,
    }


def test_the_person_key_signs_both_kinds_of_revocation(person: PersonHolder) -> None:
    signer = person_signer(person)
    assert statement_errors(signer.sign_statement(machine_revocation(person))) == []
    assert statement_errors(signer.sign_statement(approval_revocation())) == []


def test_an_answer_over_other_claims_or_by_another_key_is_refused(person: PersonHolder) -> None:
    signer = person_signer(person)
    claims = machine_revocation(person)
    person.answer = lambda s: sign_statement({**claims, "counter": 3}, [PERSON_SEED])
    with pytest.raises(SignerSocketError, match="over other claims"):
        signer.sign_statement(claims)
    person.answer = lambda s: s
    person.seed = OTHER_SEED
    with pytest.raises(SignerSocketError, match="protected header is not"):
        signer.sign_statement(claims)


def test_a_signed_answer_that_is_not_valid_is_refused(person: PersonHolder) -> None:
    claims = {**approval_revocation(), "approval_key": {"crv": "P-256", "kty": "EC", "x": "a", "y": "b"}}
    with pytest.raises(SignerSocketError, match="invalid statement"):
        person_signer(person).sign_statement(claims)


def test_a_refusal_names_the_counter_the_holder_requires(person: PersonHolder) -> None:
    person.holder.raw = b'{"v":1,"ok":false,"error":"counter","counter":3}\n'
    with pytest.raises(SignerSocketError, match=r"refused: counter \(counter 3\)"):
        person_signer(person).sign_statement(approval_revocation())


def test_other_statements_are_refused_before_asking(person: PersonHolder) -> None:
    signer = person_signer(person)
    freeze = {
        "counter": 1,
        "person_key": ed25519_jwk(PERSON),
        "statement_type": PERSON_FREEZE_TYPE,
    }
    for claims, message in (
        (freeze, "signs only machine revocations"),
        ({**approval_revocation(), "signer_key": {}}, "signed by its approval key"),
        ({**approval_revocation(), "person_key": ed25519_jwk(OTHER)}, "another person key"),
        ({**approval_revocation(), "counter": 2**60}, "not canonical JSON"),
    ):
        with pytest.raises(SignerSocketError, match=message):
            signer.sign_statement(claims)
    assert person.holder.requests == []


# ── Machine-key holder ───────────────────────────────────────────────

NOW = 1_797_033_600_000
HOUR = 3_600_000
MINUTE = 60_000
NS = "example-agent"
SESSION = "claude:5f0c7d2e-1111-4222-8333-944455556666"


class MachineHolder:
    def __init__(self, holder: Holder) -> None:
        self.holder = holder
        self.cert: Answer = {}
        self.cert_seed = MACHINE_SEED
        self.signature: Callable[[str], str] = lambda signature: signature
        self.cosigned: Callable[[Answer], object] = lambda statement: statement
        self.public_key = MACHINE
        holder.handle = self._handle

    def _handle(self, request: Answer) -> Answer:
        op = request["op"]
        if op == "public-key":
            return {"ok": True, "machine_key": self.public_key}
        if op == "load-statement":
            return {"ok": True}
        if op == "run-key":
            run = f"{request['namespace']}:{request['session_id']}"
            unsigned = {
                "cert_type": "atrib/delegation-cert/v1",
                "context_id": hashlib.sha256(run.encode()).hexdigest()[:32],
                "not_after": NOW + 48 * HOUR,
                "not_before": NOW - 5 * MINUTE,
                "principal_key": MACHINE,
                "run_pubkey": RUN,
                **self.cert,
            }
            return {"ok": True, "certificate": dict(sign_record(unsigned, self.cert_seed))}
        if op == "sign-run":
            signature = sign_record(request["record"], RUN_SEED)["signature"]
            return {"ok": True, "signature": self.signature(signature)}
        statement = request["statement"]
        claims = json.loads(base64url_decode(statement["payload"]))
        mine = sign_statement(claims, [MACHINE_SEED])["signatures"]
        both = {"payload": statement["payload"], "signatures": statement["signatures"] + mine}
        return {"ok": True, "statement": self.cosigned(both)}


@pytest.fixture
def machine(holder: Holder) -> MachineHolder:
    return MachineHolder(holder)


def machine_signer(
    machine: MachineHolder, now_ms: Callable[[], float] = lambda: NOW
) -> MachineSigner:
    return MachineSigner(machine.holder.path, MACHINE, now_ms=now_ms)


def by_person(machine_key: str = MACHINE) -> Answer:
    claims = {
        "counter": 2,
        "exp": NOW // 1000 + 90 * 86_400,
        "machine_key": ed25519_jwk(machine_key),
        "machine_name": "studio",
        "person_key": ed25519_jwk(PERSON),
        "statement_type": MACHINE_STATEMENT_TYPE,
    }
    return dict(sign_statement(claims, [PERSON_SEED]))


def run_record(**changes: object) -> Answer:
    return {
        "spec_version": "atrib/1.0",
        "creator_key": RUN,
        "chain_root": "sha256:" + "a" * 64,
        "event_type": "https://atrib.dev/v1/types/observation",
        "context_id": run_context_id(NS, SESSION),
        "timestamp": NOW,
        "signature": "",
        **changes,
    }


def test_run_context_id() -> None:
    expected = hashlib.sha256(f"{NS}:{SESSION}".encode()).hexdigest()[:32]
    assert run_context_id(NS, SESSION) == expected
    for namespace, session, message in (
        ("Work Log", SESSION, "namespace"),
        (NS + "\n", SESSION, "namespace"),
        (NS, "", "session id"),
        (NS, "a b", "session id"),
        (NS, "a\n", "session id"),
        (NS, "a" * 257, "session id"),
    ):
        with pytest.raises(ValueError, match=message):
            run_context_id(namespace, session)


def test_public_key_must_be_the_pinned_one(machine: MachineHolder) -> None:
    assert machine_signer(machine).public_key() == MACHINE
    machine.public_key = PERSON
    with pytest.raises(SignerSocketError, match="another key than the pinned"):
        machine_signer(machine).public_key()


def test_run_key_returns_the_runs_certificate(machine: MachineHolder) -> None:
    cert = machine_signer(machine).run_key(NS, SESSION)
    assert cert["context_id"] == run_context_id(NS, SESSION)
    assert (cert["principal_key"], cert["run_pubkey"]) == (MACHINE, RUN)
    assert machine.holder.requests == [
        {"v": 1, "op": "run-key", "namespace": NS, "session_id": SESSION}
    ]


@pytest.mark.parametrize(
    ("changes", "seed", "message"),
    [
        ({"context_id": "f" * 32}, MACHINE_SEED, "another context"),
        ({"principal_key": PERSON}, PERSON_SEED, "another key than the pinned"),
        ({}, OTHER_SEED, "principal_signature_invalid"),
        ({"timestamp": NOW}, MACHINE_SEED, "cert_fields_invalid"),
        ({"not_after": NOW - 1}, MACHINE_SEED, "window has ended"),
        ({"not_after": None}, MACHINE_SEED, "window has ended"),
        ({"scope": {"expires_at": NOW - 1}}, MACHINE_SEED, "window has ended"),
        ({"not_before": NOW + HOUR}, MACHINE_SEED, "not begun"),
    ],
)
def test_a_certificate_that_does_not_fit_is_refused(
    machine: MachineHolder, changes: Answer, seed: bytes, message: str
) -> None:
    machine.cert, machine.cert_seed = changes, seed
    with pytest.raises(SignerSocketError, match=message):
        machine_signer(machine).run_key(NS, SESSION)


@pytest.mark.parametrize(
    "changes",
    [
        {},
        {"event_type": "https://atrib.dev/v1/types/annotation", "annotates": "sha256:" + "c" * 64},
        {"event_type": "https://atrib.dev/v1/types/revision", "revises": "sha256:" + "c" * 64},
    ],
)
def test_a_run_record_is_signed_by_the_run_key(machine: MachineHolder, changes: Answer) -> None:
    signed = machine_signer(machine).sign_run(NS, SESSION, run_record(**changes, signature="old"))
    assert _verify_ed25519(
        base64url_decode(signed["signature"]),
        canonical_signing_input(signed),
        get_public_key(RUN_SEED),
    )
    assert verify_record(signed, now_ms=NOW)
    # A cold call asks for the certificate it checks the key against.
    assert machine.holder.ops() == ["run-key", "sign-run"]
    assert machine.holder.requests[1]["record"]["signature"] == ""


@pytest.mark.parametrize(
    ("changes", "message"),
    [
        ({"principal_key": MACHINE}, "principal_key is not one"),
        ({"signers": []}, "signers is not one"),
        ({"event_type": "https://atrib.dev/v1/types/transaction"}, "transaction"),
        ({"event_type": "key_revocation"}, "key_revocation"),
        ({"event_type": "https://atrib.dev/v1/types/key_revocation"}, "key_revocation"),
        ({"context_id": "b" * 32}, "context"),
        ({"timestamp": NOW - 10 * MINUTE}, "five minutes"),
        ({"timestamp": float("nan")}, "five minutes"),
        ({"timestamp": None}, "five minutes"),
    ],
)
def test_a_record_the_holder_would_refuse_is_not_sent(
    machine: MachineHolder, changes: Answer, message: str
) -> None:
    with pytest.raises(SignerSocketError, match=message):
        machine_signer(machine).sign_run(NS, SESSION, run_record(**changes))
    assert machine.holder.requests == []


def test_a_record_by_another_key_is_refused(machine: MachineHolder) -> None:
    with pytest.raises(SignerSocketError, match="not the run key"):
        machine_signer(machine).sign_run(NS, SESSION, run_record(creator_key=OTHER))
    assert machine.holder.ops() == ["run-key"]


@pytest.mark.parametrize(
    ("first", "later_by"),
    [
        # Inside the holder's ten-minute live margin.
        ({}, 48 * HOUR - 5 * MINUTE),
        # Past the end of the cached certificate.
        ({"not_after": NOW + MINUTE}, 2 * MINUTE),
    ],
)
def test_a_certificate_near_its_end_is_asked_for_again(
    machine: MachineHolder, first: Answer, later_by: int
) -> None:
    clock = [NOW]
    signer = machine_signer(machine, lambda: clock[0])
    machine.cert = first
    signer.run_key(NS, SESSION)
    clock[0] = NOW + later_by
    machine.cert = {"not_after": clock[0] + 48 * HOUR}
    signer.sign_run(NS, SESSION, run_record(timestamp=clock[0]))
    signer.sign_run(NS, SESSION, run_record(timestamp=clock[0]))
    assert machine.holder.ops() == ["run-key", "run-key", "sign-run", "sign-run"]


def test_a_record_outside_the_certificate_window_is_refused(machine: MachineHolder) -> None:
    machine.cert = {"not_before": NOW + MINUTE}
    with pytest.raises(SignerSocketError, match="certificate's window"):
        machine_signer(machine).sign_run(NS, SESSION, run_record())


def test_a_genesis_hash_must_name_the_runs_certificate(machine: MachineHolder) -> None:
    signer = machine_signer(machine)
    cert_hash = delegation_cert_hash(signer.run_key(NS, SESSION))
    genesis = genesis_chain_root(run_context_id(NS, SESSION))
    with pytest.raises(SignerSocketError, match="not the run certificate"):
        signer.sign_run(
            NS,
            SESSION,
            run_record(chain_root=genesis, delegation_cert_hash="sha256:" + "0" * 64),
        )
    with pytest.raises(SignerSocketError, match="only a genesis record"):
        signer.sign_run(NS, SESSION, run_record(delegation_cert_hash=cert_hash))
    signed = signer.sign_run(
        NS, SESSION, run_record(chain_root=genesis, delegation_cert_hash=cert_hash)
    )
    assert signed["signature"]


@pytest.mark.parametrize(
    ("signature", "message"),
    [("BwcH" * 21 + "Bw", "does not verify"), ("AAAA", "not 64 bytes")],
)
def test_a_signature_that_does_not_verify_is_refused(
    machine: MachineHolder, signature: str, message: str
) -> None:
    machine.signature = lambda _: signature
    with pytest.raises(SignerSocketError, match=message):
        machine_signer(machine).sign_run(NS, SESSION, run_record())


def test_cosign_completes_a_machine_statement(machine: MachineHolder) -> None:
    both = machine_signer(machine).cosign(by_person())
    assert len(both["signatures"]) == 2
    assert statement_errors(both) == []


def swap_person_entry(statement: Answer) -> Answer:
    first, second = statement["signatures"]
    return {**statement, "signatures": [{**first, "signature": second["signature"]}, second]}


def add_another_keys_entry(statement: Answer) -> Answer:
    claims = json.loads(base64url_decode(statement["payload"]))
    other = sign_statement(claims, [OTHER_SEED])["signatures"]
    return {**statement, "signatures": [statement["signatures"][0], *other]}


@pytest.mark.parametrize(
    ("cosigned", "message"),
    [
        (lambda s: {**s, "payload": s["payload"] + "A"}, "other claims"),
        (lambda s: {**s, "signatures": s["signatures"][:1]}, "exactly one added entry"),
        (swap_person_entry, "changed an entry"),
        (add_another_keys_entry, "not the pinned machine key"),
        (lambda s: {**s, "signatures": s["signatures"][::-1]}, "that is invalid"),
    ],
)
def test_a_cosigned_answer_that_changed_more_is_refused(
    machine: MachineHolder, cosigned: Callable[[Answer], object], message: str
) -> None:
    machine.cosigned = cosigned
    with pytest.raises(SignerSocketError, match=message):
        machine_signer(machine).cosign(by_person())


def test_only_a_statement_for_the_pinned_machine_is_sent(machine: MachineHolder) -> None:
    signer = machine_signer(machine)
    both = signer.cosign(by_person())
    signer.load_statement(both, [])
    assert machine.holder.requests[-1] == {
        "v": 1,
        "op": "load-statement",
        "statement": both,
        "chain": [],
    }
    sent = len(machine.holder.requests)
    with pytest.raises(SignerSocketError, match="another machine key"):
        signer.cosign(by_person(OTHER))
    with pytest.raises(SignerSocketError, match="another machine key"):
        signer.load_statement(by_person(OTHER), [])
    with pytest.raises(SignerSocketError, match="invalid: statement_malformed"):
        signer.load_statement(by_person(), [])
    with pytest.raises(SignerSocketError, match="not a machine statement"):
        signer.cosign({"payload": "e30", "signatures": []})
    assert len(machine.holder.requests) == sent


def test_a_refusal_says_whether_to_retry(machine: MachineHolder) -> None:
    machine.holder.raw = b'{"v":1,"ok":false,"error":"not_ready","retryable":true}\n'
    with pytest.raises(MachineSignerRefusal, match="not_ready") as ready:
        machine_signer(machine).public_key()
    assert ready.value.retryable is True
    machine.holder.raw = b'{"v":1,"ok":false,"error":"scope"}\n'
    with pytest.raises(MachineSignerRefusal) as final:
        machine_signer(machine).public_key()
    assert (final.value.reason, final.value.retryable) == ("scope", False)


# ── Socket and configuration ─────────────────────────────────────────

COMMITMENT = "sha256:" + "5" * 64


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (b'{"v":2,"ok":true}\n', "not a v1 object"),
        (b'{"v":true,"ok":true}\n', "not a v1 object"),
        (b"[]\n", "not a v1 object"),
        (b"nope\n", "not JSON"),
        (b'{"v":1,"pad":"' + b"a" * 70_000 + b'"}\n', "too large"),
        (b"", "without answering"),
    ],
)
def test_a_response_outside_the_framing_is_refused(
    person: PersonHolder, raw: bytes, message: str
) -> None:
    person.holder.raw = raw
    with pytest.raises(SignerSocketError, match=message):
        person_signer(person).join_commit(COMMITMENT)


def test_a_holder_that_does_not_answer_times_out(person: PersonHolder) -> None:
    person.holder.silent.set()
    with pytest.raises(SignerSocketError, match="timed out after 50ms"):
        person_signer(person, timeout_ms=50).join_commit(COMMITMENT)


def test_a_very_long_timeout_still_waits(person: PersonHolder) -> None:
    person.holder.delay_s = 0.03
    assert len(person_signer(person, timeout_ms=2**60).join_commit(COMMITMENT)) == 32


@pytest.mark.parametrize("mode", [0o777, 0o770, 0o702])
def test_a_directory_others_can_write_is_refused(
    person: PersonHolder, machine: MachineHolder, directory: str, mode: int
) -> None:
    os.chmod(directory, mode)
    with pytest.raises(SignerSocketError, match="writable by group or others"):
        person_signer(person).join_commit(COMMITMENT)
    with pytest.raises(SignerSocketError, match="writable by group or others"):
        machine_signer(machine).public_key()


def test_a_symbolic_link_and_a_missing_socket_are_refused(
    person: PersonHolder, directory: str
) -> None:
    link = os.path.join(directory, "link.sock")
    os.symlink(person.holder.path, link)
    with pytest.raises(SignerSocketError, match="symbolic link"):
        PersonSigner(link, PERSON).join_commit(COMMITMENT)
    with pytest.raises(SignerSocketError, match="^atrib: person signer socket: "):
        PersonSigner(os.path.join(directory, "none.sock"), PERSON).join_commit(COMMITMENT)


@pytest.mark.skipif(
    not hasattr(os, "getuid") or os.getuid() != 0, reason="only root can change a file's owner"
)
def test_a_socket_another_account_owns_is_refused(machine: MachineHolder, directory: str) -> None:
    path = machine.holder.path
    os.chown(path, 4242, 4242)
    with pytest.raises(SignerSocketError, match="socket belongs to another account"):
        machine_signer(machine).public_key()
    assert MachineSigner(path, MACHINE, holder_uid=4242).public_key() == MACHINE
    with pytest.raises(SignerSocketError, match="socket belongs to another account"):
        PersonSigner(path, PERSON).join_commit(COMMITMENT)
    os.chown(path, 0, 0)
    os.chown(directory, 65534, 65534)
    with pytest.raises(SignerSocketError, match="directory belongs to another account"):
        machine_signer(machine).public_key()
    os.chown(directory, 0, 0)


@pytest.mark.parametrize("key", ["abc", PERSON + "=", PERSON[:-1] + "!", ""])
def test_a_pinned_key_must_be_32_canonical_bytes(key: str) -> None:
    with pytest.raises(ValueError, match="32 bytes"):
        PersonSigner("/x.sock", key)
    with pytest.raises(ValueError, match="32 bytes"):
        MachineSigner("/x.sock", key)


@pytest.mark.parametrize("timeout_ms", [0, -1, float("nan"), float("inf")])
def test_a_timeout_must_be_a_positive_number(timeout_ms: float) -> None:
    with pytest.raises(ValueError, match="positive number"):
        PersonSigner("/x.sock", PERSON, timeout_ms=timeout_ms)
    with pytest.raises(ValueError, match="positive number"):
        MachineSigner("/x.sock", MACHINE, timeout_ms=timeout_ms)


def test_person_signer_from_env() -> None:
    env = {"ATRIB_PERSON_SIGNER_SOCK": "/x.sock"}
    assert person_signer_from_env({}) is None
    with pytest.raises(ValueError, match="ATRIB_PERSON_SIGNER_PUBKEY"):
        person_signer_from_env(env)
    env["ATRIB_PERSON_SIGNER_PUBKEY"] = PERSON
    signer = person_signer_from_env(env)
    assert signer is not None
    assert (signer.person_key, signer.timeout_ms) == (PERSON, 120_000)
    with pytest.raises(ValueError, match="positive number"):
        person_signer_from_env({**env, "ATRIB_PERSON_SIGNER_TIMEOUT_MS": "soon"})


def test_machine_signer_from_env() -> None:
    env = {"ATRIB_MACHINE_SIGNER_SOCK": "/x.sock"}
    assert machine_signer_from_env({}) is None
    with pytest.raises(ValueError, match="pinned machine key"):
        machine_signer_from_env(env)
    env["ATRIB_MACHINE_SIGNER_PUBKEY"] = MACHINE
    signer = machine_signer_from_env(
        {**env, "ATRIB_MACHINE_SIGNER_UID": "499", "ATRIB_MACHINE_SIGNER_TIMEOUT_MS": "2000"}
    )
    assert signer is not None
    assert (signer.machine_key, signer.timeout_ms) == (MACHINE, 2000)
    for uid in ("-1", " ", "1e3", "0x10", "9" * 400):
        with pytest.raises(ValueError, match="non-negative"):
            machine_signer_from_env({**env, "ATRIB_MACHINE_SIGNER_UID": uid})
    for timeout in ("soon", "0", "1.5"):
        with pytest.raises(ValueError, match="positive number"):
            machine_signer_from_env({**env, "ATRIB_MACHINE_SIGNER_TIMEOUT_MS": timeout})
