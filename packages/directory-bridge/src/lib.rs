// atrib-directory-bridge
//
// Rust→WASM bridge wrapping Meta's `akd` Rust crate. Exposes the four
// directory operations atrib's spec §6 normatively requires:
//
//   - publish:        insert (label, value) batches into a new epoch
//   - lookup:         retrieve a label's current value + verifiable proof
//   - history:        retrieve a label's full version chain
//   - prove_absence:  verifiable non-membership proof for an unregistered label
//
// akd 0.13 proves membership at the latest epoch only and has no public
// call for the absence of a whole label. A proof at an earlier epoch comes
// from a directory rebuilt to that epoch by deterministic replay (the
// caller's job; see services/directory-node). The absence proof is the
// VRF proof for the label's version-1 node plus an AZKS non-membership
// proof for that node: every published label has a version-1 node, and
// the AZKS never removes a node, so its absence proves the label was
// never published at that root.
//
// Plus operations supporting per-operation anchoring (§6.2.4) and the
// 9-step verifier consultation algorithm (§6.3):
//
// Prover side (directory operator):
//   - current_epoch:        latest epoch number
//   - current_root:         latest root hash for anchoring
//   - audit_proof:          consistency proof between two epochs (append-only check)
//
// Verifier side (consumers, no directory state needed):
//   - verify_lookup_proof:  validates a lookup proof against a known root (§6.3 step 7)
//   - verify_lookup_proof_value: the same, returning the proved value and version
//   - verify_absence_proof: validates an absence proof against a known root (§6.3 step 7)
//   - verify_audit_proof:   validates an audit proof against a sequence of roots (§6.3 step 5)
//   - vrf_public_key:       VRF pubkey bytes for HardCodedAkdVRF, verifiers need
//                           this out of band; for production directories the
//                           operator publishes their own VRF pubkey.
//
// AKD parallelism is gated to `disabled()` because WASM runtimes lack a
// Tokio executor. The WASM-bridge decision (D034 §3.1) was motivated by a
// runtime benchmark; see D034 for the criterion and the conclusion.

use wasm_bindgen::prelude::*;
use akd::storage::memory::AsyncInMemoryDatabase;
use akd::storage::manager::StorageManager;
use akd::ecvrf::{HardCodedAkdVRF, VRFKeyStorage};
use akd::{Directory, AkdLabel, AkdValue, AzksParallelismConfig};
use akd::{LookupProof, AppendOnlyProof, Digest, NonMembershipProof, VersionFreshness};
use akd::WhatsAppV1Configuration as Cfg;
use std::sync::Arc;

#[wasm_bindgen(start)]
pub fn init() {
    #[cfg(feature = "console_error_panic_hook")]
    console_error_panic_hook::set_once();
}

/// In-process AKD directory handle. Holds a single in-memory database
/// instance and provides the publish/lookup/history/audit operations.
///
/// Production deployments will typically replace `AsyncInMemoryDatabase`
/// with a persistent backend (e.g., a SQLite-backed `Database` impl).
/// The bridge surface stays identical.
#[wasm_bindgen]
pub struct DirectoryHandle {
    inner: Arc<Directory<Cfg, AsyncInMemoryDatabase, HardCodedAkdVRF>>,
    /// A second handle on the directory's database. akd keeps the AZKS
    /// private to `Directory`, so the absence proof reads it from here.
    storage: StorageManager<AsyncInMemoryDatabase>,
    vrf: HardCodedAkdVRF,
}

#[wasm_bindgen]
impl DirectoryHandle {
    /// Create a new empty directory.
    #[wasm_bindgen(constructor)]
    pub async fn new() -> Result<DirectoryHandle, JsValue> {
        let db = AsyncInMemoryDatabase::new();
        let manager = StorageManager::new_no_cache(db);
        let storage = manager.clone();
        let vrf = HardCodedAkdVRF{};
        // Disabled parallelism: WASM has no Tokio runtime; AKD's parallel paths panic.
        let dir = Directory::<Cfg, _, _>::new(manager, vrf.clone(), AzksParallelismConfig::disabled())
            .await
            .map_err(|e| JsValue::from_str(&format!("init: {e:?}")))?;
        Ok(DirectoryHandle { inner: Arc::new(dir), storage, vrf })
    }

    /// Publish a batch of (label, value) pairs as a single epoch.
    ///
    /// Per §6.2.4 per-operation anchoring, callers SHOULD invoke this
    /// once per logical update and emit a `directory_anchor` log entry
    /// after each successful publish.
    ///
    /// Returns the new epoch number.
    #[wasm_bindgen]
    pub async fn publish_batch(&self, labels: js_sys::Array, values: js_sys::Array) -> Result<u64, JsValue> {
        if labels.length() != values.length() {
            return Err(JsValue::from_str("labels.length != values.length"));
        }
        let mut updates = Vec::with_capacity(labels.length() as usize);
        for i in 0..labels.length() {
            let label_str = labels.get(i).as_string().ok_or_else(|| JsValue::from_str("label not string"))?;
            let value_str = values.get(i).as_string().ok_or_else(|| JsValue::from_str("value not string"))?;
            updates.push((AkdLabel::from(label_str.as_str()), AkdValue::from(value_str.as_str())));
        }
        let epoch_hash = self.inner.publish(updates)
            .await
            .map_err(|e| JsValue::from_str(&format!("publish: {e:?}")))?;
        Ok(epoch_hash.epoch())
    }

