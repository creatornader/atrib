# SPDX-License-Identifier: Apache-2.0
"""D191 durable submission outbox, ported from
``packages/mcp/test/submission-outbox.test.ts``, plus the on-disk format
shared with the TypeScript outbox."""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import subprocess
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable
from pathlib import Path

import pytest

import atrib
import atrib.submission

ENDPOINT = "https://log.test/v1/entries"
OTHER = "https://other.test/v1/entries"
PROOF = {"log_index": 7, "checkpoint": "c", "inclusion_proof": ["a"], "leaf_hash": "l"}
KEY = bytes([1]) * 32
CONTEXT = "4bf92f3577b34da6a3ce929d0e0e4736"
REPO_ROOT = Path(__file__).resolve().parents[2]
FIXTURE = Path(__file__).parent / "fixtures" / "submission-outbox-ts"
TS_OUTBOX = REPO_ROOT / "packages" / "mcp" / "dist" / "submission-outbox.js"

Reply = tuple[int, bytes]
OK: Reply = (200, json.dumps(PROOF).encode())


class _Response(io.BytesIO):
    status = 200


class FakeLog:
    """Stands in for ``urlopen``. ``reply`` answers each POST."""

    def __init__(self) -> None:
        self.calls: list[tuple[urllib.request.Request, float]] = []
        self.reply: Callable[[], Reply] = lambda: OK

    def __call__(
        self, request: urllib.request.Request, *, timeout: float, context: object = None
    ) -> _Response:
        # Other test files leave daemon threads retrying a dead local port.
        if request.full_url.startswith("http://127.0.0.1:"):
            raise urllib.error.URLError("not this log")
        self.calls.append((request, timeout))
        status, body = self.reply()
        if status >= 300:
            raise urllib.error.HTTPError(ENDPOINT, status, "no", None, None)  # type: ignore[arg-type]
        return _Response(body)


def offline() -> Reply:
    raise urllib.error.URLError("offline")


@pytest.fixture()
def log(monkeypatch: pytest.MonkeyPatch) -> FakeLog:
    fake = FakeLog()
    monkeypatch.setattr(urllib.request, "urlopen", fake)
    monkeypatch.setattr(atrib.submission, "_INITIAL_BACKOFF_S", 0.01)
    return fake


def signed(timestamp: int) -> atrib.AtribRecord:
    record = atrib.AtribRecord(
        spec_version="atrib/1.0",
        content_id="sha256:3f8a2b" + "0" * 58,
        creator_key=atrib.base64url_encode(atrib.get_public_key(KEY)),
        chain_root=atrib.genesis_chain_root(CONTEXT),
        event_type=atrib.EVENT_TYPE_OBSERVATION_URI,
        context_id=CONTEXT,
        timestamp=timestamp,
    )
    return atrib.sign_record(record, KEY)


def entry(record: atrib.AtribRecord, priority: str = "normal") -> atrib.SubmissionOutboxEntry:
    return atrib.SubmissionOutboxEntry(record, "high" if priority == "high" else "normal")


def endpoint_dir(directory: Path, endpoint: str = ENDPOINT) -> Path:
    return directory / hashlib.sha256(endpoint.encode()).hexdigest()[:16]


def names(directory: Path, endpoint: str = ENDPOINT) -> list[str]:
    target = endpoint_dir(directory, endpoint)
    return sorted(p.name for p in target.glob("*.json")) if target.is_dir() else []


def age(path: Path, seconds: float = 120) -> None:
    then = time.time() - seconds
    os.utime(path, (then, then))


def left_behind(
    directory: Path,
    record: atrib.AtribRecord,
    *,
    priority: str = "normal",
    endpoint: str = ENDPOINT,
    name: str | None = None,
) -> Path:
    hash_hex = name or atrib.record_hash_hex(record)
    atrib.create_file_submission_outbox(directory).put(hash_hex, entry(record, priority), endpoint)
    path = endpoint_dir(directory, endpoint) / f"{hash_hex}.json"
    age(path)
    return path


def queue_on(directory: Path) -> atrib.SubmissionQueue:
    return atrib.SubmissionQueue(ENDPOINT, outbox=atrib.create_file_submission_outbox(directory))


def run_queue(directory: Path) -> None:
    queue_on(directory).flush(5)


def wait_until(condition: Callable[[], bool]) -> None:
    deadline = time.time() + 5
    while not condition():
        assert time.time() < deadline
        time.sleep(0.005)


