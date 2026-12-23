# SPDX-License-Identifier: Apache-2.0
"""The person walk (§1.13.7) and the approval walk (§1.13.10).

Python port of the walks in ``packages/verify/src/person-machine.ts``. The
person walk resolves a record's principal to a machine and the person who
certified it. The approval walk lists the approval keys a person's current
key certified and says whether their chain is frozen.

Both are offline and deterministic, take every input from the caller, and
turn bad statements into error codes instead of raising. Their output is a
signal: it never changes whether a record is valid.
"""

from __future__ import annotations

import math
from collections.abc import Callable, Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from typing import cast

from typing_extensions import NotRequired, TypedDict

from ._js_parity import MISSING, is_record, is_safe_integer, less_equal
from .delegation import _safe_cert_hash, evaluate_delegation, trusted_time_basis
from .encoding import canonical_key
from .person_machine import (
    APPROVAL_KEY_REVOCATION_TYPE,
    APPROVAL_KEY_STATEMENT_TYPE,
    MACHINE_REVOCATION_TYPE,
    MACHINE_STATEMENT_TYPE,
    PERSON_FREEZE_TYPE,
    PERSON_ROTATION_TYPE,
    PERSON_STATEMENT_TYPE,
    PERSON_UNFREEZE_TYPE,
    ApprovalKeyStatementClaims,
    P256Jwk,
    assertion_verifies,
    decode_statement,
    entry_verifies,
    relying_party,
    scope_is_empty,
    scope_within,
    sorted_unique,
    statement_errors,
    statement_hash,
    statement_view,
)

_PERSON_TYPES = (PERSON_STATEMENT_TYPE, PERSON_ROTATION_TYPE)
_APPROVAL_FAMILY = (
    APPROVAL_KEY_STATEMENT_TYPE,
    APPROVAL_KEY_REVOCATION_TYPE,
    PERSON_FREEZE_TYPE,
    PERSON_UNFREEZE_TYPE,
)


class PersonRevocationEvidence(TypedDict):
    """One entry of the walk's revocation evidence ``L``. ``status`` is
    ``accepted`` or ``unresolved``."""

    log_index: int
    revoked_key: str
    revocation_reason: str
    status: str


class PersonCandidate(TypedDict):
    machine_statement_hash: str
    person_key: str
    person_anchor: str | None


class PersonOutcome(TypedDict):
    """The §1.13.7 ``person`` block."""

    machine_key: str
    machine_name: str | None
    machine_statement_hash: str | None
    in_window: bool | None
    time_basis: str | None
    time_trusted: bool | None
    scope_attenuation_ok: bool | None
    machine_revoked: bool | None
    revocation_ordered: bool | None
    revocation_reason: str | None
    person_key: str | None
    person_anchor: str | None
    person_anchored: bool
    person_head_hash: str | None
    recovery_key: str | None
    person_rotated: bool
    successor_key: str | None
    person_frozen: bool
    person_ambiguous: bool
    candidates: NotRequired[list[PersonCandidate]]
    errors: list[str]


class ApprovalKeyReport(TypedDict):
    """One certified approval key in the approval walk's output."""

    approval_key: P256Jwk
    approval_key_thumbprint: str
    approval_kind: str
    approval_name: str | None
    may_approve: list[str] | None
    origins: list[str] | None
    rp_id: str | None
    statement_hash: str
    revoked: bool


class ApprovalChainOutcome(TypedDict):
    """The approval walk's output for one chain. When ``person_ambiguous`` is
    true another chain holds the same current key; act on neither."""

    person_anchor: str
    person_anchored: bool
    person_key: str
    person_head_hash: str
    person_forked: bool
    person_ambiguous: bool
    person_frozen: bool
    freezes: list[str]
    approval_keys: list[ApprovalKeyReport]
    errors: list[str]


@dataclass(eq=False)
class _Entry:
    """One statement: its view, and every copy with its hash that is valid on
    its own (or the one invalid copy kept when none is). The walks check what
    depends on other statements against each copy, so a copy with a broken
    entry cannot hide a valid one."""

    view: dict[str, object]
    raws: list[object]
    hash: str
    errors: list[str]

    @property
    def type(self) -> object:
        return self.view.get("statement_type")

    @property
    def valid(self) -> bool:
        return not self.errors

    @property
    def counter(self) -> int:
        """Only for a valid statement."""
        return cast(int, self.view["counter"])

    def text(self, name: str) -> str:
        """A string claim that validity guarantees."""
        return cast(str, self.view[name])