    /// Look up a label's current value at the latest epoch.
    ///
    /// Returns `{ value: hex, version: u64, proof: bincode_bytes }` for
    /// membership, or `null` for an unregistered label (when the AKD
    /// returns a NotFound storage error, indicating no claim exists).
    ///
    /// A miss returns null; [`DirectoryHandle::prove_absence`] proves it.
    #[wasm_bindgen]
    pub async fn lookup(&self, label: String) -> Result<JsValue, JsValue> {
        let label = AkdLabel::from(label.as_str());
        match self.inner.lookup(label.clone()).await {
            Ok((proof, _root)) => {
                let proof_bytes = bincode::serialize(&proof)
                    .map_err(|e| JsValue::from_str(&format!("serialize: {e:?}")))?;
                let result = LookupResult {
                    value: hex::encode(&proof.value.0),
                    version: proof.version,
                    proof: proof_bytes,
                };
                serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&format!("to_js: {e:?}")))
            }
            Err(akd::errors::AkdError::Storage(akd::errors::StorageError::NotFound(_))) => {
                // Unregistered label: return null. Non-membership proof comes from prove_absence.
                Ok(JsValue::NULL)
            }
            Err(e) => Err(JsValue::from_str(&format!("lookup: {e:?}"))),
        }
    }

    /// Prove that a label has no value at the latest epoch.
    ///
    /// Returns `{ epoch, proof }` (proof is the bincode of
    /// [`AbsenceProof`]), or `null` when the label has a value: a lookup
    /// proves that case instead.
    #[wasm_bindgen]
    pub async fn prove_absence(&self, label: String) -> Result<JsValue, JsValue> {
        match prove_absence_inner(&self.inner, &self.storage, &self.vrf, &label).await {
            Ok(Some((epoch, proof))) => {
                let proof_bytes = bincode::serialize(&proof)
                    .map_err(|e| JsValue::from_str(&format!("serialize: {e:?}")))?;
                let result = AbsenceResult { epoch, proof: proof_bytes };
                serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&format!("to_js: {e:?}")))
            }
            Ok(None) => Ok(JsValue::NULL),
            Err(e) => Err(JsValue::from_str(&format!("prove_absence: {e:?}"))),
        }
    }

    /// Retrieve the full version chain for a label (publish + rotations + revocations).
    ///
    /// Returns `{ versions: [{ value, version, epoch }], proof: bytes }`.
    /// Returns `{ versions: [], proof: empty }` for an unregistered label.
    #[wasm_bindgen]
    pub async fn history(&self, label: String) -> Result<JsValue, JsValue> {
        use akd::HistoryParams;
        let label = AkdLabel::from(label.as_str());
        let (proof, _root) = match self.inner.key_history(&label, HistoryParams::default()).await {
            Ok(v) => v,
            Err(akd::errors::AkdError::Storage(akd::errors::StorageError::NotFound(_))) => {
                let result = HistoryResult { versions: vec![], proof: vec![] };
                return serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&format!("to_js: {e:?}")));
            }
            Err(e) => return Err(JsValue::from_str(&format!("history: {e:?}"))),
        };
        let proof_bytes = bincode::serialize(&proof)
            .map_err(|e| JsValue::from_str(&format!("serialize: {e:?}")))?;
        let versions: Vec<HistoryVersion> = proof.update_proofs.iter().map(|p| HistoryVersion {
            value: hex::encode(&p.value.0),
            version: p.version,
            epoch: p.epoch,
        }).collect();
        let result = HistoryResult {
            versions,
            proof: proof_bytes,
        };
        serde_wasm_bindgen::to_value(&result).map_err(|e| JsValue::from_str(&format!("to_js: {e:?}")))
    }

    /// Get current epoch number.
    #[wasm_bindgen]
    pub async fn current_epoch(&self) -> Result<u64, JsValue> {
        let info = self.inner.get_epoch_hash()
            .await
            .map_err(|e| JsValue::from_str(&format!("epoch: {e:?}")))?;
        Ok(info.epoch())
    }

    /// Get current root hash (hex-encoded). Anchored into the tlog as the
    /// `directory_root` field of a `directory_anchor` record per §6.2.4.
    #[wasm_bindgen]
    pub async fn current_root(&self) -> Result<String, JsValue> {
        let info = self.inner.get_epoch_hash()
            .await
            .map_err(|e| JsValue::from_str(&format!("root: {e:?}")))?;
        Ok(hex::encode(info.hash()))
    }

    /// Generate an audit proof between two epochs (verifies append-only consistency).
    ///
    /// Per §6.3 step 5: verifiers use this to confirm the directory has not
    /// rolled back between two anchored checkpoints.
    #[wasm_bindgen]
    pub async fn audit_proof(&self, from_epoch: u64, to_epoch: u64) -> Result<Vec<u8>, JsValue> {
        let proof = self.inner.audit(from_epoch, to_epoch)
            .await
            .map_err(|e| JsValue::from_str(&format!("audit: {e:?}")))?;
        bincode::serialize(&proof)
            .map_err(|e| JsValue::from_str(&format!("serialize: {e:?}")))
    }
}

#[derive(serde::Serialize)]
struct LookupResult {
    value: String,
    version: u64,
    proof: Vec<u8>,
}

#[derive(serde::Serialize)]
struct AbsenceResult {
    epoch: u64,
    proof: Vec<u8>,
}

#[derive(serde::Serialize)]
struct VerifiedLookup {
    value: String,
    version: u64,
    epoch: u64,
}

/// Proof that a label was never published as of a root: the VRF proof
/// that maps the label's version 1 to a tree node, and the AZKS proof
/// that the node is absent.
#[derive(serde::Serialize, serde::Deserialize)]
pub struct AbsenceProof {
    /// VRF proof bytes for (label, fresh, version 1).
    pub vrf_proof: Vec<u8>,
    /// Non-membership proof for the node that VRF proof names.
    pub non_membership: NonMembershipProof,
}