def test_keeps_a_record_until_the_log_confirms_it(tmp_path: Path, log: FakeLog) -> None:
    release = threading.Event()
    log.reply = lambda: OK if release.wait(5) else (500, b"")
    directory = tmp_path / "outbox"
    record = signed(1)
    hash_hex = atrib.record_hash_hex(record)
    queue = queue_on(directory)
    queue.submit(record)
    wait_until(lambda: names(directory) == [f"{hash_hex}.json"])
    path = endpoint_dir(directory) / f"{hash_hex}.json"
    stored = json.loads(path.read_text())
    assert stored["record"] == record and stored["endpoint"] == ENDPOINT
    assert path.stat().st_mode & 0o777 == 0o600
    assert directory.stat().st_mode & 0o777 == 0o700
    release.set()
    queue.flush(5)
    assert names(directory) == []
    proof = queue.get_proof(hash_hex)
    assert proof is not None and proof["log_index"] == 7


def test_persists_queued_records_while_an_earlier_one_is_stalled(
    tmp_path: Path, log: FakeLog
) -> None:
    release = threading.Event()
    log.reply = lambda: OK if release.wait(5) else (500, b"")
    queue = queue_on(tmp_path)
    queue.submit(signed(1))
    queue.submit(signed(2))
    wait_until(lambda: len(names(tmp_path)) == 2)
    release.set()
    queue.flush(5)
    assert names(tmp_path) == []


def test_a_later_queue_resends_what_a_killed_process_left(tmp_path: Path, log: FakeLog) -> None:
    record = signed(2)
    left_behind(tmp_path, record, priority="high")
    run_queue(tmp_path)
    assert len(log.calls) == 1
    request, timeout = log.calls[0]
    assert request.full_url == ENDPOINT and timeout == 10.0
    assert isinstance(request.data, bytes) and json.loads(request.data) == record
    assert request.get_header("X-atrib-priority") == "high"
    assert names(tmp_path) == []


def test_a_stalled_resend_does_not_delay_a_new_record(tmp_path: Path, log: FakeLog) -> None:
    release = threading.Event()
    old, new = signed(3), signed(4)
    left_behind(tmp_path, old)

    def reply() -> Reply:
        if len(log.calls) == 1:
            release.wait(5)
        return OK

    log.reply = reply
    queue = queue_on(tmp_path)
    wait_until(lambda: len(log.calls) == 1)
    queue.submit(new)
    wait_until(lambda: queue.get_proof(atrib.record_hash_hex(new)) is not None)
    release.set()
    queue.flush(5)
    assert names(tmp_path) == []


def test_leaves_a_fresh_entry_alone(tmp_path: Path, log: FakeLog) -> None:
    record = signed(5)
    hash_hex = atrib.record_hash_hex(record)
    atrib.create_file_submission_outbox(tmp_path).put(hash_hex, entry(record), ENDPOINT)
    run_queue(tmp_path)
    assert log.calls == [] and names(tmp_path) == [f"{hash_hex}.json"]


def test_a_failed_resend_is_tried_once_and_rests(tmp_path: Path, log: FakeLog) -> None:
    log.reply = offline
    path = left_behind(tmp_path, signed(6))
    run_queue(tmp_path)
    assert len(log.calls) == 1 and path.exists()
    run_queue(tmp_path)
    assert len(log.calls) == 1


@pytest.mark.parametrize(
    ("status", "kept"),
    [(400, False), (413, False), (422, False), (401, True), (404, True), (429, True), (500, True)],
)
def test_only_a_refusal_of_the_record_drops_it(
    tmp_path: Path, log: FakeLog, status: int, kept: bool
) -> None:
    log.reply = lambda: (status, b"no")
    path = left_behind(tmp_path, signed(7))
    run_queue(tmp_path)
    assert path.exists() is kept


@pytest.mark.parametrize("body", [b'{"ok":true}', b'{"log_index":7}', b"not json"])
def test_keeps_the_entry_when_a_2xx_body_is_not_a_proof(
    tmp_path: Path, log: FakeLog, body: bytes
) -> None:
    log.reply = lambda: (200, body)
    path = left_behind(tmp_path, signed(8))
    run_queue(tmp_path)
    assert path.exists()


def test_does_not_send_one_log_another_logs_records(tmp_path: Path, log: FakeLog) -> None:
    path = left_behind(tmp_path, signed(9), endpoint=OTHER)
    run_queue(tmp_path)
    assert log.calls == [] and path.exists()


def test_never_resends_under_a_name_that_is_not_the_hash(tmp_path: Path, log: FakeLog) -> None:
    path = left_behind(tmp_path, signed(10), name="ab" * 32)
    run_queue(tmp_path)
    assert log.calls == [] and not path.exists()