def _merge(objects: Iterable[dict[str, object]]) -> list[_Entry]:
    """One entry per statement hash, valid iff one copy is valid. Each copy
    is checked before merging. With no valid copy, the statement reports every
    copy's codes, so the list does not depend on their order."""
    entries: list[_Entry] = []
    by_hash: dict[str, int] = {}
    for raw in objects:
        try:
            digest = statement_hash(raw)
        except ValueError:
            digest = ""
        entry = _Entry(statement_view(raw), [raw], digest, statement_errors(raw))
        at = by_hash.get(digest) if digest else None
        if at is None:
            if digest:
                by_hash[digest] = len(entries)
            entries.append(entry)
            continue
        seen = entries[at]
        if entry.valid and seen.valid:
            seen.raws.append(raw)
        elif entry.valid:
            entries[at] = entry
        elif not seen.valid:
            seen.errors = sorted_unique([*seen.errors, *entry.errors])
    return entries


# ── Chains (§1.13.7 step 2) ──────────────────────────────────────────


@dataclass(eq=False)
class _Chain:
    anchor: str
    keys: list[str]
    recovery_keys: list[str]
    # Recovery keys in force at any link since the current key became current.
    tenure_recovery: list[str]
    current_recovery: str
    head_hash: str
    # Hashes of the genesis and every link followed.
    links: set[str]
    forked: bool = False

    @property
    def current_key(self) -> str:
        return self.keys[-1]


def _link_faults(chain: _Chain, head_counter: int, link: _Entry) -> list[str]:
    """Every reason ``link`` is not the chain's next link."""
    faults: list[str] = []
    if not any(entry_verifies(decode_statement(raw), 1, chain.current_recovery) for raw in link.raws):
        faults.append("recovery_signature_invalid")
    if link.counter <= head_counter:
        faults.append("counter_invalid")
    if link.text("person_key") != chain.current_key:
        faults.append("chain_link_invalid")
    # Keeping the recovery key in force is allowed; going back to an old one is not.
    retired = [key for key in chain.recovery_keys if key != chain.current_recovery]
    if link.type == PERSON_ROTATION_TYPE:
        successor = link.text("successor_key")
        recovery = link.text("successor_recovery_key")
        reused = successor in chain.keys or successor in chain.recovery_keys
    else:
        recovery = link.text("recovery_key")
        reused = False
    if reused or recovery in chain.keys or recovery in retired:
        faults.append("chain_key_reused")
    return faults


def _build_chains(
    entries: Sequence[_Entry], anchors: Collection[str] | None
) -> tuple[list[_Chain], dict[str, list[str]]]:
    """The chains, sorted by anchor, and the codes of links not followed."""
    link_errors: dict[str, list[str]] = {}
    followers: dict[object, list[_Entry]] = {}
    geneses: list[_Entry] = []
    for entry in entries:
        if not entry.valid or entry.type not in _PERSON_TYPES:
            continue
        if "prev" in entry.view:
            followers.setdefault(entry.view["prev"], []).append(entry)
        elif anchors is None or entry.hash in anchors:
            geneses.append(entry)

    chains: list[_Chain] = []
    for genesis in sorted(geneses, key=lambda e: e.hash):
        recovery = genesis.text("recovery_key")
        chain = _Chain(
            anchor=genesis.hash,
            keys=[genesis.text("person_key")],
            recovery_keys=[recovery],
            tenure_recovery=[recovery],
            current_recovery=recovery,
            head_hash=genesis.hash,
            links={genesis.hash},
        )
        head_counter = genesis.counter
        while True:
            following: list[_Entry] = []
            for link in followers.get(chain.head_hash, []):
                faults = _link_faults(chain, head_counter, link)
                if faults:
                    link_errors.setdefault(link.hash, []).extend(faults)
                else:
                    following.append(link)
            if len(following) > 1:
                chain.forked = True
                for link in following:
                    link_errors.setdefault(link.hash, []).append("chain_forked")
            if len(following) != 1:
                break
            link = following[0]
            if link.type == PERSON_ROTATION_TYPE:
                recovery = link.text("successor_recovery_key")
                chain.keys.append(link.text("successor_key"))
                chain.tenure_recovery = [recovery]
            else:
                recovery = link.text("recovery_key")
                chain.tenure_recovery.append(recovery)
            chain.recovery_keys.append(recovery)
            chain.current_recovery = recovery
            chain.links.add(link.hash)
            chain.head_hash = link.hash
            head_counter = link.counter
        chains.append(chain)
    return chains, link_errors


