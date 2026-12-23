# SPDX-License-Identifier: Apache-2.0
"""Port of ``packages/verify/test/handoff.test.ts`` and
``services/atrib-recall/test/verification.test.ts``, plus proof-bundle cases
and the client's ``recall(shape="verify")``."""

from __future__ import annotations

import base64
import time
from pathlib import Path
from typing import Any, cast

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from atrib import (
    AtribClient,
    base64url_encode,
    get_public_key,
    jcs_sha256,
    record_hash_ref,
    sign_record,
    sign_transaction_record,
)
from atrib.log_entry import serialize_entry
from atrib.verify import (
    ProofBundle,
    compute_inclusion_proof,
    compute_root,
    handle_atrib_verify,
    handoff_claims_from_evidence_packet,
    leaf_hash,
    verify_handoff_claims,
    verify_proof_bundle,
)

NOW_MS = int(time.time() * 1000)
SEED = bytes([11]) * 32
LOG_SEED = bytes([33]) * 32
BODY = {"summary": "Agent A read the tenant logs", "ticket": "SUP-42"}


def ref(value: object) -> str:
    digest = jcs_sha256(value)
    return digest if digest.startswith("sha256:") else f"sha256:{digest}"


def make(body: object = BODY, **extra: object) -> dict[str, Any]:
    record: dict[str, object] = {
        "spec_version": "atrib/1.0",
        "content_id": ref({"claim": "pattern3"}),
        "creator_key": base64url_encode(get_public_key(SEED)),
        "chain_root": "sha256:" + "1" * 64,
        "event_type": "https://atrib.dev/v1/types/observation",
        "context_id": "2" * 32,
        "timestamp": NOW_MS - 1_000,
        "args_hash": ref(body),
        **extra,
    }
    return dict(sign_record({k: v for k, v in record.items() if v is not None}, SEED))


def one(record: dict[str, Any], **options: Any) -> Any:
    claim: Any = {"record_hash": record_hash_ref(record), "record": record, "body": BODY}
    options = {
        "trusted_creator_keys": [record["creator_key"]],
        "require_body": True,
        "require_body_commitment": True,
        "now_ms": NOW_MS,
        "max_age_ms": 60_000,
        **options,
    }
    result = verify_handoff_claims([claim], **options)
    return (result["accepted"] + result["rejected"])[0]


def test_accepts_a_fresh_trusted_claim() -> None:
    claim = one(make())
    assert claim["accepted"] and claim["signature_ok"]
    assert claim["body"]["args_hash_ok"] is True


@pytest.mark.parametrize(
    ("record", "options", "reason"),
    [
        (make(), {"require_log_inclusion": True}, "proof_missing"),
        (make(args_hash=None), {}, "body_commitment_missing"),
        (make(args_hash="sha256:" + "0" * 64, args_salt="not base64url?"), {}, "body_hash_mismatch"),
        (make(timestamp=NOW_MS + 60_000), {}, "stale"),
        (make(), {"allowed_context_ids": ["3" * 32]}, "wrong_context"),
        (make(), {"trusted_creator_keys": ["someone-else"]}, "wrong_signer"),
    ],
)
def test_rejection_reasons(record: dict[str, Any], options: dict[str, Any], reason: str) -> None:
    claim = one(record, **options)
    assert not claim["accepted"] and reason in claim["rejection_reasons"]


def test_missing_record_and_wrong_hash() -> None:
    missing = verify_handoff_claims([{"record_hash": "sha256:" + "a" * 64}])
    assert missing["rejected"][0]["rejection_reasons"] == ["record_missing"]
    assert not missing["all_accepted"]
    record = make()
    wrong = verify_handoff_claims([{"record_hash": "sha256:" + "f" * 64, "record": record}])
    assert "record_hash_mismatch" in wrong["rejected"][0]["rejection_reasons"]


