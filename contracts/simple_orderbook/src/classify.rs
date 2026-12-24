//! Shared Intention **business** classification for filter / assemble / verify.
//!
//! Wraps `simple_orderbook_policy::classify_intention` with packed cell
//! parsing. Does **not** check CID Type-ID ownership — Sequencer routes first;
//! on-chain Verify keeps `ours_prefix` scoping separately.

use cid_intention_filter::{
    FILTER_ACCEPTED, FILTER_DEPOSIT_BELOW_MINIMUM, FILTER_MALFORMED_CELL, FILTER_MALFORMED_DIGEST,
    FILTER_UNSUPPORTED_ASSET,
};
use cid_protocol::Script as CidScript;
use ckb_std::ckb_types::packed::{CellOutput, Script};
use ckb_std::ckb_types::prelude::*;
use simple_orderbook_policy::classify_intention_excluding_process_lock;

use crate::ProcessError;

fn packed_to_cid_script(script: &Script) -> CidScript {
    let code_hash: [u8; 32] = script.code_hash().unpack();
    let hash_type: u8 = script.hash_type().into();
    CidScript {
        code_hash,
        hash_type,
        args: script.args().raw_data().to_vec(),
    }
}

/// Classify one packed Intention cell for Process business rules only.
///
/// `process_lock_code_hash` is `None` for `Process.filter` (no state / no
/// `load_script()`). Assemble / Verify pass the Process lock `code_hash`.
pub fn classify_packed_intention(output_bytes: &[u8], data: &[u8]) -> i8 {
    classify_packed_intention_excluding(output_bytes, data, None)
}

pub fn classify_packed_intention_excluding(
    output_bytes: &[u8],
    data: &[u8],
    process_lock_code_hash: Option<&[u8; 32]>,
) -> i8 {
    let Ok(output) = CellOutput::from_slice(output_bytes) else {
        return FILTER_MALFORMED_CELL;
    };
    classify_live_intention_excluding(
        &output.lock(),
        output.capacity().unpack(),
        output.type_().to_opt().as_ref(),
        data,
        process_lock_code_hash,
    )
}

/// Map filter reason → assemble / on-chain ProcessError (batch-aborting path).
pub fn filter_reason_to_process_error(reason: i8) -> Option<ProcessError> {
    match reason {
        x if x == FILTER_ACCEPTED => None,
        x if x == FILTER_MALFORMED_CELL => Some(ProcessError::IncompatibleBatch),
        x if x == FILTER_UNSUPPORTED_ASSET => Some(ProcessError::UnsupportedAsset),
        x if x == FILTER_MALFORMED_DIGEST => Some(ProcessError::BeneficiaryMissing),
        x if x == FILTER_DEPOSIT_BELOW_MINIMUM => Some(ProcessError::DepositBelowMinimum),
        _ => Some(ProcessError::IncompatibleBatch),
    }
}

/// Classify a live packed lock + capacity + optional type for assemble/verify.
#[allow(dead_code)]
pub fn classify_live_intention(
    lock: &Script,
    capacity: u64,
    type_script: Option<&Script>,
    data: &[u8],
) -> i8 {
    classify_live_intention_excluding(lock, capacity, type_script, data, None)
}

pub fn classify_live_intention_excluding(
    lock: &Script,
    capacity: u64,
    type_script: Option<&Script>,
    data: &[u8],
    process_lock_code_hash: Option<&[u8; 32]>,
) -> i8 {
    // Only these four TYPE_ID tokens have a defined precision here. Never
    // interpret an unregistered token on the same deployment as 18 decimals.
    if let Some(script) = type_script {
        if u8::from(script.hash_type()) == cid_protocol::SCRIPT_HASH_TYPE_TYPE {
            let hash: [u8; 32] = script.calc_script_hash().unpack();
            if !simple_orderbook_policy::TESTNET_QUOTES.contains(&hash) {
                return FILTER_UNSUPPORTED_ASSET;
            }
        }
    }
    let cid_lock = packed_to_cid_script(lock);
    let typ = type_script.map(|t| {
        let code_hash: [u8; 32] = t.code_hash().unpack();
        let hash_type: u8 = t.hash_type().into();
        (code_hash, hash_type)
    });
    let typ_ref = typ.as_ref().map(|(h, ht)| (h, *ht));
    classify_intention_excluding_process_lock(
        &cid_lock,
        capacity,
        typ_ref,
        data,
        process_lock_code_hash,
    )
}