# ── Approval walk (§1.13.10) ─────────────────────────────────────────


@dataclass(eq=False)
class _ApprovalState:
    # Approval key thumbprint to its current statement.
    certified: dict[str, _Entry]
    revoked: set[str]
    # Hashes of counted freezes not lifted, sorted.
    freezes: list[str]
    frozen: bool
    errors: set[str]
    # Whether a statement with the chain's current key as person_key has an
    # authorized signer (step 3).
    authorized: Callable[[_Entry], bool]


def _approval_state(
    chain: _Chain, entries: Sequence[_Entry], by_hash: Mapping[str, _Entry]
) -> _ApprovalState:
    errors: set[str] = set()

    def mine(statement_type: str) -> list[_Entry]:
        return [
            e
            for e in entries
            if e.valid
            and e.type == statement_type
            and e.view["person_key"] == chain.current_key
        ]

    # Steps 1 and 2: a certifying statement names a recovery key of the
    # current key's tenure. The highest counter per approval key is its
    # current statement, and certifies the key only while it names the
    # current recovery key. A forked chain has no current recovery key: it
    # certifies nothing, no unfreeze counts, and only the person key is
    # authorized. person_forked already says so, so no codes are added.
    certifying: dict[str, list[_Entry]] = {}
    certifying_hashes: set[str] = set()
    if not chain.forked:
        for e in mine(APPROVAL_KEY_STATEMENT_TYPE):
            if e.view["recovery_key"] not in chain.tenure_recovery:
                errors.add("recovery_signature_invalid")
                continue
            certifying.setdefault(e.text("approval_key"), []).append(e)
            certifying_hashes.add(e.hash)
    certified: dict[str, _Entry] = {}
    for thumbprint, group in certifying.items():
        top = max(e.counter for e in group)
        at_top = [e for e in group if e.counter == top]
        if len(at_top) > 1:
            errors.add("approval_statement_fork")
        elif at_top[0].view["recovery_key"] == chain.current_recovery:
            certified[thumbprint] = at_top[0]

    # Step 3: a signer is authorized through the certifying statement its
    # signer_statement_hash names, whatever came after that statement.
    def authorized(e: _Entry) -> bool:
        if "signer_key" not in e.view:
            return True
        named = e.view.get("signer_statement_hash")
        if not isinstance(named, str) or named not in certifying_hashes:
            return False
        statement = by_hash[named].view
        if statement["approval_key"] != e.view["signer_key"]:
            return False
        passkey = statement["approval_kind"] == "passkey"
        rp = relying_party(statement)
        for raw in e.raws:
            d = decode_statement(raw)
            if not passkey:
                # A copy valid on its own has an ES256 entry by signer_key.
                if len(d.entries) == 1:
                    return True
            elif len(d.assertions) == 1 and d.claims is not None and rp is not None:
                if assertion_verifies(d, 0, d.claims["signer_key"], rp):
                    return True
        return False

    def counts(e: _Entry) -> bool:
        ok = authorized(e)
        if not ok and not chain.forked:
            errors.add("signer_not_authorized")
        return ok

    # Step 4: a revocation covers its key's statements with a lower counter.
    # None carries a log position, so a later revocation of its signer cannot
    # be ordered after it.
    revocations: list[_Entry] = []
    for e in mine(APPROVAL_KEY_REVOCATION_TYPE):
        target = by_hash.get(e.text("approval_key_statement_hash"))
        if (
            target is None
            or not target.valid
            or target.type != APPROVAL_KEY_STATEMENT_TYPE
            or target.view["person_key"] != chain.current_key
            or target.view["approval_key"] != e.view["approval_key"]
            or target.counter >= e.counter
        ):
            errors.add("revocation_invalid")
        elif counts(e):
            revocations.append(e)
    revoked = {
        thumbprint
        for thumbprint, current in certified.items()
        if any(
            r.view["approval_key"] == thumbprint and r.counter > current.counter
            for r in revocations
        )
    }

    # Step 5: freezes, and the unfreezes that lift them.
    freezes = {e.hash for e in mine(PERSON_FREEZE_TYPE) if counts(e)}
    if not chain.forked:
        for e in mine(PERSON_UNFREEZE_TYPE):
            if e.view["recovery_key"] == chain.current_recovery:
                freezes.discard(e.text("freeze_hash"))
            elif e.view["recovery_key"] not in chain.tenure_recovery:
                # One naming a replaced recovery key of the tenure lifts
                # nothing now but was sound when made, so it reports no code.
                errors.add("recovery_signature_invalid")
    return _ApprovalState(
        certified=certified,
        revoked=revoked,
        freezes=sorted(freezes),
        # A forked chain reads as frozen, so a fork never hides a freeze.
        frozen=chain.forked or bool(freezes),
        errors=errors,
        authorized=authorized,
    )