@pytest.mark.parametrize("kind", ["statement", "transaction"])
def test_packet_retains_signed_kinds(kind: str) -> None:
    original = make()
    if kind == "statement":
        fields = {k: v for k, v in original.items() if k not in ("content_id", "signature")}
        fields["event_type"] = "https://atrib.dev/evidence/v1/request"
        record = dict(sign_record(fields, SEED))
    else:
        fields = {**original, "event_type": "https://atrib.dev/v1/types/transaction"}
        record = dict(sign_transaction_record(fields, SEED))
        del record["signature"]
    claims = handoff_claims_from_evidence_packet({"records": [{"record": record}]})
    assert [claim["record"] for claim in claims] == [record]
    result = verify_handoff_claims(claims, trusted_creator_keys=[record["creator_key"]])
    assert result["accepted_record_hashes"] == [record_hash_ref(record)]


def test_packet_drops_malformed_records() -> None:
    original = make()
    transaction = dict(
        sign_transaction_record(
            {**original, "event_type": "https://atrib.dev/v1/types/transaction"}, SEED
        )
    )
    del transaction["signature"]
    without_content_id = {k: v for k, v in transaction.items() if k != "content_id"}
    key = original["creator_key"]
    for record in (
        {**original, "content_id": None},
        {**original, "content_id": 7},
        {**transaction, "signature": None},
        {**transaction, "signature": 7},
        {**transaction, "signers": [{"creator_key": key, "signature": 7}]},
        {**transaction, "signers": [{"creator_key": "other", "signature": "sig"}]},
        without_content_id,
        {**transaction, "event_type": "https://atrib.dev/evidence/v1/request"},
    ):
        assert handoff_claims_from_evidence_packet({"records": [{"record": record}]}) == []


def test_claims_from_mirror_envelopes_and_missing_required_hashes() -> None:
    record = make()
    packet = {
        "required_record_hashes": [record_hash_ref(record), "sha256:" + "b" * 64],
        "records": [{"record": record, "_local": {"producer": "atrib-emit", "content": BODY}}],
    }
    result = verify_handoff_claims(
        handoff_claims_from_evidence_packet(packet), require_body=True, now_ms=NOW_MS
    )
    assert result["accepted_record_hashes"] == [record_hash_ref(record)]
    assert result["rejected"][0]["rejection_reasons"] == ["record_missing"]


def test_hostile_packets_do_not_raise_or_pass() -> None:
    for packet in (None, "x", 3):
        assert handoff_claims_from_evidence_packet(packet) == []
    claims = handoff_claims_from_evidence_packet({"required_record_hashes": 5})
    assert not verify_handoff_claims(claims)["all_accepted"]


def proof_for(record: dict[str, Any]) -> ProofBundle:
    entry = serialize_entry(
        record_hash_hex=record_hash_ref(record).removeprefix("sha256:"),
        creator_key_b64url=record["creator_key"],
        context_id=record["context_id"],
        timestamp=record["timestamp"],
        event_type=record["event_type"],
    )
    leaves = [b"first", entry, b"third"]
    body = f"log.example/v1\n3\n{base64.b64encode(compute_root(leaves)).decode()}\n"
    signature = Ed25519PrivateKey.from_private_bytes(LOG_SEED).sign(body.encode())
    note = base64.b64encode(b"\x00" * 4 + signature).decode()
    return {
        "log_index": 1,
        "checkpoint": f"{body}\n\u2014 log.example/v1 {note}\n",
        "inclusion_proof": [
            base64.b64encode(item).decode() for item in compute_inclusion_proof(1, leaves)
        ],
        "leaf_hash": base64.b64encode(leaf_hash(entry)).decode(),
    }


