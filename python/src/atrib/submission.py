# SPDX-License-Identifier: Apache-2.0
"""Non-blocking log submission (§5.3.5, §2.6.1).

Port of the ``@atrib/mcp`` submission queue contract: submission is always
non-blocking (a background thread), failures never propagate, retry is
exponential backoff with max 3 attempts inside a 30-second window, and
proof bundles cache keyed by bare-hex record_hash. The POST body is the
bare signed record — never the mirror envelope (§5.9.4).

An optional durable outbox (D191, ``submission_outbox.py``) persists each
record before its first attempt and removes it once the log confirms it with
a well-formed proof or refuses the record itself (400, 413, 422). A queue
resends what earlier processes left behind when it is created and at most
once a minute while it submits. All outbox I/O runs on background threads.
"""

from __future__ import annotations

import atexit
import json
import os
import ssl
import sys
import threading
import time
import urllib.error
import urllib.request
import weakref
from collections import deque
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from functools import partial
from typing import Protocol, cast
from urllib.parse import urlsplit, urlunsplit

from .hashes import record_hash_hex
from .submission_outbox import (
    ClaimedOutboxEntry,
    SubmissionOutbox,
    SubmissionOutboxEntry,
)
from .types import EVENT_TYPE_TRANSACTION_URI, AtribRecord

DEFAULT_LOG_ENDPOINT = "https://log.atrib.dev/v1/entries"
_MAX_RETRIES = 3
_INITIAL_BACKOFF_S = 1.0
_MAX_WINDOW_S = 30.0
_RESEND_TIMEOUT_S = 10.0
_RESEND_INTERVAL_S = 60.0
# §2.6.1 statuses that refuse the record itself: malformed or invalid (400),
# too large (413), unprocessable (422). No retry can change the answer.
_RECORD_REFUSED_STATUSES = frozenset({400, 413, 422})


def _is_well_formed_proof(payload: object) -> bool:
    """The TS queue's proof-bundle shape check (§2.6.2)."""
    if not isinstance(payload, dict):
        return False
    log_index = payload.get("log_index")
    proof = payload.get("inclusion_proof")
    return (
        isinstance(log_index, int)
        and not isinstance(log_index, bool)
        and log_index >= 0
        and isinstance(payload.get("checkpoint"), str)
        and isinstance(proof, list)
        and all(isinstance(item, str) for item in proof)
        and isinstance(payload.get("leaf_hash"), str)
    )


def normalize_log_endpoint(endpoint: str) -> str:
    """The §2.6.1 submission URL for a log origin, its ``/v1`` base or the full
    entries URL. The result also names the outbox subdirectory (D191), so a
    bare origin with a plain hostname gives what the TypeScript helper gives."""
    try:
        url = urlsplit(endpoint)
        port = url.port
    except ValueError:
        return endpoint
    if not url.scheme or not url.hostname:
        return endpoint
    path = url.path.rstrip("/")
    if path.endswith("/entries"):
        return endpoint if path == url.path else urlunsplit(url._replace(path=path))
    path = f"{path}/entries" if path.endswith("/v1") else f"{path}/v1/entries"
    host = f"[{url.hostname}]" if ":" in url.hostname else url.hostname
    if port is not None and port != {"http": 80, "https": 443}.get(url.scheme):
        host = f"{host}:{port}"
    userinfo, at, _ = url.netloc.rpartition("@")
    return urlunsplit((url.scheme, f"{userinfo}{at}{host}", path, url.query, url.fragment))