def _report(thumbprint: str, entry: _Entry, revoked: bool) -> ApprovalKeyReport:
    claims = cast(ApprovalKeyStatementClaims, decode_statement(entry.raws[0]).claims)
    return {
        "approval_key": claims["approval_key"],
        "approval_key_thumbprint": thumbprint,
        "approval_kind": claims["approval_kind"],
        "approval_name": claims.get("approval_name"),
        "may_approve": claims.get("may_approve"),
        "origins": claims.get("origins"),
        "rp_id": claims.get("rp_id"),
        "statement_hash": entry.hash,
        "revoked": revoked,
    }


def evaluate_approval_keys(
    statements: Iterable[object], *, anchors: Collection[str] | None = None
) -> list[ApprovalChainOutcome]:
    """The §1.13.10 approval walk: for each chain in ``statements``, the
    approval keys its current person key certified, which of them are revoked,
    and whether the chain is frozen. ``anchors`` are the genesis statement
    hashes the caller trusts; without them every chain is reported and
    ``person_anchored`` is False. Never raises on malformed statements."""
    entries = _merge(s for s in statements if is_record(s))
    by_hash = {e.hash: e for e in entries if e.hash}
    chains, link_errors = _build_chains(entries, anchors)
    out: list[ApprovalChainOutcome] = []
    for chain in chains:
        state = _approval_state(chain, entries, by_hash)
        errors = set(state.errors)
        for e in entries:
            in_chain = e.view.get("person_key") in chain.keys
            if e.type in _APPROVAL_FAMILY and in_chain:
                errors.update(e.errors)
            elif e.type in _PERSON_TYPES and (in_chain or _follows(e, chain)):
                errors.update(e.errors)
                errors.update(link_errors.get(e.hash, ()))
        out.append(
            {
                "person_anchor": chain.anchor,
                "person_anchored": anchors is not None,
                "person_key": chain.current_key,
                "person_head_hash": chain.head_hash,
                "person_forked": chain.forked,
                "person_ambiguous": sum(chain.current_key in c.keys for c in chains) > 1,
                "person_frozen": state.frozen,
                "freezes": state.freezes,
                "approval_keys": [
                    _report(thumbprint, entry, thumbprint in state.revoked)
                    for thumbprint, entry in sorted(state.certified.items(), key=lambda kv: kv[0])
                ],
                "errors": sorted(errors),
            }
        )
    return out


def _follows(entry: _Entry, chain: _Chain) -> bool:
    prev = entry.view.get("prev")
    return isinstance(prev, str) and prev in chain.links


# ── Person walk (§1.13.7) ────────────────────────────────────────────


@dataclass(eq=False)
class _Selection:
    """What step 3 settles on: one reported statement, or candidates."""

    reported: _Entry | None = None
    chain: _Chain | None = None
    rotated: bool = False
    candidates: list[_Entry] | None = None
    forked: bool = False


