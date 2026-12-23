# SPDX-License-Identifier: Apache-2.0
"""Inputs an independent review got past the port, each pinned here."""

from __future__ import annotations

import base64
import io
import os
import subprocess
import sys
import threading
import time
from collections.abc import Callable
from pathlib import Path

import pytest
import rfc8785
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

import atrib
from atrib import verify
from atrib._ed25519 import _P, _SMALL_ORDER_Y, ed25519_ok
from atrib._warn import Warnings
from atrib.submission import SubmissionQueue, _TlsContext, normalize_log_endpoint

KEY = bytes(range(32))
OTHER_KEY = bytes([7] * 32)
CONTEXT = "ab" * 16
ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


def pub(key: bytes) -> str:
    return atrib.base64url_encode(atrib.get_public_key(key))


def respell(key: str) -> str:
    """Another base64url spelling of the same bytes."""
    alias = key[:-1] + ALPHABET[ALPHABET.index(key[-1]) + 1]
    assert atrib.base64url_decode(alias) == atrib.base64url_decode(key)
    return alias


def record(**fields: object) -> dict[str, object]:
    return {
        "spec_version": "atrib/1.0",
        "content_id": "sha256:" + "ab" * 32,
        "creator_key": pub(KEY),
        "chain_root": atrib.genesis_chain_root(CONTEXT),
        "event_type": atrib.EVENT_TYPE_OBSERVATION_URI,
        "context_id": CONTEXT,
        "timestamp": 1_767_225_600_000,
        **fields,
    }


# ── small-order and non-canonical public keys ────────────────────────────


@pytest.mark.parametrize("y", [*sorted(_SMALL_ORDER_Y), _P, _P + 1])
@pytest.mark.parametrize("sign_bit", [0, 1])
def test_small_order_keys_never_verify(y: int, sign_bit: int) -> None:
    key = (y | sign_bit << 255).to_bytes(32, "little")
    identity = (1).to_bytes(32, "little")
    for message in (b"", b"a", b"b", b"c", b"d", b"e", b"f", b"g"):
        assert ed25519_ok(identity + bytes(32), message, key) is False


def test_a_record_nobody_signed_is_rejected() -> None:
    identity = (1).to_bytes(32, "little")
    forged = record(
        creator_key=atrib.base64url_encode(identity),
        signature=atrib.base64url_encode(identity + bytes(32)),
    )
    assert atrib.verify_record(forged) is False
    assert verify.verify_record(forged)["valid"] is False


# ── verifier ─────────────────────────────────────────────────────────────


@pytest.mark.parametrize("side", ["args", "result"])
def test_a_null_commitment_matches_no_body(side: str) -> None:
    signed = atrib.sign_record(record(**{f"{side}_hash": None, f"{side}_salt": 5}), KEY)
    digest = f"sha256:{atrib.record_hash_hex(signed)}"
    result = verify.verify_handoff_claims(
        [{"record_hash": digest, "record": signed, side: {"anything": True}}],
        require_body=True,
        require_body_commitment=True,
    )
    assert result["all_accepted"] is False


@pytest.mark.parametrize(
    "fields",
    [
        {"spec_version": "bogus/9"},
        {"context_id": "nope"},
        {"timestamp": 99_999_999_999_999},
    ],
)
def test_transactions_get_every_verification_step(fields: dict[str, object]) -> None:
    good = atrib.sign_transaction_record(
        record(event_type=atrib.EVENT_TYPE_TRANSACTION_URI), KEY
    )
    assert verify.verify_record(good)["valid"] is True
    bad = atrib.sign_transaction_record(
        record(event_type=atrib.EVENT_TYPE_TRANSACTION_URI, **fields), KEY
    )
    assert verify.verify_record(bad)["valid"] is False