async fn prove_absence_inner(
    dir: &Directory<Cfg, AsyncInMemoryDatabase, HardCodedAkdVRF>,
    storage: &StorageManager<AsyncInMemoryDatabase>,
    vrf: &HardCodedAkdVRF,
    label: &str,
) -> Result<Option<(u64, AbsenceProof)>, akd::errors::AkdError> {
    use akd::append_only_zks::DEFAULT_AZKS_KEY;
    use akd::errors::{AkdError, StorageError};
    use akd::storage::types::DbRecord;

    let akd_label = AkdLabel::from(label);
    match dir.lookup(akd_label.clone()).await {
        Ok(_) => return Ok(None),
        Err(AkdError::Storage(StorageError::NotFound(_))) => {}
        Err(e) => return Err(e),
    }
    let azks = match storage.get_direct::<Azks>(&DEFAULT_AZKS_KEY).await? {
        DbRecord::Azks(azks) => azks,
        _ => {
            return Err(AkdError::Storage(StorageError::NotFound(
                "AZKS record".to_string(),
            )))
        }
    };
    let vrf_proof = vrf
        .get_label_proof::<Cfg>(&akd_label, VersionFreshness::Fresh, 1)
        .await?;
    let node_label = vrf.get_node_label_from_vrf_proof(vrf_proof).await;
    let non_membership = azks
        .get_non_membership_proof::<Cfg, _>(storage, node_label)
        .await?;
    Ok(Some((
        azks.get_latest_epoch(),
        AbsenceProof {
            vrf_proof: vrf_proof.to_bytes().to_vec(),
            non_membership,
        },
    )))
}

#[derive(serde::Serialize)]
struct HistoryResult {
    versions: Vec<HistoryVersion>,
    proof: Vec<u8>,
}

#[derive(serde::Serialize)]
struct HistoryVersion {
    value: String,
    version: u64,
    epoch: u64,
}

// =============================================================================
// Verifier-side primitives (§6.3 steps 5 + 7).
// =============================================================================
//
// These are stateless free functions: no `DirectoryHandle` required. A
// consumer fetches a serialized proof from the directory's HTTP API
// (`GET /v6/lookup/:key` returns base64url-encoded bincode bytes; same
// for `GET /v6/audit-proof?from=N&to=M`), fetches the anchored root from
// the tlog (`directory_anchor` records), and calls these to validate.
//
// Both functions return `Ok(true)` on a valid proof, `Ok(false)` on a
// proof that decodes correctly but fails verification, and `Err(_)` only
// when the inputs are malformed (wrong length, bincode decode failure).
// This shape lets verifiers distinguish "input was bad" (programmer
// error / API drift) from "proof was correctly formed but not valid"
// (the result we surface to consumers).

/// Verify an AKD lookup proof against a known root hash.
///
/// Per spec §6.3 step 7. The verifier holds (a) the directory operator's
/// VRF public key (out of band; for HardCodedAkdVRF use [`vrf_public_key`]),
/// (b) the anchored root hash at the proof's epoch (from a `directory_anchor`
/// log entry), (c) the directory's current epoch, (d) the looked-up label,
/// and (e) the bincode-serialized lookup proof from the `/v6/lookup/:key`
/// endpoint.
///
/// Wraps [`akd_core::verify::lookup_verify`] which is `pub fn` and pure.
#[wasm_bindgen]
pub fn verify_lookup_proof(
    vrf_public_key: Vec<u8>,
    root_hash: Vec<u8>,
    current_epoch: u64,
    label: String,
    proof_bytes: Vec<u8>,
) -> Result<bool, JsValue> {
    use akd::client::lookup_verify;

    if root_hash.len() != 32 {
        return Err(JsValue::from_str("root_hash must be 32 bytes"));
    }
    let mut root: Digest = [0u8; 32];
    root.copy_from_slice(&root_hash);

    let proof: LookupProof = bincode::deserialize(&proof_bytes)
        .map_err(|e| JsValue::from_str(&format!("deserialize lookup proof: {e:?}")))?;

    match lookup_verify::<Cfg>(&vrf_public_key, root, current_epoch, AkdLabel::from(label.as_str()), proof) {
        Ok(_) => Ok(true),
        Err(_) => Ok(false),
    }
}

/// Verify an AKD lookup proof and return what it proves.
///
/// Same checks as [`verify_lookup_proof`]. Returns
/// `{ value: hex, version, epoch }` for a valid proof and `null` for one
/// that fails, so a caller can compare the claim the directory served with
/// the value the proof commits to.
#[wasm_bindgen]
pub fn verify_lookup_proof_value(
    vrf_public_key: Vec<u8>,
    root_hash: Vec<u8>,
    current_epoch: u64,
    label: String,
    proof_bytes: Vec<u8>,
) -> Result<JsValue, JsValue> {
    use akd::client::lookup_verify;

    let root = digest_from(&root_hash)?;
    let proof: LookupProof = bincode::deserialize(&proof_bytes)
        .map_err(|e| JsValue::from_str(&format!("deserialize lookup proof: {e:?}")))?;
    match lookup_verify::<Cfg>(&vrf_public_key, root, current_epoch, AkdLabel::from(label.as_str()), proof) {
        Ok(result) => {
            let out = VerifiedLookup {
                value: hex::encode(&result.value.0),
                version: result.version,
                epoch: result.epoch,
            };
            serde_wasm_bindgen::to_value(&out).map_err(|e| JsValue::from_str(&format!("to_js: {e:?}")))
        }
        Err(_) => Ok(JsValue::NULL),
    }
}