def test_drops_corrupt_and_expired_entries_and_stale_temp_files(tmp_path: Path) -> None:
    outbox = atrib.create_file_submission_outbox(tmp_path, max_age_s=1)
    expired = left_behind(tmp_path, signed(11))
    stored = json.loads(expired.read_text())
    expired.write_text(json.dumps({**stored, "queued_at": time.time() * 1000 - 5000}))
    age(expired)
    target = endpoint_dir(tmp_path)
    corrupt = target / f"{'cd' * 32}.json"
    corrupt.write_text("{not json")
    age(corrupt)
    stale = target / f"{'ef' * 32}.1.x.tmp"
    stale.write_text("partial")
    age(stale, 11 * 60)
    fresh = target / f"{'12' * 32}.2.y.tmp"
    fresh.write_text("partial")
    assert outbox.claim_due(ENDPOINT) == []
    assert list(target.iterdir()) == [fresh]


def test_claims_at_most_max_claim_and_oldest_first(tmp_path: Path) -> None:
    hashes = []
    for i in range(4):
        record = signed(100 + i)
        age(left_behind(tmp_path, record), 600 - i * 60)
        hashes.append(atrib.record_hash_hex(record))
    two = atrib.create_file_submission_outbox(tmp_path, max_claim=2)
    claimed = two.claim_due(ENDPOINT) + two.claim_due(ENDPOINT)
    assert sorted(c.record_hash for c in claimed) == sorted(hashes)
    assert two.claim_due(ENDPOINT) == []
    for i, name in enumerate(hashes):
        age(endpoint_dir(tmp_path) / f"{name}.json", 600 - i * 60)
    everything = atrib.create_file_submission_outbox(tmp_path).claim_due(ENDPOINT)
    assert [c.record_hash for c in everything] == hashes


def test_removing_for_one_log_leaves_the_other(tmp_path: Path) -> None:
    record = signed(12)
    hash_hex = atrib.record_hash_hex(record)
    outbox = atrib.create_file_submission_outbox(tmp_path)
    outbox.put(hash_hex, entry(record), ENDPOINT)
    outbox.put(hash_hex, entry(record), OTHER)
    outbox.remove(hash_hex, ENDPOINT)
    assert names(tmp_path) == [] and names(tmp_path, OTHER) == [f"{hash_hex}.json"]


def test_keeps_writing_after_its_directory_is_cleared(tmp_path: Path) -> None:
    directory = tmp_path / "outbox"
    outbox = atrib.create_file_submission_outbox(directory)
    outbox.put("0" * 64, entry(signed(13)), ENDPOINT)
    shutil.rmtree(directory)
    outbox.put("1" * 64, entry(signed(14)), ENDPOINT)
    assert names(directory) == [f"{'1' * 64}.json"]


def test_a_backlog_larger_than_one_scan_is_fully_reached(tmp_path: Path) -> None:
    record = signed(15)
    for i in range(300):
        left_behind(tmp_path, record, name=f"{i:064x}")
    outbox = atrib.create_file_submission_outbox(tmp_path, max_claim=400)
    seen: set[str] = set()
    for _ in range(20):
        seen.update(c.record_hash for c in outbox.claim_due(ENDPOINT))
    assert len(seen) == 300


def test_reaches_a_due_entry_behind_another_logs_backlog(tmp_path: Path) -> None:
    foreign = signed(16)
    outbox = atrib.create_file_submission_outbox(tmp_path)
    for i in range(300):
        outbox.put(f"{i:064x}", entry(foreign), OTHER)
    record = signed(17)
    left_behind(tmp_path, record)
    claimed = outbox.claim_due(ENDPOINT)
    assert [c.record_hash for c in claimed] == [atrib.record_hash_hex(record)]