def test_one_key_under_two_spellings_is_one_signer() -> None:
    unsigned = record(event_type=atrib.EVENT_TYPE_TRANSACTION_URI)
    mine = atrib.sign_transaction_record(unsigned, KEY)["signers"][0]
    alias = {"creator_key": respell(mine["creator_key"]), "signature": mine["signature"]}
    doubled = atrib.sign_transaction_record(unsigned, KEY, [alias])
    result = verify.verify_record(doubled, trusted_creator_keys=[pub(KEY), alias["creator_key"]])
    assert result["cross_attestation"]["signers_valid"] == 1
    assert result["cross_attestation"]["signers_trusted"] == 1
    assert result["cross_attestation"]["missing"] is True

    other = atrib.sign_transaction_attestation(doubled, OTHER_KEY)
    genuine = atrib.sign_transaction_record(unsigned, KEY, [other])
    result = verify.verify_record(genuine, trusted_creator_keys=[pub(KEY), pub(OTHER_KEY)])
    assert result["cross_attestation"]["signers_valid"] == 2
    assert verify.is_trusted_cross_attested(result["cross_attestation"]) is True


def signature_ok(candidate: dict[str, object]) -> bool:
    plain = atrib.verify_record(candidate)
    assert verify.verify_record(candidate)["signatureOk"] is plain
    return plain


def test_a_record_signed_under_a_respelled_key_does_not_verify() -> None:
    signed = atrib.sign_record(record(), KEY)
    assert signature_ok(signed)
    assert not signature_ok({**signed, "signature": respell(str(signed["signature"]))})

    body = record(creator_key=respell(pub(KEY)))
    raw = Ed25519PrivateKey.from_private_bytes(KEY).sign(rfc8785.dumps(body))
    assert not signature_ok({**body, "signature": atrib.base64url_encode(raw)})


def test_a_respelled_signer_entry_does_not_count() -> None:
    unsigned = record(event_type=atrib.EVENT_TYPE_TRANSACTION_URI)
    other = atrib.sign_transaction_attestation(unsigned, OTHER_KEY)
    respelled = {**other, "signature": respell(str(other["signature"]))}
    signed = atrib.sign_transaction_record(unsigned, KEY, [respelled])
    assert verify.verify_record(signed)["cross_attestation"]["signers_valid"] == 1

    mine = signed["signers"][0]
    broken = {**mine, "signature": respell(mine["signature"])}
    assert not signature_ok({**signed, "signers": [broken]})
    renamed = {**mine, "creator_key": respell(mine["creator_key"])}
    assert not signature_ok({**signed, "signers": [renamed]})


def test_a_broken_creator_entry_does_not_mask_a_good_one() -> None:
    signed = atrib.sign_transaction_record(
        record(event_type=atrib.EVENT_TYPE_TRANSACTION_URI), KEY
    )
    good = signed["signers"][0]
    broken: list[object] = [
        {"creator_key": good["creator_key"], "signature": "A" * 86},
        {"creator_key": good["creator_key"], "signature": 5},
        {"creator_key": good["creator_key"]},
    ]
    assert signature_ok({**signed, "signers": [None, *broken, good]})
    # The record is untrusted, so only the first eight creator entries count.
    assert signature_ok({**signed, "signers": [broken[0]] * 7 + [good]})
    assert not signature_ok({**signed, "signers": [broken[0]] * 8 + [good]})
    assert not signature_ok({**signed, "signers": broken})
    # Entries for other keys do not use up the eight.
    others = [{**good, "creator_key": pub(OTHER_KEY)}] * 8
    assert signature_ok({**signed, "signers": [*others, good]})


def test_a_respelled_certificate_signature_does_not_verify() -> None:
    # It would give the certificate a second hash that no revocation names.
    cert = atrib.issue_delegation_certificate(
        KEY, run_pubkey=pub(OTHER_KEY), not_after=4_000_000_000_000
    )
    assert atrib.delegation_cert_errors(cert) == []
    alias = {**cert, "signature": respell(str(cert["signature"]))}
    assert atrib.delegation_cert_hash(alias) != atrib.delegation_cert_hash(cert)
    assert atrib.delegation_cert_signature_verifies(alias) is False
    assert atrib.delegation_cert_errors(alias) != []