def test_any_checkpoint_signature_line_from_the_log_key_counts() -> None:
    record = make()
    proof = proof_for(record)
    body, line = proof["checkpoint"].split("\n\n")
    line = line.rstrip("\n")
    wrong = "\u2014 log.example/v1 " + base64.b64encode(bytes(68)).decode()
    witness = "\u2014 witness.example " + base64.b64encode(bytes(76)).decode()

    def ok(*lines: str) -> bool | None:
        note = "\n".join([f"{body}\n", *lines, ""])
        bundle = cast(ProofBundle, {**proof, "checkpoint": note})
        return verify_proof_bundle(record, bundle, get_public_key(LOG_SEED))[
            "checkpoint_signature_ok"
        ]

    assert ok(line) is True
    assert ok(witness, "not a signature line", wrong, line) is True
    assert ok(line, witness) is True
    assert ok(witness, wrong) is False
    assert ok() is False
    # The proof is untrusted, so the number of lines is bounded.
    assert ok(*[wrong] * 99, line) is True
    assert ok(*[wrong] * 100, line) is False
    assert ok(line, *[wrong] * 100) is False


def test_proof_bundle_against_a_trusted_log_key() -> None:
    record = make()
    claim: Any = {
        "record_hash": record_hash_ref(record),
        "record": record,
        "proof": proof_for(record),
    }
    good = verify_handoff_claims(
        [claim], require_log_inclusion=True, log_public_key=get_public_key(LOG_SEED)
    )
    assert good["accepted"][0]["proof"] == {
        "present": True,
        "inclusion_ok": True,
        "checkpoint_signature_ok": True,
    }
    wrong_key = verify_handoff_claims([claim], log_public_key=get_public_key(SEED))
    assert wrong_key["rejected"][0]["rejection_reasons"] == ["proof_invalid"]
    for bad in (
        {**claim["proof"], "checkpoint": "not a checkpoint"},
        {**claim["proof"], "log_index": 0},
        proof_for(make(timestamp=NOW_MS - 2_000)),
        None,
    ):
        result = verify_handoff_claims([{**claim, "proof": bad}])
        assert result["rejected"][0]["rejection_reasons"] == ["proof_invalid"]


def verify_args(record: dict[str, Any]) -> dict[str, Any]:
    return {
        "packet": {
            "required_record_hashes": [record_hash_ref(record)],
            "records": [{"record": record, "_local": {"content": BODY}}],
        },
        "trusted_creator_keys": [record["creator_key"]],
        "allowed_context_ids": [record["context_id"]],
        "require_body": True,
        "require_body_commitment": True,
        "now_ms": NOW_MS,
        "max_age_ms": 60_000,
    }


def test_handle_atrib_verify_output_shape() -> None:
    record = make()
    result: Any = handle_atrib_verify(verify_args(record))
    assert result["primitive"] == "atrib-verify" and result["all_accepted"]
    assert result["accepted_record_hashes"] == [record_hash_ref(record)]
    assert result["accepted"][0]["record_creator_key"] == record["creator_key"]
    assert "record" not in result["accepted"][0]
    missing: Any = handle_atrib_verify(
        {
            "records": [],
            "required_record_hashes": ["sha256:" + "b" * 64],
            "require_log_inclusion": True,
        }
    )
    assert missing["rejected"][0]["rejection_reasons"] == ["record_missing"]


def client(tmp_path: Path) -> AtribClient:
    return AtribClient(daemon_mode="off", env={"HOME": str(tmp_path)})


def test_client_recall_verify(tmp_path: Path) -> None:
    record = make()
    outcome = client(tmp_path).recall(shape="verify", **verify_args(record))
    assert (outcome.via, outcome.warnings) == ("in-process", [])
    data: Any = outcome.data
    assert data["accepted_record_hashes"] == [record_hash_ref(record)]


def test_client_recall_verify_degrades_on_a_bad_log_key(tmp_path: Path) -> None:
    outcome = client(tmp_path).recall(shape="verify", log_public_key_b64="AAAA")
    assert (outcome.via, outcome.data) == ("none", None)
    assert "must decode to 32 bytes" in outcome.warnings[0]
