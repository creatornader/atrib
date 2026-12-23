# SPDX-License-Identifier: Apache-2.0
"""Helpers shared by the verifier modules."""

from __future__ import annotations

import re

TRANSACTION = "https://atrib.dev/v1/types/transaction"
SHA256_REF_RE = re.compile(r"sha256:[0-9a-f]{64}")
