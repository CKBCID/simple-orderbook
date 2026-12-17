//! On-chain Process lock verification for the orderbook.
//!
//! The state cell may only be spent by a transaction that is **exactly** the
//! canonical settlement of the Intentions it spends: the transaction is
//! gathered into a `SettlementView` and re-planned by the same deterministic
//! planner `Process.assemble` uses (`simple_orderbook_policy::check_settlement`).
//! One comparison then covers price-time priority, slippage, fee handling,
//! residual order time and the whole capacity accounting (grill sections 3-5).
//!
//! Timeout / cancel refunds never spend the state cell (grill 7.6: the state
//! cell rides in a cell dep), so this lock has no refund path. Every input
//! besides the state cell must be one of this Process's Intentions and must be
//! settled by the canonical plan.

extern crate alloc;

use crate::classify::{classify_live_intention_excluding, filter_reason_to_process_error};
use crate::{Context, ProcessError};
use alloc::vec::Vec;
use cid_intention_filter::FILTER_ACCEPTED;
use cid_protocol::{is_type_id_script, CidArgs, Script as CidScript};
use ckb_cinnabar_verifier::{
    this_script_indices, this_script_pattern, Result, ScriptPattern, ScriptPlace, Verification,
};
use ckb_std::{
    ckb_constants::Source,
    ckb_types::{
        packed::Script,
        prelude::{Entity, Unpack},
    },
    high_level::{
        load_cell_capacity, load_cell_data, load_cell_lock, load_cell_occupied_capacity,
        load_cell_type, load_header, load_script, load_transaction,
    },
};
use simple_orderbook_policy::{
    check_settlement, CheckError, ProcessLockArgs, SettlementView, ViewOrder, ViewOutput,
};

#[derive(Default)]
pub struct Root;

impl Verification<Context> for Root {
    fn verify(&mut self, _name: &str, _ctx: &mut Context) -> Result<Option<&str>> {
        verify_process()?;
        Ok(None)
    }
}

/// Process verification runs as the **lock** of the state cell.
/// State cell **type** is the built-in TYPE_ID script (identity).
fn verify_process() -> Result<Option<&'static str>> {
    match this_script_pattern(ScriptPlace::Lock)? {
        ScriptPattern::Create => verify_create(),
        ScriptPattern::Transfer => {
            verify_canonical_settlement()?;
            Ok(None)
        }
        // Process must persist; burning the state cell is not a digest path.
        ScriptPattern::Burn => Err(ProcessError::ProcessPairInvalid.into()),
    }
}

/// First Process state cell: lock-group Create. Type must be built-in TYPE_ID;
/// uniqueness is enforced by that system script, not by this lock.
fn verify_create() -> Result<Option<&'static str>> {
    let output_indices = this_script_indices(Source::Output, ScriptPlace::Lock)?;
    if output_indices.len() != 1 {
        return Err(ProcessError::ProcessPairInvalid.into());
    }
    // Rarely executed (output-only mint); still reject malformed lock args.
    let _ = our_process_lock_args()?;
    require_type_id_type(output_indices[0], Source::Output)?;
    Ok(None)
}

fn our_process_lock_args() -> core::result::Result<ProcessLockArgs, ProcessError> {
    let script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    ProcessLockArgs::decode(&script.args().raw_data())
        .map_err(|_| ProcessError::ProcessLockArgsInvalid)
}

