# SPDX-License-Identifier: Apache-2.0
"""Verify records, checkpoints and handoff evidence without trusting an
operator. Python port of the core of ``@atrib/verify``.

``atrib.verify.verify_record`` returns an annotated result. The top-level
``atrib.verify_record`` is the signature-only boolean check.
"""

from .handoff import (
    HandoffBodyVerification,
    HandoffClaimInput,
    HandoffClaimVerification,
    HandoffProofVerification,
    HandoffVerificationResult,
    ProofBundle,
    handoff_claims_from_evidence_packet,
    verify_handoff_claims,
    verify_proof_bundle,
)
from .merkle import (
    compute_inclusion_proof,
    compute_root,
    leaf_hash,
    node_hash,
    verify_consistency,
    verify_inclusion,
)
from .recall import (
    handle_atrib_verify,
)
from .record import (
    CapabilityCheckAnnotation,
    CapabilityEnvelope,
    CrossAttestationAnnotation,
    InformedByAnnotation,
    PostureAnnotation,
    ProvenanceAnnotation,
    RecordVerificationResult,
    ResolvedCapabilityFacts,
    ResolvedIdentityClaim,
    is_trusted_cross_attested,
    verify_record,
)
from .witness import (
    CheckpointView,
    OperatorCheckpointVerification,
    ParsedCheckpointNote,
    TrustedCheckpointKey,
    WitnessCosignatureVerification,
    WitnessThresholdVerification,
    checkpoint_key_id,
    checkpoint_root_from_leaf_hashes,
    create_witness_cosignature,
    parse_checkpoint_note,
    verify_checkpoint_consistency_from_leaf_hashes,
    verify_checkpoint_witness_threshold,
    verify_operator_checkpoint,
    witness_cosignature_input,
)

__all__ = [
    "CapabilityCheckAnnotation",
    "CapabilityEnvelope",
    "CheckpointView",
    "CrossAttestationAnnotation",
    "HandoffBodyVerification",
    "HandoffClaimInput",
    "HandoffClaimVerification",
    "HandoffProofVerification",
    "HandoffVerificationResult",
    "InformedByAnnotation",
    "OperatorCheckpointVerification",
    "ParsedCheckpointNote",
    "PostureAnnotation",
    "ProofBundle",
    "ProvenanceAnnotation",
    "RecordVerificationResult",
    "ResolvedCapabilityFacts",
    "ResolvedIdentityClaim",
    "TrustedCheckpointKey",
    "WitnessCosignatureVerification",
    "WitnessThresholdVerification",
    "checkpoint_key_id",
    "checkpoint_root_from_leaf_hashes",
    "compute_inclusion_proof",
    "compute_root",
    "create_witness_cosignature",
    "handle_atrib_verify",
    "handoff_claims_from_evidence_packet",
    "is_trusted_cross_attested",
    "leaf_hash",
    "node_hash",
    "parse_checkpoint_note",
    "verify_checkpoint_consistency_from_leaf_hashes",
    "verify_checkpoint_witness_threshold",
    "verify_consistency",
    "verify_handoff_claims",
    "verify_inclusion",
    "verify_operator_checkpoint",
    "verify_proof_bundle",
    "verify_record",
    "witness_cosignature_input",
]