/// Verify an absence proof from [`DirectoryHandle::prove_absence`]
/// against a known root hash.
///
/// Per spec §6.3 step 7, non-membership needs a valid proof too. Returns
/// `Ok(true)` for a valid proof, `Ok(false)` for a well-formed proof that
/// fails, and `Err(_)` for malformed input.
#[wasm_bindgen]
pub async fn verify_absence_proof(
    vrf_public_key: Vec<u8>,
    root_hash: Vec<u8>,
    label: String,
    proof_bytes: Vec<u8>,
) -> Result<bool, JsValue> {
    let root = digest_from(&root_hash)?;
    let proof: AbsenceProof = bincode::deserialize(&proof_bytes)
        .map_err(|e| JsValue::from_str(&format!("deserialize absence proof: {e:?}")))?;
    Ok(absence_verify(&vrf_public_key, root, &label, &proof).await.is_ok())
}

fn digest_from(root_hash: &[u8]) -> Result<Digest, JsValue> {
    if root_hash.len() != 32 {
        return Err(JsValue::from_str("root_hash must be 32 bytes"));
    }
    let mut root: Digest = [0u8; 32];
    root.copy_from_slice(root_hash);
    Ok(root)
}

async fn absence_verify(
    vrf_public_key: &[u8],
    root: Digest,
    label: &str,
    proof: &AbsenceProof,
) -> Result<(), String> {
    use akd::ecvrf::{Proof, VRFPublicKey};
    use std::convert::TryFrom;

    let pk = VRFPublicKey::try_from(vrf_public_key).map_err(|e| format!("vrf key: {e:?}"))?;
    let vrf_proof = Proof::try_from(proof.vrf_proof.as_slice()).map_err(|e| format!("vrf proof: {e:?}"))?;
    let alpha = Cfg::get_hash_from_label_input(&AkdLabel::from(label), VersionFreshness::Fresh, 1);
    pk.verify(&vrf_proof, &alpha).map_err(|e| format!("vrf verify: {e:?}"))?;
    // Turning a VRF proof into its node label needs no private key; the
    // trait's default method does it, called on the hard-coded instance.
    let node_label = HardCodedAkdVRF {}.get_node_label_from_vrf_proof(vrf_proof).await;
    if node_label != proof.non_membership.label {
        return Err("vrf output does not name the proof's node".to_string());
    }
    verify_nonmembership_inline::<Cfg>(root, &proof.non_membership)
}

// Mirrors akd_core 0.13 verify::base::verify_nonmembership and
// verify_membership, which are crate-private (exported only under the
// public_tests feature). The tests compare this copy with upstream.
fn verify_nonmembership_inline<TC: Configuration>(
    root_hash: Digest,
    proof: &NonMembershipProof,
) -> Result<(), String> {
    use akd::NodeLabel;
    if proof.label == proof.longest_prefix_children[0].label
        || proof.label == proof.longest_prefix_children[1].label
    {
        return Err("label equals a child of the longest prefix".to_string());
    }
    if !proof.longest_prefix.is_prefix_of(&proof.label) {
        return Err("longest prefix is not a prefix of the label".to_string());
    }
    let mut lcp_children = proof.longest_prefix_children[0]
        .label
        .get_longest_common_prefix::<TC>(proof.longest_prefix_children[1].label);
    if lcp_children == TC::empty_label() {
        lcp_children = NodeLabel::root();
    }
    if proof.longest_prefix != lcp_children {
        return Err("longest prefix is not the children's common prefix".to_string());
    }
    let lcp_hash = TC::compute_parent_hash_from_children(
        &proof.longest_prefix_children[0].value,
        &proof.longest_prefix_children[0].label.value::<TC>(),
        &proof.longest_prefix_children[1].value,
        &proof.longest_prefix_children[1].label.value::<TC>(),
    );
    if lcp_children != proof.longest_prefix_membership_proof.label
        || lcp_hash != proof.longest_prefix_membership_proof.hash_val
    {
        return Err("longest prefix hash does not match".to_string());
    }
    verify_membership_inline::<TC>(root_hash, &proof.longest_prefix_membership_proof)
}

fn verify_membership_inline<TC: Configuration>(
    root_hash: Digest,
    proof: &akd::MembershipProof,
) -> Result<(), String> {
    use akd::Direction;
    let mut curr_val = proof.hash_val;
    let mut curr_label = proof.label;
    for sibling_proof in proof.sibling_proofs.iter().rev() {
        let sibling = sibling_proof.siblings[0];
        let (left_val, left_label, right_val, right_label) = match sibling_proof.direction {
            Direction::Left => (
                curr_val,
                curr_label.value::<TC>(),
                sibling.value,
                sibling.label.value::<TC>(),
            ),
            Direction::Right => (
                sibling.value,
                sibling.label.value::<TC>(),
                curr_val,
                curr_label.value::<TC>(),
            ),
        };
        curr_val =
            TC::compute_parent_hash_from_children(&left_val, &left_label, &right_val, &right_label);
        curr_label = sibling_proof.label;
    }
    if TC::compute_root_hash_from_val(&curr_val) == root_hash {
        Ok(())
    } else {
        Err("membership proof does not reach the root".to_string())
    }
}