class _Walk:
    """One person walk's statements and chains."""

    def __init__(
        self, objects: Iterable[dict[str, object]], anchors: Collection[str] | None
    ) -> None:
        self.anchored = anchors is not None
        self.entries = _merge(objects)
        self.by_hash = {e.hash: e for e in self.entries if e.hash}
        self.chains, self.link_errors = _build_chains(self.entries, anchors)
        self._states: dict[str, _ApprovalState] = {}

    def chains_of(self, key: object) -> list[_Chain]:
        return [c for c in self.chains if key in c.keys]

    def retired(self, key: object) -> bool:
        return any(c.current_key != key for c in self.chains_of(key))

    def state_of(self, chain: _Chain) -> _ApprovalState:
        state = self._states.get(chain.anchor)
        if state is None:
            state = _approval_state(chain, self.entries, self.by_hash)
            self._states[chain.anchor] = state
        return state

    def signer_verdict(self, e: _Entry) -> str:
        """§1.13.5: an off-log revocation with ``signer_key`` counts when the
        approval walk authorizes its signer for the one chain whose current
        key is its person_key. On a forked chain only the person key is
        authorized, and no signer code is reported there."""
        if "signer_key" not in e.view:
            return "authorized"
        owning = self.chains_of(e.view["person_key"])
        if len(owning) != 1 or owning[0].current_key != e.view["person_key"]:
            return "refused"
        if owning[0].forked:
            return "forked"
        return "authorized" if self.state_of(owning[0]).authorized(e) else "refused"

    def revocation_valid(self, e: _Entry) -> bool:
        """§1.13.5: a machine revocation whose reference resolves to a valid
        machine statement with the same keys and a lower counter."""
        if not e.valid:
            return False
        target = self.by_hash.get(e.text("machine_statement_hash"))
        return (
            target is not None
            and target.valid
            and target.type == MACHINE_STATEMENT_TYPE
            and target.view["person_key"] == e.view["person_key"]
            and target.view["machine_key"] == e.view["machine_key"]
            and target.counter < e.counter
        )

    def machine_statements(self, machine_key: str) -> list[_Entry]:
        return [
            e
            for e in self.entries
            if e.valid and e.type == MACHINE_STATEMENT_TYPE and e.view["machine_key"] == machine_key
        ]

    def select(self, machine_entries: Sequence[_Entry], trusted_time: float | None) -> _Selection:
        """Step 3: group the statements naming the machine by chain, choose
        one per group, and settle on one, or on several candidates."""
        groups: dict[str, tuple[_Chain | None, str, list[_Entry]]] = {}
        contested: list[_Entry] = []
        for e in machine_entries:
            person_key = e.text("person_key")
            owning = self.chains_of(person_key)
            if len(owning) > 1:
                contested.append(e)
            elif owning:
                chain = owning[0]
                group = groups.setdefault(
                    f"chain:{chain.anchor}", (chain, chain.current_key, [])
                )
                group[2].append(e)
            elif not self.anchored:
                groups.setdefault(f"key:{person_key}", (None, person_key, []))[2].append(e)

        chosen: list[_Entry] = []
        forked: list[_Entry] = []
        superseded: list[tuple[_Entry, _Chain]] = []
        for _, (group_chain, key, members) in sorted(groups.items(), key=lambda kv: kv[0]):
            current = [e for e in members if e.view["person_key"] == key]
            if current:
                pick = _at_chosen_counter(current, trusted_time)
                (chosen if len(pick) == 1 else forked).extend(pick)
            elif group_chain is not None:
                keys = group_chain.keys
                last = min(
                    members,
                    key=lambda e: (-keys.index(e.text("person_key")), -e.counter, e.hash),
                )
                superseded.append((last, group_chain))

        live = [*chosen, *forked, *contested]
        if len(live) == 1 and chosen:
            owning = self.chains_of(chosen[0].view["person_key"])
            if not any(c.forked for c in owning):
                return _Selection(reported=chosen[0], chain=owning[0] if owning else None)
        if live:
            return _Selection(candidates=live, forked=bool(forked))
        if len(superseded) == 1:
            return _Selection(reported=superseded[0][0], chain=superseded[0][1], rotated=True)
        if superseded:
            return _Selection(candidates=[e for e, _ in superseded])
        return _Selection()

    def candidate(self, e: _Entry) -> PersonCandidate:
        owning = self.chains_of(e.view["person_key"])
        return {
            "machine_statement_hash": e.hash,
            "person_key": e.text("person_key"),
            "person_anchor": owning[0].anchor if len(owning) == 1 else None,
        }

    def off_log_revocations(self, reported: _Entry) -> list[_Entry]:
        """Off-log revocations covering the reported statement. A rotation
        retires those its key signed (§1.13.3)."""
        return [
            e
            for e in self.entries
            if e.type == MACHINE_REVOCATION_TYPE
            and self.revocation_valid(e)
            and not self.retired(e.view["person_key"])
            and e.view["person_key"] == reported.view["person_key"]
            and e.view["machine_key"] == reported.view["machine_key"]
            and e.counter > reported.counter
            and self.signer_verdict(e) == "authorized"
        ]

    def errors(self, machine_key: str) -> set[str]:
        """Codes from the statements naming the machine and from the person
        statements behind them (§1.13.7 table)."""
        errors: set[str] = set()
        naming = [e for e in self.entries if e.view.get("machine_key") == machine_key]
        person_keys = {e.view.get("person_key") for e in naming if _is_str(e.view.get("person_key"))}
        for e in naming:
            errors.update(e.errors)
            if e.valid and e.type == MACHINE_REVOCATION_TYPE:
                if not self.revocation_valid(e):
                    errors.add("revocation_invalid")
                elif (
                    not self.retired(e.view["person_key"]) and self.signer_verdict(e) == "refused"
                ):
                    errors.add("signer_not_authorized")
        related = [c for c in self.chains if any(key in person_keys for key in c.keys)]
        for e in self.entries:
            if e.type not in _PERSON_TYPES:
                continue
            person_key = e.view.get("person_key")
            if (_is_str(person_key) and person_key in person_keys) or any(
                _follows(e, c) for c in related
            ):
                errors.update(e.errors)
                errors.update(self.link_errors.get(e.hash, ()))
        return errors