/// Transfer: exactly one Process lock input and one Process lock output.
///
/// Identity continuity: input and output must carry the **same** TYPE_ID type
/// script hash, identical Process lock scripts (including
/// [`ProcessLockArgs`] — CID identity must not change on recreate) and
/// identical state data (pairs / fee lock / fee rate / timeout have no update
/// path). The TYPE_ID must not appear on any non-Process-lock output.
///
/// Returns `(state input index, state output index, TYPE_ID script hash)`.
fn verify_lock_pair() -> Result<(usize, usize, [u8; 32])> {
    let input_indices = this_script_indices(Source::Input, ScriptPlace::Lock)?;
    let output_indices = this_script_indices(Source::Output, ScriptPlace::Lock)?;

    if input_indices.len() != 1 || output_indices.len() != 1 {
        return Err(ProcessError::ProcessPairInvalid.into());
    }
    // Decode/validate Process lock args early (Transfer only runs in this group).
    let _ = our_process_lock_args()?;
    let in_lock = load_cell_lock(input_indices[0], Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let out_lock = load_cell_lock(output_indices[0], Source::Output)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    if in_lock.as_slice() != out_lock.as_slice() {
        // Changing lock args would swap CID identity; reject explicitly.
        return Err(ProcessError::ProcessPairInvalid.into());
    }
    let in_data = load_cell_data(input_indices[0], Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let out_data = load_cell_data(output_indices[0], Source::Output)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    if in_data.as_slice() != out_data.as_slice() {
        // The state cell is configuration; a settlement must not rewrite it.
        return Err(ProcessError::ProcessPairInvalid.into());
    }
    let in_hash = require_type_id_type(input_indices[0], Source::Input)?;
    let out_hash = require_type_id_type(output_indices[0], Source::Output)?;
    if in_hash != out_hash {
        return Err(ProcessError::TypeIdInvalid.into());
    }
    forbid_type_id_on_non_process_outputs(&in_hash)?;
    Ok((input_indices[0], output_indices[0], in_hash))
}

/// The transaction must be exactly the canonical settlement of its inputs.
///
/// Spent Intentions are read in transaction input order, which is the round's
/// feed order (grill 3.7 / 3.8). Miner fee is whatever the transaction pays,
/// and the state cell funds it (grill 4.1).
fn verify_canonical_settlement() -> Result<Option<&'static str>> {
    let (state_in_index, state_out_index, our_type_hash) = verify_lock_pair()?;
    let expected_cid = our_process_lock_args()?;

    let state_data = load_cell_data(state_in_index, Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let state =
        simple_orderbook_policy::decode_state(&state_data).map_err(|_| ProcessError::ReadFailed)?;
    let state_in = load_cell_capacity(state_in_index, Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let state_occupied = load_cell_occupied_capacity(state_in_index, Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let state_out = load_cell_capacity(state_out_index, Source::Output)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;

    let orders = collect_spent_orders(state_in_index, &our_type_hash, &expected_cid)?;
    let outputs = collect_outputs(state_out_index)?;

    let tx = load_transaction().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let view = SettlementView {
        state,
        state_in,
        state_occupied,
        state_out,
        total_in: sum_capacity(Source::Input)?,
        total_out: sum_capacity(Source::Output)?,
        tx_molecule_len: tx.as_slice().len() as u64,
        orders,
        outputs,
    };
    check_settlement(&view).map_err(check_error_to_process_error)?;
    Ok(None)
}

fn check_error_to_process_error(err: CheckError) -> ProcessError {
    match err {
        CheckError::TooFewOrders | CheckError::TooManyOrders => ProcessError::BatchCountInvalid,
        CheckError::DuplicateLock | CheckError::NoPlan | CheckError::UnspendableInput => {
            ProcessError::IncompatibleBatch
        }
        CheckError::StateCapacity | CheckError::TxFee => ProcessError::CapacityInsufficient,
        CheckError::OutputCount => ProcessError::BeneficiaryMissing,
        CheckError::OutputMismatch => ProcessError::BeneficiaryAmountMismatch,
    }
}

/// Every input besides the state cell must be one of this Process's CID
/// Intentions; anything else is an unsupported funding input.
fn collect_spent_orders(
    state_in_index: usize,
    our_type_hash: &[u8; 32],
    expected_cid: &ProcessLockArgs,
) -> core::result::Result<Vec<ViewOrder>, ProcessError> {
    let process_script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let process_code: [u8; 32] = process_script.code_hash().unpack();
    let mut orders = Vec::new();

    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Input) {
            Ok(lock) => lock,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        };
        if i == state_in_index {
            continue;
        }
        let args = lock.args().raw_data();
        let Ok(cid) = CidArgs::decode(&args) else {
            return Err(ProcessError::UnsupportedFundingLock);
        };
        if &cid.process_type_hash != our_type_hash {
            return Err(ProcessError::UnsupportedFundingLock);
        }
        let lock_code_hash: [u8; 32] = lock.code_hash().unpack();
        let lock_hash_type: u8 = lock.hash_type().into();
        if !expected_cid.matches_intention_lock(&lock_code_hash, lock_hash_type) {
            return Err(ProcessError::CidLockMismatch);
        }
        let capacity =
            load_cell_capacity(i, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let data =
            load_cell_data(i, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let type_script =
            load_cell_type(i, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let reason = classify_live_intention_excluding(
            &lock,
            capacity,
            type_script.as_ref(),
            &data,
            Some(&process_code),
        );
        if reason != FILTER_ACCEPTED {
            return Err(
                filter_reason_to_process_error(reason).unwrap_or(ProcessError::IncompatibleBatch)
            );
        }
        let payload = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data)
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        let occupied = load_cell_occupied_capacity(i, Source::Input)
            .map_err(|_| ProcessError::ProcessPairInvalid)?;
        let (current_asset, amount_min) = match &type_script {
            Some(t) => {
                let hash: [u8; 32] = t.calc_script_hash().unpack();
                let amount = simple_orderbook_policy::parse_xudt_amount(&data)
                    .ok_or(ProcessError::UnsupportedAsset)?;
                (hash, amount)
            }
            None => (
                simple_orderbook_policy::CKB_TYPE_HASH,
                u128::from(capacity.saturating_sub(occupied)),
            ),
        };
        // First order (order_time == 0) compares by the height that confirmed
        // this Intention (grill 3.12 / 3.20); residuals inherit it.
        let confirm_height = if payload.order_time == 0 {
            let header = load_header(i, Source::Input).map_err(|_| ProcessError::ReadFailed)?;
            header.raw().number().unpack()
        } else {
            0
        };

        orders.push(ViewOrder {
            lock_args: args.to_vec(),
            lock_code_hash,
            lock_hash_type,
            user_lock: cid.entry.user_lock.clone(),
            payload,
            current_asset,
            capacity,
            occupied,
            amount_min,
            confirm_height,
            type_script: type_script.as_ref().map(|t| t.as_slice().to_vec()),
        });
    }
    Ok(orders)
}

/// Every output besides the state recreate, in transaction output order.
fn collect_outputs(state_out_index: usize) -> core::result::Result<Vec<ViewOutput>, ProcessError> {
    let mut outputs = Vec::new();
    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Output) {
            Ok(lock) => lock,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        };
        if i == state_out_index {
            continue;
        }
        let capacity =
            load_cell_capacity(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let data =
            load_cell_data(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let type_script =
            load_cell_type(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let occupied = load_cell_occupied_capacity(i, Source::Output)
            .map_err(|_| ProcessError::ProcessPairInvalid)?;
        let (asset, amount_min) = match &type_script {
            Some(t) => {
                let hash: [u8; 32] = t.calc_script_hash().unpack();
                let amount = simple_orderbook_policy::parse_xudt_amount(&data)
                    .ok_or(ProcessError::UnsupportedAsset)?;
                (hash, amount)
            }
            None => (
                simple_orderbook_policy::CKB_TYPE_HASH,
                u128::from(capacity.saturating_sub(occupied)),
            ),
        };
        outputs.push(ViewOutput {
            lock: CidScript {
                code_hash: lock.code_hash().unpack(),
                hash_type: lock.hash_type().into(),
                args: lock.args().raw_data().to_vec(),
            },
            capacity,
            occupied,
            asset,
            amount_min,
            data_len: data.len(),
        });
    }
    Ok(outputs)
}

fn sum_capacity(source: Source) -> core::result::Result<u64, ProcessError> {
    let mut sum = 0u64;
    for i in 0.. {
        match load_cell_capacity(i, source) {
            Ok(c) => {
                sum = sum
                    .checked_add(c)
                    .ok_or(ProcessError::CapacityInsufficient)?;
            }
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        }
    }
    Ok(sum)
}

fn require_type_id_type(index: usize, source: Source) -> Result<[u8; 32]> {
    let typ = load_cell_type(index, source).map_err(|_| ProcessError::ProcessPairInvalid)?;
    let Some(typ) = typ else {
        return Err(ProcessError::TypeIdInvalid.into());
    };
    let code_hash: [u8; 32] = typ.code_hash().unpack();
    let hash_type: u8 = typ.hash_type().into();
    if !is_type_id_script(&code_hash, hash_type) {
        return Err(ProcessError::TypeIdInvalid.into());
    }
    Ok(typ.calc_script_hash().unpack())
}

/// Our Process Type ID must only sit on Process-lock cells (the recreate).
fn forbid_type_id_on_non_process_outputs(our_type_hash: &[u8; 32]) -> Result<()> {
    let process_script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    for i in 0.. {
        match load_cell_type(i, Source::Output) {
            Ok(Some(typ)) => {
                let hash: [u8; 32] = typ.calc_script_hash().unpack();
                if &hash == our_type_hash {
                    let lock = load_cell_lock(i, Source::Output)
                        .map_err(|_| ProcessError::ProcessPairInvalid)?;
                    if !is_process_lock(&lock, &process_script) {
                        return Err(ProcessError::TypeIdInvalid.into());
                    }
                }
            }
            Ok(None) => {}
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid.into()),
        }
    }
    Ok(())
}

/// Process recreate cells of this binary (any hash_type alias).
fn is_process_lock(lock: &Script, ours: &Script) -> bool {
    lock.code_hash() == ours.code_hash()
}