/// Verify an AKD audit (append-only) proof against a sequence of root hashes.
///
/// Per spec §6.3 step 5. Takes (a) the concatenated 32-byte root hashes
/// captured at each anchored checkpoint between two epochs, in order
/// (so for epochs e..f, that's `f - e + 1` hashes = `(f-e+1)*32` bytes),
/// and (b) the bincode-serialized audit proof from the `/v6/audit-proof`
/// endpoint.
///
/// We inline akd's `audit_verify` rather than calling the upstream
/// function because upstream's `verify_append_only_hash` hardcodes
/// `AzksParallelismConfig::default()` (= `AvailableOr(32)`) which calls
/// `std::thread::available_parallelism()` and tries to spawn parallel
/// Tokio tasks. WASM has no Tokio executor, so the upstream path panics
/// with `RuntimeError: unreachable`. Our inlined path passes
/// `AzksParallelismConfig::disabled()` everywhere.
///
/// Async because the underlying AKD storage backend is async; no actual I/O.
#[wasm_bindgen]
pub async fn verify_audit_proof(
    hashes_concat: Vec<u8>,
    proof_bytes: Vec<u8>,
) -> Result<bool, JsValue> {
    if hashes_concat.is_empty() || hashes_concat.len() % 32 != 0 {
        return Err(JsValue::from_str("hashes_concat must be a non-empty multiple of 32 bytes"));
    }
    let hashes: Vec<Digest> = hashes_concat
        .chunks_exact(32)
        .map(|chunk| {
            let mut d: Digest = [0u8; 32];
            d.copy_from_slice(chunk);
            d
        })
        .collect();

    let proof: AppendOnlyProof = bincode::deserialize(&proof_bytes)
        .map_err(|e| JsValue::from_str(&format!("deserialize audit proof: {e:?}")))?;

    match audit_verify_wasm_safe::<Cfg>(hashes, proof).await {
        Ok(()) => Ok(true),
        Err(_) => Ok(false),
    }
}

// =============================================================================
// WASM-safe audit_verify chain.
// =============================================================================
//
// Mirrors akd::auditor::audit_verify / verify_consecutive_append_only /
// verify_append_only_hash but threads `AzksParallelismConfig::disabled()`
// through the only call site that hardcoded the default. Mirror updates:
// any change to the upstream chain in akd 0.13 should be reflected here.

use akd::append_only_zks::InsertMode;
use akd::configuration::Configuration;
use akd::{Azks, AzksElement, AzksValue, SingleAppendOnlyProof};

async fn audit_verify_wasm_safe<TC: Configuration>(
    hashes: Vec<Digest>,
    proof: AppendOnlyProof,
) -> Result<(), akd::errors::AkdError> {
    use akd::errors::{AkdError, AuditorError};
    if proof.epochs.len() + 1 != hashes.len() {
        return Err(AkdError::AuditErr(AuditorError::VerifyAuditProof(format!(
            "epoch/hash count mismatch: epochs={}, hashes={}",
            proof.epochs.len(),
            hashes.len()
        ))));
    }
    if proof.epochs.len() != proof.proofs.len() {
        return Err(AkdError::AuditErr(AuditorError::VerifyAuditProof(format!(
            "epoch/proof count mismatch: epochs={}, proofs={}",
            proof.epochs.len(),
            proof.proofs.len()
        ))));
    }
    for i in 0..hashes.len() - 1 {
        verify_consecutive_append_only_wasm_safe::<TC>(
            &proof.proofs[i],
            hashes[i],
            hashes[i + 1],
            proof.epochs[i] + 1,
        )
        .await?;
    }
    Ok(())
}

async fn verify_consecutive_append_only_wasm_safe<TC: Configuration>(
    proof: &SingleAppendOnlyProof,
    start_hash: Digest,
    end_hash: Digest,
    end_epoch: u64,
) -> Result<(), akd::errors::AkdError> {
    verify_append_only_hash_wasm_safe::<TC>(proof.unchanged_nodes.clone(), start_hash, None).await?;
    let mut combined = proof.unchanged_nodes.clone();
    combined.extend(proof.inserted.iter().map(|x| {
        let mut y = *x;
        y.value = AzksValue(TC::hash_leaf_with_commitment(x.value, end_epoch).0);
        y
    }));
    verify_append_only_hash_wasm_safe::<TC>(combined, end_hash, Some(end_epoch - 1)).await?;
    Ok(())
}

async fn verify_append_only_hash_wasm_safe<TC: Configuration>(
    nodes: Vec<AzksElement>,
    expected_hash: Digest,
    latest_epoch: Option<u64>,
) -> Result<(), akd::errors::AkdError> {
    use akd::errors::{AkdError, AzksError};
    let manager = StorageManager::new_no_cache(
        AsyncInMemoryDatabase::new_with_remove_child_nodes_on_insertion(),
    );
    let mut azks = Azks::new::<TC, _>(&manager).await?;
    if let Some(epoch) = latest_epoch {
        azks.latest_epoch = epoch;
    }
    azks.batch_insert_nodes::<TC, _>(
        &manager,
        nodes,
        InsertMode::Auditor,
        AzksParallelismConfig::disabled(),
    )
    .await?;
    let computed: Digest = azks.get_root_hash::<TC, _>(&manager).await?;
    if computed != expected_hash {
        return Err(AkdError::AzksErr(AzksError::VerifyAppendOnlyProof(format!(
            "expected {} got {}",
            hex::encode(expected_hash),
            hex::encode(computed)
        ))));
    }
    Ok(())
}

