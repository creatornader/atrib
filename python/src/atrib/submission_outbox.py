# SPDX-License-Identifier: Apache-2.0
"""File-backed outbox for the submission queue (D191, §2.6.1 step 6).

Python port of ``packages/mcp/src/submission-outbox.ts``. One small file
per record that a queue accepted and the log has not yet confirmed, in a
subdirectory per log endpoint. A process killed between signing and
confirmation leaves its file behind, and the next process that opens the
same outbox resends it. The on-disk format is identical to the TypeScript
outbox, so a TypeScript and a Python process that share one mirror
directory resend each other's entries.

Files hold only the signed record, which is what the log receives anyway,
so the outbox discloses nothing the mirror beside it does not. Every
method swallows its failures (§5.8): a missing entry only means the record
is submitted from memory alone.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import random
import re
import time
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Literal, Protocol, cast

from .types import AtribRecord

OUTBOX_SCHEMA = "atrib.submission-outbox.v1"
SUBMISSION_OUTBOX_DIR_NAME = ".atrib-submission-outbox-v1"

_ENTRY_NAME = re.compile(r"^[0-9a-f]{64}\.json\Z")
_HASH = re.compile(r"^[0-9a-f]{64}\Z")
_TEMP_SUFFIX = ".tmp"

# Longer than the queue's 30 s retry window, so a process that is still
# working on its own record is normally left alone.
DEFAULT_MIN_AGE_S = 60.0
DEFAULT_MAX_CLAIM = 8
DEFAULT_MAX_AGE_S = 14 * 24 * 60 * 60.0
# Bounds the work one process does on a large backlog. The window starts at
# a random entry, so every entry is reached over a few calls.
_SCAN_WINDOW = 256
_STALE_TEMP_AGE_S = 10 * 60.0

Priority = Literal["high", "normal"]


@dataclass(frozen=True)
class SubmissionOutboxEntry:
    """A record a queue accepted but has not yet seen the log confirm."""

    record: AtribRecord
    priority: Priority


@dataclass(frozen=True)
class ClaimedOutboxEntry:
    record_hash: str
    record: AtribRecord
    priority: Priority


class SubmissionOutbox(Protocol):
    """Durable store for records awaiting log confirmation.

    Implementations must not raise.
    """

    def put(self, record_hash: str, entry: SubmissionOutboxEntry, endpoint: str) -> None:
        """Persist a record before its first submission attempt."""
        ...

    def remove(self, record_hash: str, endpoint: str) -> None:
        """Forget a record that ``endpoint`` confirmed or refused as invalid."""
        ...

    def claim_due(self, endpoint: str) -> list[ClaimedOutboxEntry]:
        """Return unconfirmed records due for another attempt and mark them
        claimed so concurrent processes do not all resend the same ones."""
        ...


def _parse_outbox_file(raw: str) -> tuple[str, Priority, float, AtribRecord] | None:
    try:
        value = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(value, dict):
        return None
    if value.get("schema") != OUTBOX_SCHEMA:
        return None
    endpoint = value.get("endpoint")
    if not isinstance(endpoint, str):
        return None
    priority = value.get("priority")
    if priority != "high" and priority != "normal":
        return None
    queued_at = value.get("queued_at")
    if (
        isinstance(queued_at, bool)
        or not isinstance(queued_at, (int, float))
        or not math.isfinite(queued_at)
    ):
        return None
    record = value.get("record")
    if not isinstance(record, dict):
        return None
    return endpoint, priority, float(queued_at), cast(AtribRecord, record)


def _make_private_dirs(directory: Path) -> None:
    """``mkdir -p`` with mode 0700 on every directory it creates, as Node
    does. ``Path.mkdir(parents=True)`` applies the mode to the leaf only."""
    if directory.is_dir():
        return
    if directory.parent != directory:
        _make_private_dirs(directory.parent)
    directory.mkdir(mode=0o700, exist_ok=True)


class FileSubmissionOutbox:
    """The TypeScript ``createFileSubmissionOutbox`` file layout, in Python."""

    def __init__(
        self,
        directory: Path | str,
        *,
        min_age_s: float = DEFAULT_MIN_AGE_S,
        max_claim: int = DEFAULT_MAX_CLAIM,
        max_age_s: float = DEFAULT_MAX_AGE_S,
    ) -> None:
        self._dir = Path(directory)
        self._min_age_s = min_age_s
        self._max_claim = max_claim
        self._max_age_s = max_age_s

    def _endpoint_dir(self, endpoint: str) -> Path:
        digest = hashlib.sha256(endpoint.encode("utf-8")).hexdigest()[:16]
        return self._dir / digest

    def put(self, record_hash: str, entry: SubmissionOutboxEntry, endpoint: str) -> None:
        if not _HASH.match(record_hash):
            return
        target_dir = self._endpoint_dir(endpoint)
        target = target_dir / f"{record_hash}.json"
        temporary = target_dir / f"{record_hash}.{os.getpid()}.{uuid.uuid4()}{_TEMP_SUFFIX}"
        try:
            body = json.dumps(
                {
                    "schema": OUTBOX_SCHEMA,
                    "endpoint": endpoint,
                    "priority": entry.priority,
                    "queued_at": int(time.time() * 1000),
                    "record": entry.record,
                },
                separators=(",", ":"),
                ensure_ascii=False,
            )
            _make_private_dirs(target_dir)
            descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(body)
            # link() fails when the entry already exists, which keeps the
            # first queued_at across in-process retries, and a reader never
            # sees a partial file. A filesystem without hard links gets a
            # rename, but only when no entry is there to overwrite.
            try:
                os.link(temporary, target)
            except FileExistsError:
                pass
            except OSError:
                if not target.exists():
                    os.rename(temporary, target)
        except Exception:  # noqa: BLE001 — best effort (§5.8)
            pass
        finally:
            try:
                os.unlink(temporary)
            except OSError:
                pass

    def remove(self, record_hash: str, endpoint: str) -> None:
        if not _HASH.match(record_hash):
            return
        try:
            os.unlink(self._endpoint_dir(endpoint) / f"{record_hash}.json")
        except OSError:
            pass

    def claim_due(self, endpoint: str) -> list[ClaimedOutboxEntry]:
        try:
            return self._claim_due(endpoint)
        except Exception:  # noqa: BLE001 — best effort (§5.8)
            return []

    def _claim_due(self, endpoint: str) -> list[ClaimedOutboxEntry]:
        from_dir = self._endpoint_dir(endpoint)
        try:
            names = os.listdir(from_dir)
        except OSError:
            return []
        now = time.time()
        entry_names: list[str] = []
        for name in names:
            if name.endswith(_TEMP_SUFFIX):
                # A writer killed between its write and its link leaves a
                # temp file. Anything this old cannot belong to a live write.
                try:
                    if os.stat(from_dir / name).st_mtime < now - _STALE_TEMP_AGE_S:
                        os.unlink(from_dir / name)
                except OSError:
                    pass
                continue
            if _ENTRY_NAME.match(name):
                entry_names.append(name)
        start = (
            random.randrange(len(entry_names)) if len(entry_names) > _SCAN_WINDOW else 0
        )
        candidates: list[tuple[str, Path, int]] = []
        for i in range(min(len(entry_names), _SCAN_WINDOW)):
            name = entry_names[(start + i) % len(entry_names)]
            path = from_dir / name
            try:
                stats = os.stat(path)
            except OSError:
                continue
            if not os.path.isfile(path):
                continue
            if stats.st_mtime > now - self._min_age_s:
                continue
            candidates.append((name, path, stats.st_mtime_ns))
        # Oldest first when everything due fits in one claim. With more due
        # than that, a random pick keeps processes that start together from
        # all choosing the same few.
        if len(candidates) > self._max_claim:
            random.shuffle(candidates)
        else:
            candidates.sort(key=lambda candidate: candidate[2])

        claimed: list[ClaimedOutboxEntry] = []
        for name, path, mtime_ns in candidates:
            if len(claimed) >= self._max_claim:
                break
            try:
                raw = path.read_text(encoding="utf-8")
            except (OSError, ValueError):
                continue
            parsed = _parse_outbox_file(raw)
            if parsed is None or parsed[2] < (now - self._max_age_s) * 1000:
                try:
                    os.unlink(path)
                except OSError:
                    pass
                continue
            file_endpoint, priority, _queued_at, record = parsed
            if file_endpoint != endpoint:
                continue
            # Touching the file is the claim: other processes see a fresh
            # mtime and leave the entry alone for min_age_s. The check just
            # before it skips an entry another process claimed since the
            # scan. The two steps are not atomic, so a narrow race remains;
            # the log accepts the repeat.
            try:
                if os.stat(path).st_mtime_ns != mtime_ns:
                    continue
                os.utime(path, (now, now))
            except OSError:
                continue
            claimed.append(
                ClaimedOutboxEntry(record_hash=name[:64], record=record, priority=priority)
            )
        return claimed


def create_file_submission_outbox(
    directory: Path | str,
    *,
    min_age_s: float = DEFAULT_MIN_AGE_S,
    max_claim: int = DEFAULT_MAX_CLAIM,
    max_age_s: float = DEFAULT_MAX_AGE_S,
) -> FileSubmissionOutbox:
    return FileSubmissionOutbox(
        directory, min_age_s=min_age_s, max_claim=max_claim, max_age_s=max_age_s
    )


def resolve_submission_outbox(
    option: SubmissionOutbox | Literal[False] | None,
    mirror_write_path: Path | str,
    env: Mapping[str, str],
) -> SubmissionOutbox | None:
    """On by default beside the mirror file; ``False`` or
    ``ATRIB_SUBMISSION_OUTBOX=off`` disables it."""
    if option is False:
        return None
    if option is not None:
        return option
    if env.get("ATRIB_SUBMISSION_OUTBOX") == "off":
        return None
    return FileSubmissionOutbox(Path(mirror_write_path).parent / SUBMISSION_OUTBOX_DIR_NAME)