def test_a_respelled_key_does_not_miss_its_revocation() -> None:
    revocation = {
        "event_type": "key_revocation",
        "log_index": 5,
        "revocation_reason": "compromise",
    }
    for revoked, asked in [
        (pub(KEY), respell(pub(KEY))),
        (respell(pub(KEY)), pub(KEY)),
        (pub(KEY), pub(KEY)),
    ]:
        registry = atrib.build_revocation_registry([{**revocation, "revoked_key": revoked}])
        assert atrib.apply_revocation(asked, 9, "ok", registry) == "revoked_after_revocation"
        assert atrib.apply_revocation(asked, 5, "ok", registry) == "ok"
        assert atrib.apply_revocation(pub(OTHER_KEY), 9, "ok", registry) == "ok"


def _respelled_principal(principal: bytes, run_pubkey: str) -> dict[str, object]:
    """The principal signs its own certificate, so it can choose the spelling."""
    cert = atrib.issue_delegation_certificate(
        principal, run_pubkey=run_pubkey, not_after=4_000_000_000_000
    )
    body: dict[str, object] = {k: v for k, v in cert.items() if k != "signature"}
    body["principal_key"] = respell(pub(principal))
    signature = Ed25519PrivateKey.from_private_bytes(principal).sign(rfc8785.dumps(body))
    return {**body, "signature": atrib.base64url_encode(signature)}


def test_a_certificate_with_a_respelled_principal_is_malformed() -> None:
    # Otherwise it would miss the principal's revocation and the depth rule.
    cert = _respelled_principal(KEY, pub(OTHER_KEY))
    assert atrib.delegation_cert_signature_verifies(cert) is False
    assert atrib.delegation_cert_errors(cert) == ["principal_key_malformed"]
    genesis = atrib.sign_record(
        atrib.with_delegation_cert_hash(record(creator_key=pub(OTHER_KEY)), cert), OTHER_KEY
    )
    outcome = atrib.evaluate_delegation(genesis, genesis, [cert], revoked_keys={pub(KEY)})
    assert outcome["cert_valid"] is False


def test_a_revoked_key_counts_in_any_spelling() -> None:
    cert = atrib.issue_delegation_certificate(
        KEY, run_pubkey=pub(OTHER_KEY), not_after=4_000_000_000_000
    )
    genesis = atrib.sign_record(
        atrib.with_delegation_cert_hash(record(creator_key=pub(OTHER_KEY)), cert), OTHER_KEY
    )
    for name in (pub(KEY), respell(pub(KEY))):
        outcome = atrib.evaluate_delegation(genesis, genesis, [cert], revoked_keys={name})
        assert outcome["revoked"] is True
        outcome = atrib.evaluate_delegation(genesis, genesis, [cert], unresolved_keys={name})
        assert outcome["revoked"] is None


def test_a_respelled_revoked_key_still_revokes() -> None:
    run_key = pub(OTHER_KEY)
    cert = atrib.issue_delegation_certificate(KEY, run_pubkey=run_key, not_after=4_000_000_000_000)
    fields: dict[str, object] = {
        "event_type": atrib.EVENT_TYPE_KEY_REVOCATION_URI,
        "revoked_key": respell(run_key),
        "revocation_reason": "compromise",
    }
    by_principal = atrib.sign_record(
        record(**fields, delegation_cert_hash=atrib.delegation_cert_hash(cert)), KEY
    )
    by_itself = atrib.sign_record(record(**{**fields, "creator_key": run_key}), OTHER_KEY)
    for revocation in (by_principal, by_itself):
        resolved = atrib.resolve_delegation_revocations(
            [{"record": revocation, "log_index": 12}], [cert]
        )
        assert resolved["revoked_keys"] == {run_key}
        assert resolved["accepted"][0]["revoked_key"] == run_key
    assert atrib.evaluate_revoker_authorization({"revocation_reason": "compromise"}, [])[
        "authorized"
    ] is False


def test_deep_nesting_is_an_invalid_record_not_an_exception() -> None:
    nested: object = 1
    for _ in range(100_000):
        nested = [nested]
    assert atrib.verify_record(record(signature="A" * 86, extra=nested)) is False