class _TlsContext:
    """One TLS context for every submission thread.

    Loading the CA store runs in OpenSSL without the GIL. If the process exits
    while a background thread is there, OpenSSL's own exit handler frees what
    the thread is using and the interpreter can crash. So the load happens
    once, under a lock that exit waits for, and never starts after exit begins.
    A context that is already loaded still serves an exit handler's flush().
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._context: ssl.SSLContext | None = None
        self._closed = False

    def get(self) -> ssl.SSLContext:
        with self._lock:
            if self._context is None:
                if self._closed:
                    raise RuntimeError("atrib: the process is exiting")
                self._context = ssl._create_default_https_context()
            return self._context

    def close(self) -> None:
        with self._lock:
            self._closed = True

    def reset_after_fork(self) -> None:
        self._lock = threading.Lock()


_TLS = _TlsContext()
atexit.register(_TLS.close)


class _Warnings:
    """Prints this module's warnings, from any thread.

    A daemon thread that is inside ``print`` when the interpreter finalizes
    keeps the lock on stderr's buffer, and Python then aborts the process. So
    exit waits for a warning being printed, and later ones from background
    threads are dropped.
    """

    def __init__(self) -> None:
        # Reentrant: a host's own stderr object may call back into atrib.
        self._lock = threading.RLock()
        self._closed = False

    def __call__(self, message: str) -> None:
        with self._lock:
            if self._closed and threading.current_thread() is not threading.main_thread():
                return
            print(message, file=sys.stderr)

    def close(self) -> None:
        with self._lock:
            self._closed = True

    def reset_after_fork(self) -> None:
        self._lock = threading.RLock()


_WARN = _Warnings()
atexit.register(_WARN.close)


class _ForkAware(Protocol):
    def _reset_after_fork(self) -> None: ...


_fork_aware: "weakref.WeakSet[_ForkAware]" = weakref.WeakSet()


def reset_after_fork(item: _ForkAware) -> None:
    """Have a forked child call ``item._reset_after_fork()``. A lock another
    thread held at the fork would otherwise stay locked forever."""
    _fork_aware.add(item)


def _after_fork_in_child() -> None:
    _TLS.reset_after_fork()
    _WARN.reset_after_fork()
    for item in list(_fork_aware):
        item._reset_after_fork()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_after_fork_in_child)


@dataclass
class _Job:
    record: AtribRecord
    priority: str  # 'high' | 'normal'
    resend: bool = False  # one attempt, outbox already holds it


class SubmissionQueue:
    """Fire-and-forget §2.6.1 submitter on background threads.

    New records are sent one at a time, in order. With an outbox, a writer
    thread first persists each record, so one that waits behind a slow
    submission is already durable. The writer is not a daemon thread: the
    interpreter waits for these local writes before it exits. Resends run on
    their own threads and never delay a new record.
    """

    def __init__(
        self,
        log_endpoint: str | None = None,
        *,
        timeout_s: float = 5.0,
        outbox: SubmissionOutbox | None = None,
    ) -> None:
        self._endpoint = normalize_log_endpoint(log_endpoint or DEFAULT_LOG_ENDPOINT)
        self._timeout_s = timeout_s
        self._outbox = outbox
        self._last_resend_at: float | None = None
        self._proofs: dict[str, Mapping[str, object]] = {}
        self._reset_after_fork()
        reset_after_fork(self)
        self._resend_if_due()

    def _reset_after_fork(self) -> None:
        """Start with no pending work. A forked child has none of the parent's
        threads, and the parent still sends what it had queued."""
        # One condition guards both deques, their thread flags and the count
        # of unfinished work that flush() waits on.
        self._cond = threading.Condition()
        self._to_persist: deque[_Job] = deque()
        self._to_send: deque[_Job] = deque()
        self._writing = False
        self._sending = False
        self._outstanding = 0

    def submit(self, record: AtribRecord, priority: str = "normal") -> None:
        """Non-blocking enqueue. Never raises (§5.8)."""
        try:
            if record.get("event_type") == EVENT_TYPE_TRANSACTION_URI:
                priority = "high"
            job = _Job(record=record, priority=priority)
            with self._cond:
                self._outstanding += 1
                if self._outbox is None:
                    self._enqueue_send(job)
                else:
                    self._to_persist.append(job)
                    if not self._writing:
                        threading.Thread(
                            target=self._write_loop, name="atrib-outbox", daemon=False
                        ).start()
                        self._writing = True
        except Exception as exc:  # noqa: BLE001 — degradation contract
            _WARN(f"atrib: submission enqueue failed: {exc}")
        # A long-lived queue looks for records other processes left behind
        # whenever it has work of its own.
        self._resend_if_due()

    def get_proof(self, record_hash_bare_hex: str) -> Mapping[str, object] | None:
        """Proof bundle cache, keyed by BARE hex (no ``sha256:`` prefix)."""
        return self._proofs.get(record_hash_bare_hex)

    def flush(self, deadline_s: float = 30.0) -> None:
        """Wait (bounded) for submissions and resends to finish. Never raises."""
        with self._cond:
            self._cond.wait_for(lambda: self._outstanding == 0, timeout=deadline_s)

    def _enqueue_send(self, job: _Job) -> None:
        """Caller holds ``self._cond``."""
        self._to_send.append(job)
        if not self._sending:
            threading.Thread(
                target=self._send_loop, name="atrib-submission", daemon=True
            ).start()
            self._sending = True

    def _finish_one(self) -> None:
        with self._cond:
            self._outstanding -= 1
            self._cond.notify_all()

    def _write_loop(self) -> None:
        while True:
            with self._cond:
                if not self._to_persist:
                    self._writing = False
                    return
                job = self._to_persist.popleft()
            self._persist(job)
            try:
                with self._cond:
                    self._enqueue_send(job)
            except Exception as exc:  # noqa: BLE001 — degradation contract
                _WARN(f"atrib: submission worker error: {exc}")
                self._finish_one()

    def _send_loop(self) -> None:
        while True:
            with self._cond:
                if not self._to_send:
                    self._sending = False
                    return
                job = self._to_send.popleft()
            try:
                self._submit_with_retry(job)
            except Exception as exc:  # noqa: BLE001 — degradation contract
                _WARN(f"atrib: submission worker error: {exc}")
            finally:
                self._finish_one()

    def _persist(self, job: _Job) -> None:
        if self._outbox is None:
            return
        try:
            self._outbox.put(
                record_hash_hex(job.record),
                SubmissionOutboxEntry(
                    record=job.record,
                    priority="high" if job.priority == "high" else "normal",
                ),
                self._endpoint,
            )
        except Exception:  # noqa: BLE001 — still submitted from memory
            pass

    def _resend_if_due(self) -> None:
        if self._outbox is None:
            return
        try:
            with self._cond:
                now = time.monotonic()
                last = self._last_resend_at
                if last is not None and now - last < _RESEND_INTERVAL_S:
                    return
                self._last_resend_at = now
                self._start_background(self._resend_unconfirmed)
        except Exception as exc:  # noqa: BLE001 — degradation contract
            _WARN(f"atrib: outbox resend failed to start: {exc}")

    def _start_background(self, work: Callable[[], None]) -> None:
        """Run ``work`` on a daemon thread that flush() waits for."""

        def run() -> None:
            try:
                work()
            except Exception as exc:  # noqa: BLE001 — degradation contract
                _WARN(f"atrib: outbox resend error: {exc}")
            finally:
                self._finish_one()

        with self._cond:
            thread = threading.Thread(target=run, name="atrib-outbox-resend", daemon=True)
            thread.start()
            self._outstanding += 1

    def _resend_unconfirmed(self) -> None:
        if self._outbox is None:
            return
        for entry in self._outbox.claim_due(self._endpoint):
            self._start_background(partial(self._resend_one, entry))

    def _resend_one(self, entry: ClaimedOutboxEntry) -> None:
        # The filename is not trusted: a record is resent only under the
        # hash this queue computes for it.
        if record_hash_hex(entry.record) != entry.record_hash:
            self._forget(entry.record_hash)
            return
        self._submit_with_retry(
            _Job(record=entry.record, priority=entry.priority, resend=True)
        )

    def _forget(self, record_hash: str) -> None:
        if self._outbox is None:
            return
        try:
            self._outbox.remove(record_hash, self._endpoint)
        except Exception:  # noqa: BLE001 — a leftover entry is resent later
            pass

    def _submit_with_retry(self, job: _Job) -> None:
        started = time.monotonic()
        backoff = _INITIAL_BACKOFF_S
        hash_hex = record_hash_hex(job.record)
        # A resend gets one attempt: the outbox already holds the record
        # for the next process to try.
        max_attempts = 1 if job.resend else _MAX_RETRIES
        for attempt in range(1, max_attempts + 1):
            outcome, status = self._post_once(job, hash_hex)
            if outcome == "accepted":
                return
            if outcome == "permanent":
                # Only a status that says the record itself is unacceptable
                # ends its durable life. A 401, 403, 404 or 429 usually comes
                # from something in front of the log.
                if status in _RECORD_REFUSED_STATUSES:
                    self._forget(hash_hex)
                # 4xx: permanent reject; drop per §5.3.5.
                priority_note = " (transaction)" if job.priority == "high" else ""
                _WARN(f"atrib: log rejected record{priority_note}; dropping")
                return
            if attempt == max_attempts:
                break
            remaining = _MAX_WINDOW_S - (time.monotonic() - started)
            if remaining <= 0:
                break
            time.sleep(min(backoff, remaining))
            backoff *= 2
        if job.resend:
            return
        _WARN(f"atrib: log submission failed after {_MAX_RETRIES} attempts; record kept locally")

    def _post_once(self, job: _Job, hash_hex: str) -> tuple[str, int | None]:
        record = job.record
        body = json.dumps(record, separators=(",", ":")).encode("utf-8")
        request = urllib.request.Request(
            self._endpoint,
            data=body,
            method="POST",
            headers={
                "Content-Type": "application/json",
                "X-atrib-Priority": job.priority,
            },
        )
        try:
            timeout = _RESEND_TIMEOUT_S if job.resend else self._timeout_s
            # Without a context, urlopen loads one of its own, for an http
            # endpoint too. An opener already in place (install_opener, or a
            # plain urlopen elsewhere) may carry the host's proxy or login
            # settings, and passing a context would bypass it.
            context = None if getattr(urllib.request, "_opener", None) else _TLS.get()
            with urllib.request.urlopen(request, timeout=timeout, context=context) as response:
                # A body that is not JSON raises and is retried, as in TS.
                payload = json.loads(response.read().decode("utf-8"))
                # Only a well-formed proof counts as confirmation. A 2xx with
                # a malformed body leaves the outbox entry for a later resend.
                if _is_well_formed_proof(payload):
                    self._proofs[hash_hex] = cast("Mapping[str, object]", payload)
                    self._forget(hash_hex)
                return "accepted", response.status
        except urllib.error.HTTPError as exc:
            if 400 <= exc.code < 500:
                return "permanent", exc.code
            return "retry", exc.code
        except Exception:  # noqa: BLE001 — network failures are silent+retry
            return "retry", None

