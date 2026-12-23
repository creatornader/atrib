# SPDX-License-Identifier: Apache-2.0
"""Warnings on stderr that can never harm the host (§5.8)."""

from __future__ import annotations

import atexit
import os
import sys
import threading

_EXIT_WAIT_S = 2.0


class Warnings:
    """Prints ``atrib:`` warnings, from any thread.

    A background thread that is inside ``print`` when the interpreter
    finalizes keeps the lock on stderr's buffer, and Python then aborts the
    process. So exit waits for warnings being printed, and later ones from
    background threads are dropped. The wait has a limit, and no lock is held
    while printing, because the host's stderr may block or call back into it.
    """

    def __init__(self) -> None:
        self.reset_after_fork()
        self._closed = False

    def reset_after_fork(self) -> None:
        self._cond = threading.Condition()
        self._printing = 0

    def __call__(self, message: str) -> None:
        if threading.current_thread() is threading.main_thread():
            self._print(message)
            return
        with self._cond:
            if self._closed:
                return
            self._printing += 1
        try:
            self._print(message)
        finally:
            with self._cond:
                self._printing -= 1
                self._cond.notify_all()

    @staticmethod
    def _print(message: str) -> None:
        try:
            print(message, file=sys.stderr)
        except Exception:  # noqa: BLE001 — a broken stderr is not the caller's problem
            pass

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.wait_for(lambda: self._printing == 0, timeout=_EXIT_WAIT_S)


warn = Warnings()
atexit.register(warn.close)
if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=warn.reset_after_fork)