def test_inclusion_check_never_raises() -> None:
    assert verify.verify_inclusion(0, 2.0, bytes(32), [bytes(32)], bytes(32)) is False  # type: ignore[arg-type]


# ── keys ─────────────────────────────────────────────────────────────────


def test_padded_seeds_still_resolve(tmp_path: Path) -> None:
    padded = base64.urlsafe_b64encode(KEY).decode()
    assert padded.endswith("=")
    resolved = atrib.resolve_key({"ATRIB_PRIVATE_KEY": padded})
    assert resolved is not None and resolved.private_key == KEY


# ── submission ───────────────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("given", "posted_to"),
    [
        ("https://log.atrib.dev", "https://log.atrib.dev/v1/entries"),
        ("https://log.atrib.dev/", "https://log.atrib.dev/v1/entries"),
        ("https://log.atrib.dev/v1", "https://log.atrib.dev/v1/entries"),
        ("https://log.atrib.dev/v1/", "https://log.atrib.dev/v1/entries"),
        ("https://log.atrib.dev/v1/entries", "https://log.atrib.dev/v1/entries"),
        ("https://log.atrib.dev/v1/entries/", "https://log.atrib.dev/v1/entries"),
        ("http://LOCALHOST:80", "http://localhost/v1/entries"),
        ("http://h/proxy", "http://h/proxy/v1/entries"),
        ("http://h/custom/entries?k=1", "http://h/custom/entries?k=1"),
        ("not a url", "not a url"),
    ],
)
def test_normalize_log_endpoint(given: str, posted_to: str) -> None:
    assert normalize_log_endpoint(given) == posted_to


def test_default_client_posts_to_the_entries_url(tmp_path: Path) -> None:
    client = atrib.AtribClient(
        daemon_mode="off",
        env={"ATRIB_PRIVATE_KEY": atrib.base64url_encode(KEY)},
        mirror_write_path=str(tmp_path / "m.jsonl"),
        mirror_read_path=str(tmp_path / "m.jsonl"),
    )
    posted: list[str] = []
    original = SubmissionQueue._post_once

    def capture(self: SubmissionQueue, job: object, hash_hex: str) -> tuple[str, int | None]:
        posted.append(self._endpoint)
        return "permanent", 404

    SubmissionQueue._post_once = capture  # type: ignore[method-assign,assignment]
    try:
        client.attest({"what": "x"})
        client.flush(5)
    finally:
        SubmissionQueue._post_once = original  # type: ignore[method-assign]
    assert posted == [atrib.DEFAULT_LOG_ENDPOINT]


@pytest.mark.skipif(not hasattr(os, "fork"), reason="needs fork")
@pytest.mark.filterwarnings("ignore:.*fork.*:DeprecationWarning")
def test_a_forked_child_can_still_submit(monkeypatch: pytest.MonkeyPatch) -> None:
    release = threading.Event()
    busy = threading.Event()

    def post(self: SubmissionQueue, job: object, hash_hex: str) -> tuple[str, int | None]:
        busy.set()
        release.wait(10)
        return "accepted", 200

    monkeypatch.setattr(SubmissionQueue, "_post_once", post)
    queue = SubmissionQueue("http://log.test")
    signed = atrib.sign_record(record(), KEY)
    queue.submit(signed)
    assert busy.wait(5)  # the parent forks while its sender is mid-request
    pid = os.fork()
    if pid == 0:
        status = 1
        try:
            release.set()
            queue.submit(signed)
            started = time.monotonic()
            queue.flush(5)
            status = 0 if time.monotonic() - started < 4 else 2
        finally:
            os._exit(status)
    _, wait_status = os.waitpid(pid, 0)
    release.set()
    queue.flush(5)
    assert os.waitstatus_to_exitcode(wait_status) == 0


def test_no_tls_context_is_loaded_once_exit_begins() -> None:
    tls = _TlsContext()
    assert tls.get() is tls.get()
    loaded = tls.get()
    tls.close()
    assert tls.get() is loaded  # an exit handler can still flush
    never_loaded = _TlsContext()
    never_loaded.close()
    with pytest.raises(RuntimeError):
        never_loaded.get()