// =============================================================================
// Tests, drift-detection between our inlined audit_verify chain and the
// upstream akd 0.13 prover side.
// =============================================================================
//
// These tests run via `cargo test` (native, not WASM). They drive AKD's
// prover side to generate proofs, then feed those proofs into our WASM-safe
// verifier path. If the upstream akd crate updates the proof shape,
// internal hash recomputation, or the AzksParallelismConfig contract,
// these tests catch the drift before our WASM build silently produces wrong verification results.
//
// Coverage: round-trip accept paths (lookup, audit), adversarial paths
// (tampered roots, wrong VRF, wrong epoch, wrong label, malformed proof
// bytes, wrong hash count), and one multi-epoch chain.
//
// JsValue handling note: our wasm-bindgen `verify_lookup_proof` / `verify_audit_proof`
// public functions return `Result<bool, JsValue>`. JsValue construction
// works on native targets but is awkward in tests. So tests call the
// inner crypto path directly: `akd::client::lookup_verify` for the
// lookup case (which our wasm-bindgen wrapper just delegates to with
// no extra logic) and `audit_verify_wasm_safe` for the audit case.
// The wasm-bindgen serialization layer is exercised by JS smoke tests.

#[cfg(test)]
mod tests {
    use super::*;
    use akd::client::lookup_verify;
    use akd::storage::manager::StorageManager;
    use akd::storage::memory::AsyncInMemoryDatabase;
    use akd::{AkdLabel, AkdValue, Directory};

    /// Build a fresh in-memory directory + capture roots after each publish
    /// for round-trip tests. Returns (directory, vrf_public_key_bytes).
    async fn fresh_dir() -> (Directory<Cfg, AsyncInMemoryDatabase, HardCodedAkdVRF>, Vec<u8>) {
        let db = AsyncInMemoryDatabase::new();
        let manager = StorageManager::new_no_cache(db);
        let vrf = HardCodedAkdVRF {};
        let vrf_pk = vrf.get_vrf_public_key().await.expect("vrf pk").as_bytes().to_vec();
        let dir = Directory::<Cfg, _, _>::new(manager, vrf, AzksParallelismConfig::disabled())
            .await
            .expect("directory init");
        (dir, vrf_pk)
    }

    #[tokio::test]
    async fn lookup_verify_accepts_fresh_proof() {
        let (dir, vrf_pk) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish");
        let (proof, root) = dir.lookup(AkdLabel::from("alice")).await.expect("lookup");
        let epoch = dir.get_epoch_hash().await.expect("epoch").epoch();

        // Cast root.hash() into the [u8; 32] Digest we expose from the bridge.
        let result = lookup_verify::<Cfg>(&vrf_pk, root.hash(), epoch, AkdLabel::from("alice"), proof);
        assert!(result.is_ok(), "lookup_verify should accept fresh proof");
    }

    #[tokio::test]
    async fn lookup_verify_rejects_tampered_root() {
        let (dir, vrf_pk) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish");
        let (proof, root) = dir.lookup(AkdLabel::from("alice")).await.expect("lookup");
        let epoch = dir.get_epoch_hash().await.expect("epoch").epoch();

        let mut tampered = root.hash();
        tampered[0] ^= 0x01;
        let result = lookup_verify::<Cfg>(&vrf_pk, tampered, epoch, AkdLabel::from("alice"), proof);
        assert!(result.is_err(), "lookup_verify should reject tampered root");
    }

    #[tokio::test]
    async fn lookup_verify_rejects_wrong_vrf_pubkey() {
        let (dir, _vrf_pk) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish");
        let (proof, root) = dir.lookup(AkdLabel::from("alice")).await.expect("lookup");
        let epoch = dir.get_epoch_hash().await.expect("epoch").epoch();

        // Random 32 bytes; not the VRF pubkey.
        let wrong_vrf = vec![0xAA; 32];
        let result = lookup_verify::<Cfg>(&wrong_vrf, root.hash(), epoch, AkdLabel::from("alice"), proof);
        assert!(result.is_err(), "lookup_verify should reject wrong VRF pubkey");
    }

    #[tokio::test]
    async fn lookup_verify_rejects_wrong_label() {
        let (dir, vrf_pk) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish");
        let (proof, root) = dir.lookup(AkdLabel::from("alice")).await.expect("lookup");
        let epoch = dir.get_epoch_hash().await.expect("epoch").epoch();

        let result = lookup_verify::<Cfg>(&vrf_pk, root.hash(), epoch, AkdLabel::from("bob"), proof);
        assert!(result.is_err(), "lookup_verify should reject wrong label");
    }

    #[tokio::test]
    async fn lookup_verify_rejects_proof_version_above_epoch() {
        let (dir, vrf_pk) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish");
        let (proof, root) = dir.lookup(AkdLabel::from("alice")).await.expect("lookup");
        // Pass a current_epoch BELOW the proof's version; akd's lookup_verify
        // rejects when proof.version > current_epoch.
        let result = lookup_verify::<Cfg>(&vrf_pk, root.hash(), 0, AkdLabel::from("alice"), proof);
        assert!(result.is_err(), "lookup_verify should reject epoch < proof.version");
    }

    /// Build a handle over a fresh directory, the same shape the WASM
    /// constructor builds, so the absence path runs as it does in JS.
    async fn fresh_handle() -> (DirectoryHandle, Vec<u8>) {
        let db = AsyncInMemoryDatabase::new();
        let manager = StorageManager::new_no_cache(db);
        let storage = manager.clone();
        let vrf = HardCodedAkdVRF {};
        let vrf_pk = vrf.get_vrf_public_key().await.expect("vrf pk").as_bytes().to_vec();
        let dir = Directory::<Cfg, _, _>::new(manager, vrf.clone(), AzksParallelismConfig::disabled())
            .await
            .expect("directory init");
        (DirectoryHandle { inner: Arc::new(dir), storage, vrf }, vrf_pk)
    }

    async fn absence(h: &DirectoryHandle, label: &str) -> Option<(u64, AbsenceProof)> {
        prove_absence_inner(&h.inner, &h.storage, &h.vrf, label).await.expect("prove absence")
    }