def _is_str(value: object) -> bool:
    return isinstance(value, str)


def _window(view: Mapping[str, object]) -> tuple[int, int]:
    """[start, end) in milliseconds of a valid machine statement."""
    return cast(int, view.get("not_before", 0)), cast(int, view["not_after"])


def _at_chosen_counter(current: Sequence[_Entry], trusted_time: float | None) -> list[_Entry]:
    """Statements at the counter step 3 chooses, by hash. With trusted time,
    the highest counter in force, else the highest: the record's own
    timestamp must not steer the choice."""
    pool = current
    if trusted_time is not None:
        started = [e.counter for e in current if _window(e.view)[0] <= trusted_time]
        newest = max(started, default=None)
        in_force = [
            e
            for e in current
            if _window(e.view)[0] <= trusted_time < _window(e.view)[1] and e.counter == newest
        ]
        pool = in_force or current
    counter = max(e.counter for e in pool)
    return sorted((e for e in current if e.counter == counter), key=lambda e: e.hash)


def _index(value: object) -> float | None:
    """A log index, or None when it is not a non-negative safe integer: bad
    input can only make an answer unordered, never "after"."""
    return value if is_safe_integer(value) and value >= 0 else None


def _revocation(
    walk: _Walk,
    machine_key: str,
    reported: _Entry | None,
    revocations: Iterable[object],
    record_log_index: object,
) -> tuple[bool | None, bool | None, str | None]:
    """Step 6: (machine_revoked, revocation_ordered, revocation_reason)."""
    record_index = _index(record_log_index)
    accepted: list[tuple[float, str, bool]] = []
    unresolved = False
    machine_name = canonical_key(machine_key)
    for item in revocations:
        if not is_record(item):
            continue
        revoked_key = item.get("revoked_key")
        if not isinstance(revoked_key, str) or canonical_key(revoked_key) != machine_name:
            continue
        index = _index(item.get("log_index"))
        ordered = record_index is not None and index is not None
        before = record_index is not None and index is not None and index < record_index
        if item.get("status") == "accepted":
            position = math.inf if index is None else index
            # An ordered revocation after the record says nothing against it.
            accepted.append((position, str(item.get("revocation_reason")), ordered))
        elif item.get("status") == "unresolved" and (before or not ordered):
            unresolved = True
    accepted.sort(key=lambda a: (a[0], a[1]))
    for position, reason, ordered in accepted:
        if ordered and record_index is not None and position < record_index:
            return True, True, reason
    for _, reason, ordered in accepted:
        if not ordered:
            return True, False, reason
    off_log = walk.off_log_revocations(reported) if reported is not None else []
    if off_log:
        top = min(off_log, key=lambda e: (-e.counter, e.hash))
        return True, False, top.text("revocation_reason")
    if unresolved:
        return None, False, None
    return False, True if accepted else None, None