@pytest.mark.skipif(not hasattr(os, "fork"), reason="needs fork")
@pytest.mark.filterwarnings("ignore:.*fork.*:DeprecationWarning")
def test_a_fork_during_a_clients_first_write_does_not_lock_the_child(tmp_path: Path) -> None:
    client = atrib.AtribClient(daemon_mode="off", env={}, mirror_write_path=str(tmp_path / "m"))
    with client._queues_lock:
        pid = os.fork()
        if pid == 0:
            os._exit(0 if client._queues_lock.acquire(timeout=2) else 1)
    _, wait_status = os.waitpid(pid, 0)
    assert os.waitstatus_to_exitcode(wait_status) == 0


_EXIT_WHILE_WARNING = """
import atexit, select, threading, time

exiting = threading.Event()


@atexit.register  # before atrib is imported, so it runs after atrib's handlers
def last_handler():
    exiting.set()
    time.sleep(0.2)


def fill_stderr():  # until a warning is stuck inside print
    while select.select([], [2], [], 0.1)[1]:
        pass
    print("stuck", flush=True)


import urllib.request
import atrib
from atrib import submission

atexit.register(fill_stderr)  # runs first


def offline(*args, **kwargs):
    raise OSError("offline")


urllib.request.urlopen = offline
submission._TLS.get()
submission._INITIAL_BACKOFF_S = 0
queue = atrib.SubmissionQueue("http://log.test")
for _ in range(4000):  # their warnings overfill the pipe
    queue.submit({"event_type": "x"})
"""


@pytest.mark.skipif(sys.platform == "win32", reason="select needs a socket on Windows")
def test_exit_does_not_abort_while_a_background_thread_warns() -> None:
    env = {k: v for k, v in os.environ.items() if k != "PYTHONUNBUFFERED"}
    env["PYTHONPATH"] = os.pathsep.join(p for p in sys.path if p)
    child = subprocess.Popen(
        [sys.executable, "-c", _EXIT_WHILE_WARNING],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        env=env,
    )
    try:
        assert child.stdout is not None
        assert child.stdout.readline() == b"stuck\n"
        time.sleep(0.5)  # the main thread is now exiting
        _, stderr = child.communicate(timeout=20)
    finally:
        child.kill()
        child.communicate()
    assert (child.returncode, b"Fatal" in stderr) == (0, False)


def _in_thread(work: Callable[[], None]) -> None:
    thread = threading.Thread(target=work)
    thread.start()
    thread.join(10)
    assert not thread.is_alive()


def test_warnings_from_background_threads_stop_once_exit_begins(
    capsys: pytest.CaptureFixture[str],
) -> None:
    warn = Warnings()
    _in_thread(lambda: warn("before"))
    warn.close()
    _in_thread(lambda: warn("background"))
    warn("exit handler")
    assert capsys.readouterr().err == "before\nexit handler\n"


class _BlockedStderr:
    def __init__(self) -> None:
        self.entered = threading.Event()
        self.release = threading.Event()

    def write(self, text: str) -> int:
        self.entered.set()
        self.release.wait(10)
        return len(text)


def test_a_blocked_stderr_holds_up_neither_exit_nor_the_main_thread(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("atrib._warn._EXIT_WAIT_S", 0.1)
    stderr = _BlockedStderr()
    monkeypatch.setattr(sys, "stderr", stderr)
    warn = Warnings()
    stuck = threading.Thread(target=warn, args=("stuck",))
    stuck.start()
    assert stderr.entered.wait(5)
    monkeypatch.setattr(sys, "stderr", io.StringIO())
    _in_thread(lambda: warn("another thread"))
    _in_thread(warn.close)
    assert stuck.is_alive()
    stderr.release.set()
    stuck.join()


def test_a_broken_stderr_does_not_reach_the_caller(monkeypatch: pytest.MonkeyPatch) -> None:
    class Broken:
        def write(self, text: str) -> int:
            raise OSError("closed")

    monkeypatch.setattr(sys, "stderr", Broken())
    Warnings()("ignored")