def test_concurrent_claimers_mostly_take_different_entries(tmp_path: Path) -> None:
    record = signed(18)
    for i in range(40):
        left_behind(tmp_path, record, name=f"{i:064x}")
    claims: list[str] = []

    def claim() -> None:
        outbox = atrib.create_file_submission_outbox(tmp_path)
        claims.extend(c.record_hash for c in outbox.claim_due(ENDPOINT))

    threads = [threading.Thread(target=claim) for _ in range(5)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    assert len(set(claims)) > 8


def test_keeps_the_first_queued_at_on_a_second_put(tmp_path: Path) -> None:
    record = signed(19)
    hash_hex = atrib.record_hash_hex(record)
    outbox = atrib.create_file_submission_outbox(tmp_path)
    outbox.put(hash_hex, entry(record), ENDPOINT)
    path = endpoint_dir(tmp_path) / f"{hash_hex}.json"
    first = path.read_bytes()
    time.sleep(0.005)
    outbox.put(hash_hex, entry(record, "high"), ENDPOINT)
    assert path.read_bytes() == first
    assert list(path.parent.iterdir()) == [path]


def test_a_long_lived_queue_looks_again_at_most_once_a_minute(
    tmp_path: Path, log: FakeLog, monkeypatch: pytest.MonkeyPatch
) -> None:
    queue = queue_on(tmp_path)
    queue.flush(5)
    left = left_behind(tmp_path, signed(20))
    queue.submit(signed(21))
    queue.flush(5)
    assert left.exists()
    later = time.monotonic() + 61
    with monkeypatch.context() as patched:
        patched.setattr(time, "monotonic", lambda: later)
        queue.submit(signed(22))
    queue.flush(5)
    assert not left.exists()


def test_an_outbox_that_cannot_write_never_fails_the_submission(
    tmp_path: Path, log: FakeLog
) -> None:
    blocked = tmp_path / "file-not-dir"
    blocked.write_text("x")
    record = signed(23)
    queue = queue_on(blocked / "outbox")
    queue.submit(record)
    queue.flush(5)
    assert queue.get_proof(atrib.record_hash_hex(record)) is not None


# ── AtribClient defaults ─────────────────────────────────────────────────


@pytest.mark.parametrize(
    ("env", "option", "enabled"),
    [({}, None, True), ({}, False, False), ({"ATRIB_SUBMISSION_OUTBOX": "off"}, None, False)],
)
def test_client_keeps_an_outbox_beside_its_mirror(
    tmp_path: Path, log: FakeLog, env: dict[str, str], option: None | bool, enabled: bool
) -> None:
    log.reply = lambda: (429, b"")
    client = atrib.AtribClient(
        key=atrib.ResolvedKey(private_key=KEY, source="env"),
        daemon_mode="off",
        mirror_write_path=tmp_path / "mirror.jsonl",
        anchors=[ENDPOINT],
        allow_single_anchor=True,
        env=env,
        submission_outbox=False if option is False else None,
    )
    result = client.attest({"what": "x"}, context_id=CONTEXT)
    client.flush(5)
    assert result.record_hash is not None
    directory = tmp_path / atrib.SUBMISSION_OUTBOX_DIR_NAME
    assert directory.exists() is enabled
    if enabled:
        assert names(directory) == [f"{result.record_hash[7:]}.json"]


# ── Format shared with TypeScript ────────────────────────────────────────


def test_reads_and_rewrites_an_entry_written_by_typescript(tmp_path: Path) -> None:
    """The fixture was written by ``createFileSubmissionOutbox``."""
    directory = tmp_path / "outbox"
    shutil.copytree(FIXTURE, directory)
    [path] = directory.glob("*/*.json")
    age(path)
    written = path.read_text()
    stored = json.loads(written)
    claimed = atrib.create_file_submission_outbox(directory, max_age_s=1e12).claim_due(
        atrib.DEFAULT_LOG_ENDPOINT
    )
    assert [(c.record_hash, c.priority, c.record) for c in claimed] == [
        (path.stem, "high", stored["record"])
    ]
    assert atrib.record_hash_hex(claimed[0].record) == path.stem
    # The same put from Python gives the same path and bytes.
    mine = tmp_path / "mine"
    atrib.create_file_submission_outbox(mine).put(
        path.stem, entry(claimed[0].record, "high"), atrib.DEFAULT_LOG_ENDPOINT
    )
    copy = mine / path.parent.name / path.name
    same_time = copy.read_text().replace(
        f'"queued_at":{json.loads(copy.read_text())["queued_at"]}',
        f'"queued_at":{stored["queued_at"]}',
    )
    assert same_time == written


@pytest.mark.skipif(not TS_OUTBOX.exists(), reason="TypeScript build not present")
def test_typescript_claims_an_entry_written_by_python(tmp_path: Path) -> None:
    record = signed(24)
    left_behind(tmp_path, record, priority="high")
    script = (
        f"const {{createFileSubmissionOutbox}} = await import({json.dumps(TS_OUTBOX.as_uri())});"
        f"const o = createFileSubmissionOutbox({{dir: {json.dumps(str(tmp_path))}}});"
        f"console.log(JSON.stringify(await o.claimDue({json.dumps(ENDPOINT)})))"
    )
    output = subprocess.check_output(["node", "--input-type=module", "-e", script])
    assert json.loads(output) == [
        {"recordHash": atrib.record_hash_hex(record), "record": record, "priority": "high"}
    ]