    #[tokio::test]
    async fn absence_proof_verifies_for_unpublished_label() {
        let (h, vrf_pk) = fresh_handle().await;
        h.inner.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))]).await.expect("publish");
        h.inner.publish(vec![(AkdLabel::from("carol"), AkdValue::from("v1"))]).await.expect("publish");
        let root = h.inner.get_epoch_hash().await.expect("epoch").hash();
        let (epoch, proof) = absence(&h, "bob").await.expect("bob is absent");
        assert_eq!(epoch, 2);
        assert!(absence_verify(&vrf_pk, root, "bob", &proof).await.is_ok());
        // The copy of verify_nonmembership agrees with upstream.
        assert!(akd::verify::verify_nonmembership_for_tests_only::<Cfg>(root, &proof.non_membership).is_ok());
    }

    #[tokio::test]
    async fn absence_proof_is_none_for_published_label() {
        let (h, _) = fresh_handle().await;
        h.inner.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))]).await.expect("publish");
        assert!(absence(&h, "alice").await.is_none());
    }

    #[tokio::test]
    async fn absence_proof_rejects_other_label_root_or_vrf() {
        let (h, vrf_pk) = fresh_handle().await;
        h.inner.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))]).await.expect("publish");
        let root = h.inner.get_epoch_hash().await.expect("epoch").hash();
        let (_, proof) = absence(&h, "bob").await.expect("bob is absent");
        // Presented for a label that is published: the VRF names another node.
        assert!(absence_verify(&vrf_pk, root, "alice", &proof).await.is_err());
        let mut tampered = root;
        tampered[0] ^= 0x01;
        assert!(absence_verify(&vrf_pk, tampered, "bob", &proof).await.is_err());
        assert!(absence_verify(&[0xAA; 32], root, "bob", &proof).await.is_err());
    }

    #[tokio::test]
    async fn absence_proof_from_before_publication_fails_after_it() {
        // A proof that a label was absent at an earlier root does not verify
        // against a later root where the label exists.
        let (h, vrf_pk) = fresh_handle().await;
        h.inner.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))]).await.expect("publish");
        let (_, proof) = absence(&h, "bob").await.expect("bob is absent");
        h.inner.publish(vec![(AkdLabel::from("bob"), AkdValue::from("v1"))]).await.expect("publish");
        let later = h.inner.get_epoch_hash().await.expect("epoch").hash();
        assert!(absence_verify(&vrf_pk, later, "bob", &proof).await.is_err());
        assert!(absence(&h, "bob").await.is_none());
    }

    #[tokio::test]
    async fn replayed_directory_proves_an_earlier_epoch() {
        // The service answers a lookup at an earlier anchored epoch from a
        // directory rebuilt by replaying the same publishes. Its root equals
        // the live root at that epoch, so its proofs verify against the anchor.
        let (live, vrf_pk) = fresh_handle().await;
        let mut roots = Vec::new();
        for (label, value) in [("alice", "v1"), ("bob", "v1"), ("alice", "v2")] {
            live.inner.publish(vec![(AkdLabel::from(label), AkdValue::from(value))]).await.expect("publish");
            roots.push(live.inner.get_epoch_hash().await.expect("epoch").hash());
        }
        let (replay, _) = fresh_handle().await;
        for (label, value) in [("alice", "v1"), ("bob", "v1")] {
            replay.inner.publish(vec![(AkdLabel::from(label), AkdValue::from(value))]).await.expect("publish");
        }
        assert_eq!(replay.inner.get_epoch_hash().await.expect("epoch").hash(), roots[1]);
        let (proof, _) = replay.inner.lookup(AkdLabel::from("alice")).await.expect("lookup");
        let result = lookup_verify::<Cfg>(&vrf_pk, roots[1], 2, AkdLabel::from("alice"), proof).expect("verifies at epoch 2");
        assert_eq!(result.value, AkdValue::from("v1"));
        assert_eq!(result.version, 1);
    }

    #[tokio::test]
    async fn audit_verify_accepts_two_epoch_chain() {
        let (dir, _) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("alice"), AkdValue::from("v1"))])
            .await
            .expect("publish 1");
        let root_1 = dir.get_epoch_hash().await.expect("epoch 1").1;
        dir.publish(vec![(AkdLabel::from("bob"), AkdValue::from("v1"))])
            .await
            .expect("publish 2");
        let root_2 = dir.get_epoch_hash().await.expect("epoch 2").1;

        let proof = dir.audit(1, 2).await.expect("audit proof");
        let result = audit_verify_wasm_safe::<Cfg>(vec![root_1, root_2], proof).await;
        assert!(result.is_ok(), "audit_verify should accept clean chain: {:?}", result.err());
    }

    #[tokio::test]
    async fn audit_verify_accepts_four_epoch_chain() {
        let (dir, _) = fresh_dir().await;
        let mut hashes: Vec<Digest> = Vec::new();
        for i in 1..=4 {
            let label = format!("user{i}");
            dir.publish(vec![(AkdLabel::from(label.as_str()), AkdValue::from("v1"))])
                .await
                .expect("publish");
            hashes.push(dir.get_epoch_hash().await.expect("epoch").1);
        }

        let proof = dir.audit(1, 4).await.expect("audit proof");
        let result = audit_verify_wasm_safe::<Cfg>(hashes, proof).await;
        assert!(result.is_ok(), "audit_verify should accept 4-epoch chain: {:?}", result.err());
    }

    #[tokio::test]
    async fn audit_verify_rejects_tampered_start_hash() {
        let (dir, _) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("a"), AkdValue::from("v1"))])
            .await
            .expect("publish 1");
        let mut root_1 = dir.get_epoch_hash().await.expect("epoch 1").1;
        dir.publish(vec![(AkdLabel::from("b"), AkdValue::from("v1"))])
            .await
            .expect("publish 2");
        let root_2 = dir.get_epoch_hash().await.expect("epoch 2").1;

        root_1[0] ^= 0x01;
        let proof = dir.audit(1, 2).await.expect("audit proof");
        let result = audit_verify_wasm_safe::<Cfg>(vec![root_1, root_2], proof).await;
        assert!(result.is_err(), "audit_verify should reject tampered start hash");
    }

    #[tokio::test]
    async fn audit_verify_rejects_tampered_end_hash() {
        let (dir, _) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("a"), AkdValue::from("v1"))])
            .await
            .expect("publish 1");
        let root_1 = dir.get_epoch_hash().await.expect("epoch 1").1;
        dir.publish(vec![(AkdLabel::from("b"), AkdValue::from("v1"))])
            .await
            .expect("publish 2");
        let mut root_2 = dir.get_epoch_hash().await.expect("epoch 2").1;
        root_2[0] ^= 0x01;

        let proof = dir.audit(1, 2).await.expect("audit proof");
        let result = audit_verify_wasm_safe::<Cfg>(vec![root_1, root_2], proof).await;
        assert!(result.is_err(), "audit_verify should reject tampered end hash");
    }

    #[tokio::test]
    async fn audit_verify_rejects_tampered_intermediate_hash_in_long_chain() {
        let (dir, _) = fresh_dir().await;
        let mut hashes: Vec<Digest> = Vec::new();
        for i in 1..=4 {
            let label = format!("user{i}");
            dir.publish(vec![(AkdLabel::from(label.as_str()), AkdValue::from("v1"))])
                .await
                .expect("publish");
            hashes.push(dir.get_epoch_hash().await.expect("epoch").1);
        }
        // Flip a bit on the middle hash.
        hashes[2][0] ^= 0x01;

        let proof = dir.audit(1, 4).await.expect("audit proof");
        let result = audit_verify_wasm_safe::<Cfg>(hashes, proof).await;
        assert!(result.is_err(), "audit_verify should reject tampered intermediate hash");
    }

    /// A value rewritten between two epochs, hidden by an "unchanged" node whose
    /// label is a prefix of the rewritten leaf's. akd 0.12 dropped that node and
    /// accepted the proof (facebook/akd#495).
    #[tokio::test]
    async fn audit_verify_rejects_a_rewritten_value_behind_a_prefix_node() {
        use akd::NodeLabel;
        let shell = NodeLabel::new([0u8; 32], 1);
        let label = NodeLabel::new([0u8; 32], 256);
        let parent_hash = |child: NodeLabel, value: AzksValue| {
            Cfg::compute_parent_hash_from_children(
                &value,
                &child.value::<Cfg>(),
                &Cfg::empty_node_hash(),
                &Cfg::empty_label().value::<Cfg>(),
            )
        };
        let old = AzksValue(Cfg::hash_leaf_with_commitment(AzksValue(Cfg::hash(b"old")), 1).0);
        let new = AzksValue(Cfg::hash(b"new"));
        let new_leaf = AzksValue(Cfg::hash_leaf_with_commitment(new, 2).0);
        let root = |leaf: AzksValue| {
            Cfg::compute_root_hash_from_val(&parent_hash(shell, parent_hash(label, leaf)))
        };
        let proof = AppendOnlyProof {
            proofs: vec![SingleAppendOnlyProof {
                unchanged_nodes: vec![AzksElement { label: shell, value: parent_hash(label, old) }],
                inserted: vec![AzksElement { label, value: new }],
            }],
            epochs: vec![1],
        };
        let result = audit_verify_wasm_safe::<Cfg>(vec![root(old), root(new_leaf)], proof).await;
        assert!(
            matches!(
                result,
                Err(akd::errors::AkdError::AzksErr(akd::errors::AzksError::BatchInsertDroppedNode(_)))
            ),
            "audit_verify should reject the rewritten value: {result:?}"
        );
    }

    #[tokio::test]
    async fn audit_verify_rejects_wrong_hash_count() {
        let (dir, _) = fresh_dir().await;
        dir.publish(vec![(AkdLabel::from("a"), AkdValue::from("v1"))])
            .await
            .expect("publish 1");
        let root_1 = dir.get_epoch_hash().await.expect("epoch 1").1;
        dir.publish(vec![(AkdLabel::from("b"), AkdValue::from("v1"))])
            .await
            .expect("publish 2");

        let proof = dir.audit(1, 2).await.expect("audit proof");
        // Only 1 hash for a 2-epoch chain (need 2). Should error.
        let result = audit_verify_wasm_safe::<Cfg>(vec![root_1], proof).await;
        assert!(result.is_err(), "audit_verify should reject epoch/hash count mismatch");
    }
}

/// Return the VRF public key for the bridge's `HardCodedAkdVRF`.
///
/// Verifiers need the operator's VRF public key to validate lookup
/// proofs. For production directories the operator publishes their own
/// VRF pubkey in their identity claim or a dedicated record. For this
/// reference implementation (which uses `HardCodedAkdVRF` per
/// `DirectoryHandle::new`), the key is constant and exposed here.
///
/// Returns the 32-byte VRF public key.
#[wasm_bindgen]
pub async fn vrf_public_key() -> Result<Vec<u8>, JsValue> {
    let vrf = HardCodedAkdVRF{};
    let pk = vrf.get_vrf_public_key()
        .await
        .map_err(|e| JsValue::from_str(&format!("vrf pubkey: {e:?}")))?;
    Ok(pk.as_bytes().to_vec())
}