def evaluate_person(
    record: Mapping[str, object],
    genesis: Mapping[str, object] | None,
    certificates: Sequence[Mapping[str, object]],
    statements: Iterable[object],
    *,
    anchors: Collection[str] | None = None,
    revocations: Iterable[PersonRevocationEvidence] = (),
    record_log_index: int | None = None,
    trusted_time_ms: float | None = None,
    scope_facts: Mapping[str, object] | None = None,
    revoked_keys: Collection[str] | None = None,
) -> PersonOutcome | None:
    """The §1.13.7 person walk: from a record's principal to the machine and
    the person who certified it.

    ``anchors`` are the genesis statement hashes the caller trusts;
    ``revocations`` is log-carried evidence, and ``record_log_index`` the
    record's own position, which orders it against that evidence. The other
    options go to :func:`atrib.evaluate_delegation`. Returns None when the
    delegation walk is ambiguous or no statement names the principal as its
    machine key. Malformed statements become error codes."""
    delegation = evaluate_delegation(
        record,
        genesis,
        certificates,
        revoked_keys=revoked_keys,
        trusted_time_ms=trusted_time_ms,
        scope_facts=scope_facts,
    )
    if delegation.get("delegation_ambiguous") is True:
        return None
    principal: object = (
        delegation["principal_key"] if delegation["depth"] == 1 else record.get("creator_key")
    )
    if not isinstance(principal, str):
        return None
    objects = [s for s in statements if is_record(s)]
    if not any(statement_view(s).get("machine_key") == principal for s in objects):
        return None
    walk = _Walk(objects, anchors)

    time_trusted, time_basis = trusted_time_basis(trusted_time_ms)
    machine_entries = walk.machine_statements(principal)
    selection = walk.select(machine_entries, trusted_time_ms if time_trusted else None)
    revoked, ordered, reason = _revocation(
        walk, principal, selection.reported, revocations, record_log_index
    )
    errors = walk.errors(principal)
    if selection.forked:
        errors.add("machine_statement_fork")
    if (
        walk.anchored
        and machine_entries
        and not any(walk.chains_of(e.view["person_key"]) for e in machine_entries)
    ):
        errors.add("anchor_not_resolved")

    outcome: PersonOutcome = {
        "machine_key": principal,
        "machine_name": None,
        "machine_statement_hash": None,
        "in_window": None,
        "time_basis": None,
        "time_trusted": None,
        "scope_attenuation_ok": None,
        "machine_revoked": revoked,
        "revocation_ordered": ordered,
        "revocation_reason": reason,
        "person_key": None,
        "person_anchor": None,
        "person_anchored": False,
        "person_head_hash": None,
        "recovery_key": None,
        "person_rotated": selection.rotated,
        "successor_key": None,
        "person_frozen": False,
        "person_ambiguous": selection.candidates is not None,
        "errors": sorted(errors),
    }
    if selection.candidates is not None:
        by_hash = {e.hash: walk.candidate(e) for e in selection.candidates}
        outcome["candidates"] = [by_hash[digest] for digest in sorted(by_hash)]

    reported = selection.reported
    if reported is None:
        return outcome
    t: object = trusted_time_ms if time_trusted else record.get("timestamp", MISSING)
    start, end = _window(reported.view)
    outcome["machine_name"] = reported.text("machine_name")
    outcome["machine_statement_hash"] = reported.hash
    outcome["in_window"] = less_equal(start, t) and not less_equal(end, t)
    outcome["time_basis"] = time_basis
    outcome["time_trusted"] = time_trusted
    outcome["person_key"] = reported.text("person_key")
    # Step 5: the certificate must stay within the machine statement's scope.
    scope = reported.view.get("scope")
    if delegation["depth"] == 1 and not scope_is_empty(scope):
        cert = next(
            (c for c in certificates if _safe_cert_hash(c) == delegation["cert_hash"]), None
        )
        outcome["scope_attenuation_ok"] = cert is not None and scope_within(
            cert.get("scope"), scope
        )
    chain = selection.chain
    if chain is not None:
        outcome["person_anchor"] = chain.anchor
        outcome["person_anchored"] = walk.anchored
        outcome["person_head_hash"] = chain.head_hash
        outcome["recovery_key"] = chain.current_recovery
        outcome["person_frozen"] = walk.state_of(chain).frozen
        if selection.rotated:
            outcome["successor_key"] = chain.current_key
    return outcome
