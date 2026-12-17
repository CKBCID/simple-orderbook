extern crate alloc;

use crate::classify::{classify_live_intention_excluding, filter_reason_to_process_error};
use crate::{Context, ProcessError};
use alloc::vec;
use alloc::vec::Vec;
use cid_intention_filter::FILTER_ACCEPTED;
use simple_orderbook_policy::{
    fee_from_tx_molecule_len, is_supported_script_hash_type, ProcessLockArgs,
};
use cid_protocol::{
    is_standard_xudt, is_type_id_script, CidArgs, Script as CidScript, PROCESS_TYPE_HASH_LEN,
    XUDT_AMOUNT_LEN,
};
use ckb_cinnabar_verifier::{
    this_script_indices, this_script_pattern, Result, ScriptPattern, ScriptPlace, Verification,
};
use ckb_std::{
    ckb_constants::Source,
    ckb_types::{
        core::ScriptHashType,
        packed::Script,
        prelude::{Builder, Entity, Pack, Unpack},
    },
    high_level::{
        load_cell_capacity, load_cell_data, load_cell_lock, load_cell_occupied_capacity, load_cell_type, load_header, load_script,
        load_transaction, QueryIter,
    },
};

const BATCH_MIN: usize = 1;
const BATCH_MAX: usize = 4;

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
            verify_lock_pair()?;
            verify_state_fee_budget()?;
            verify_intention_batch_and_beneficiaries()?;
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

/// Transfer: exactly one Process lock input and one Process lock output.
///
/// Identity continuity: input and output must carry the **same** TYPE_ID type
/// script hash **and** identical Process lock scripts (including
/// [`ProcessLockArgs`] — CID identity must not change on recreate). The
/// TYPE_ID must not appear on any non-Process-lock output.
///
/// Process lock args encode CID lock identity + optional instance salt; they
/// must be distinct per live instance so lock groups do not merge.
fn verify_lock_pair() -> Result<Option<&'static str>> {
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
    let in_hash = require_type_id_type(input_indices[0], Source::Input)?;
    let out_hash = require_type_id_type(output_indices[0], Source::Output)?;
    if in_hash != out_hash {
        return Err(ProcessError::TypeIdInvalid.into());
    }
    forbid_type_id_on_non_process_outputs(&in_hash)?;
    Ok(None)
}

fn our_process_lock_args() -> core::result::Result<ProcessLockArgs, ProcessError> {
    let script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    ProcessLockArgs::decode(&script.args().raw_data())
        .map_err(|_| ProcessError::ProcessLockArgsInvalid)
}

/// Bound Process state-cell capacity debits and require they fund the tx fee.
///
/// 1. This lock-group pair's debit is capped by `fee_from_tx_molecule_len(tx)`.
/// 2. `tx_fee = sum(all input caps) - sum(all output caps)` (fail closed on
///    underflow) must cover the **aggregate of per-lock-group positive
///    debits** across every Process state cell that shares this lock
///    `code_hash` + `hash_type`. Groups are keyed by full lock script
///    (`calc_script_hash`); a credit on Process B must **not** offset a debit
///    on Process A. Diverting a debit into another Process (or any output)
///    without paying fee is rejected.
fn verify_state_fee_budget() -> Result<Option<&'static str>> {
    let input_indices = this_script_indices(Source::Input, ScriptPlace::Lock)?;
    let output_indices = this_script_indices(Source::Output, ScriptPlace::Lock)?;
    if input_indices.len() != 1 || output_indices.len() != 1 {
        return Err(ProcessError::ProcessPairInvalid.into());
    }
    let in_cap = load_cell_capacity(input_indices[0], Source::Input)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let out_cap = load_cell_capacity(output_indices[0], Source::Output)
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let this_debit = in_cap.saturating_sub(out_cap);
    let tx = load_transaction().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let max_fee = fee_from_tx_molecule_len(tx.as_slice().len() as u64);
    if this_debit > max_fee {
        return Err(ProcessError::CapacityInsufficient.into());
    }

    let ours = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let our_code = ours.code_hash();
    let our_ht = ours.hash_type();

    let aggregate_debit = sum_positive_lock_group_debits(&our_code, our_ht)?;

    let all_in = sum_capacity_all(Source::Input)?;
    let all_out = sum_capacity_all(Source::Output)?;
    let tx_fee = all_in
        .checked_sub(all_out)
        .ok_or(ProcessError::CapacityInsufficient)?;
    if tx_fee < aggregate_debit {
        return Err(ProcessError::CapacityInsufficient.into());
    }
    Ok(None)
}

fn sum_capacity_all(source: Source) -> core::result::Result<u64, ProcessError> {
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

/// Sum positive capacity debits **per full Process lock group**.
///
/// Only locks with `code_hash`/`hash_type` matching this Process binary are
/// considered. Groups are identified by `lock.calc_script_hash()` (full lock
/// script, including args). For each group that appears in **inputs**, the
/// debit is `in_cap.saturating_sub(out_cap)` — credits on a different group
/// (or a newly minted Process-code output) never offset another group's
/// debit. Aggregate uses checked addition (fail closed on overflow).
fn sum_positive_lock_group_debits(
    code_hash: &ckb_std::ckb_types::packed::Byte32,
    hash_type: ckb_std::ckb_types::packed::Byte,
) -> core::result::Result<u64, ProcessError> {
    // (lock_hash, in_cap_sum, out_cap_sum) — only groups seen on inputs.
    let mut groups: Vec<([u8; 32], u64, u64)> = Vec::new();

    for i in 0.. {
        match load_cell_lock(i, Source::Input) {
            Ok(lock) => {
                if &lock.code_hash() == code_hash && lock.hash_type() == hash_type {
                    let hash: [u8; 32] = lock.calc_script_hash().unpack();
                    let c = load_cell_capacity(i, Source::Input)
                        .map_err(|_| ProcessError::ProcessPairInvalid)?;
                    match groups.iter_mut().find(|(h, _, _)| h == &hash) {
                        Some((_, in_sum, _)) => {
                            *in_sum = in_sum
                                .checked_add(c)
                                .ok_or(ProcessError::CapacityInsufficient)?;
                        }
                        None => groups.push((hash, c, 0)),
                    }
                }
            }
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        }
    }

    for i in 0.. {
        match load_cell_lock(i, Source::Output) {
            Ok(lock) => {
                if &lock.code_hash() == code_hash && lock.hash_type() == hash_type {
                    let hash: [u8; 32] = lock.calc_script_hash().unpack();
                    if let Some((_, _, out_sum)) = groups.iter_mut().find(|(h, _, _)| h == &hash) {
                        let c = load_cell_capacity(i, Source::Output)
                            .map_err(|_| ProcessError::ProcessPairInvalid)?;
                        *out_sum = out_sum
                            .checked_add(c)
                            .ok_or(ProcessError::CapacityInsufficient)?;
                    }
                    // Output-only Process locks (credits / mints) are ignored —
                    // they must not offset another group's debit.
                }
            }
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        }
    }

    let mut aggregate = 0u64;
    for (_, in_sum, out_sum) in groups {
        let debit = in_sum.saturating_sub(out_sum);
        aggregate = aggregate
            .checked_add(debit)
            .ok_or(ProcessError::CapacityInsufficient)?;
    }
    Ok(aggregate)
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

/// One uniquely owned output: a DigestOk payload payment or a DigestIncompatible
/// refund. Refunds use `user_lock`, never the payload beneficiary.
#[derive(Clone)]
struct OutputObligation {
    lock: Script,
    capacity: u64,
    data: Vec<u8>,
    type_script: Option<Script>,
}


fn verify_intention_batch_and_beneficiaries() -> Result<Option<&'static str>> {
    let our_type_hash = our_process_type_id()?;
    let expected_cid = our_process_lock_args()?;
    let digest_ok_hashes = type_hashes_in_both_io()?;

    let mut spent: Vec<SpentOrder> = Vec::new();
    let mut refund_obligations: Vec<OutputObligation> = Vec::new();
    let mut any_settlement = false;
    let mut any_refund = false;

    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Input) {
            Ok(lock) => lock,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid.into()),
        };
        let args = lock.args().raw_data();
        if args.len() <= PROCESS_TYPE_HASH_LEN {
            continue;
        }
        let Ok(cid) = CidArgs::decode(&args) else {
            continue;
        };
        let ours_prefix = cid.process_type_hash == our_type_hash;
        let digest_ok = digest_ok_hashes.iter().any(|h| h == &cid.process_type_hash);

        if digest_ok {
            if !ours_prefix {
                continue;
            }
            let code_hash: [u8; 32] = lock.code_hash().unpack();
            let hash_type: u8 = lock.hash_type().into();
            if !expected_cid.matches_intention_lock(&code_hash, hash_type) {
                return Err(ProcessError::CidLockMismatch.into());
            }
            let capacity = load_cell_capacity(i, Source::Input)
                .map_err(|_| ProcessError::ProcessPairInvalid)?;
            let data = load_cell_data(i, Source::Input)
                .map_err(|_| ProcessError::ProcessPairInvalid)?;
            let type_script = load_cell_type(i, Source::Input)
                .map_err(|_| ProcessError::ProcessPairInvalid)?;
            let process_script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
            let process_code: [u8; 32] = process_script.code_hash().unpack();
            let reason = classify_live_intention_excluding(
                &lock,
                capacity,
                type_script.as_ref(),
                &data,
                Some(&process_code),
            );
            if reason != FILTER_ACCEPTED {
                return Err(filter_reason_to_process_error(reason)
                    .unwrap_or(ProcessError::IncompatibleBatch)
                    .into());
            }

            // Orderbook settlement path: payload is PayloadV0, payments go to user_lock.
            if let Ok(payload) =
                simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data)
            {
                any_settlement = true;
                let current_asset = match &type_script {
                    Some(t) => {
                        let h: [u8; 32] = t.calc_script_hash().unpack();
                        h
                    }
                    None => simple_orderbook_policy::CKB_TYPE_HASH,
                };
                spent.push(SpentOrder {
                    input_index: i,
                    lock_args: args.to_vec(),
                    process_type_hash: cid.process_type_hash,
                    payload,
                    user_lock: cid.entry.user_lock.clone(),
                    current_asset,
                    capacity,
                    data,
                    type_script,
                });
            } else {
                // Non-orderbook DigestOk (legacy): require payload beneficiary script.
                any_refund = true; // treat as obligation path
                let transfer = match parse_payment(i, &cid)? {
                    Some(t) => t,
                    None => return Err(ProcessError::BeneficiaryMissing.into()),
                };
                refund_obligations.push(transfer);
            }
        } else {
            // Refund branch (DigestIncompatible / TimeoutBurn): user_lock.
            any_refund = true;
            let Ok(user) = packed_script(&cid.entry.user_lock) else {
                continue;
            };
            refund_obligations.push(parse_transfer(i, user)?);
        }
    }

    if any_settlement && any_refund {
        // Settlement and timeout refunds must not mix in one Process pair.
        return Err(ProcessError::IncompatibleBatch.into());
    }

    if any_settlement {
        verify_settlement(&spent)?;
    } else {
        if !(BATCH_MIN..=BATCH_MAX).contains(&refund_obligations.len()) {
            // Timeout may refund a single Intention.
            if refund_obligations.is_empty() {
                return Err(ProcessError::BatchCountInvalid.into());
            }
        }
        verify_unique_outputs(&refund_obligations)?;
    }
    Ok(None)
}

struct SpentOrder {
    input_index: usize,
    lock_args: Vec<u8>,
    process_type_hash: [u8; 32],
    payload: simple_orderbook_policy::PayloadV0,
    user_lock: CidScript,
    current_asset: [u8; 32],
    capacity: u64,
    data: Vec<u8>,
    type_script: Option<Script>,
}

fn verify_settlement(spent: &[SpentOrder]) -> core::result::Result<(), ProcessError> {
    if spent.len() < 2 || spent.len() > BATCH_MAX {
        return Err(ProcessError::BatchCountInvalid);
    }

    for i in 0..spent.len() {
        for j in (i + 1)..spent.len() {
            if spent[i].lock_args == spent[j].lock_args {
                return Err(ProcessError::IncompatibleBatch);
            }
        }
    }

    let mut eff: Vec<u64> = Vec::with_capacity(spent.len());
    for s in spent {
        eff.push(effective_time_on_chain(s)?);
    }

    let fee_rate = load_fee_rate()?;
    let mut residuals = collect_residual_outputs()?;
    let payments = collect_payment_outputs()?;
    let fee_cells = collect_xudt_fee_outputs()?;

    let mut filled: Vec<u128> = Vec::with_capacity(spent.len());
    let mut residual_amt: Vec<u128> = alloc::vec![0; spent.len()];
    let mut residual_used = alloc::vec![false; residuals.len()];

    for (i, s) in spent.iter().enumerate() {
        let input_amt = spent_input_amount(s)?;
        let expected_seq = s.payload.residual_seq.saturating_add(1);
        let mut matched: Option<usize> = None;
        for (ri, r) in residuals.iter().enumerate() {
            if residual_used[ri] { continue; }
            // Tie residual to spent order: same user_lock, continuous payload,
            // and residual lock args share process_type_hash with the spent Intention.
            if r.user_lock != s.user_lock { continue; }
            if r.process_type_hash != s.process_type_hash { continue; }
            if r.payload.residual_seq != expected_seq { continue; }
            if r.payload.order_time != eff[i] {
                return Err(ProcessError::BeneficiaryAmountMismatch);
            }
            if r.payload.price != s.payload.price
                || r.payload.slippage_bps != s.payload.slippage_bps
                || r.payload.target != s.payload.target
            {
                return Err(ProcessError::BeneficiaryAmountMismatch);
            }
            matched = Some(ri);
            break;
        }
        let left = if let Some(ri) = matched {
            residual_used[ri] = true;
            residual_amt[i] = residuals[ri].amount_min;
            residuals[ri].amount_min
        } else {
            0
        };
        if left > input_amt {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
        filled.push(input_amt - left);
        if filled[i] == 0 {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }

    // Unused residual outputs that look like ours are unexplained.
    for (ri, used) in residual_used.iter().enumerate() {
        if !used {
            let _ = ri;
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }

    verify_reconstructed_fills(spent, &eff, &filled, &residual_amt, &payments, &fee_cells, fee_rate)?;
    Ok(())
}

fn effective_time_on_chain(s: &SpentOrder) -> core::result::Result<u64, ProcessError> {
    if s.payload.order_time != 0 {
        return Ok(s.payload.order_time);
    }
    let header = load_header(s.input_index, Source::Input).map_err(|_| ProcessError::ReadFailed)?;
    Ok(header.raw().number().unpack())
}

fn load_fee_rate() -> core::result::Result<u8, ProcessError> {
    let data = load_cell_data(0, Source::GroupInput).map_err(|_| ProcessError::ProcessPairInvalid)?;
    let state = simple_orderbook_policy::decode_state(&data).map_err(|_| ProcessError::ReadFailed)?;
    Ok(state.fee_rate_permille)
}

fn spent_input_amount(s: &SpentOrder) -> core::result::Result<u128, ProcessError> {
    if s.current_asset == simple_orderbook_policy::CKB_TYPE_HASH {
        let occ = load_cell_occupied_capacity(s.input_index, Source::Input)
            .map_err(|_| ProcessError::ProcessPairInvalid)?;
        Ok(u128::from(s.capacity.saturating_sub(occ)))
    } else {
        simple_orderbook_policy::parse_xudt_amount(&s.data).ok_or(ProcessError::UnsupportedAsset)
    }
}
\nstruct ResidualOut {
    user_lock: CidScript,
    process_type_hash: [u8; 32],
    payload: simple_orderbook_policy::PayloadV0,
    amount_min: u128,
}

struct PaymentOut {
    lock: Script,
    asset: [u8; 32],
    amount_min: u128,
}

struct FeeOut {
    asset: [u8; 32],
    amount_min: u128,
}

fn collect_residual_outputs() -> core::result::Result<Vec<ResidualOut>, ProcessError> {
    let our_type_hash = our_process_type_id()?;
    let expected_cid = our_process_lock_args()?;
    let mut out = Vec::new();
    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Output) {
            Ok(l) => l,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        };
        let args = lock.args().raw_data();
        if args.len() <= PROCESS_TYPE_HASH_LEN { continue; }
        let Ok(cid) = CidArgs::decode(&args) else { continue; };
        if cid.process_type_hash != our_type_hash { continue; }
        let code_hash: [u8; 32] = lock.code_hash().unpack();
        let hash_type: u8 = lock.hash_type().into();
        if !expected_cid.matches_intention_lock(&code_hash, hash_type) { continue; }
        let Ok(payload) = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data) else { continue; };
        if payload.residual_seq == 0 { continue; }
        let typ = load_cell_type(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let data = load_cell_data(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let cap = load_cell_capacity(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let amount = if typ.is_none() {
            let occ = load_cell_occupied_capacity(i, Source::Output)
                .map_err(|_| ProcessError::ProcessPairInvalid)?;
            u128::from(cap.saturating_sub(occ))
        } else {
            simple_orderbook_policy::parse_xudt_amount(&data).unwrap_or(0)
        };
        out.push(ResidualOut {
            user_lock: cid.entry.user_lock,
            process_type_hash: cid.process_type_hash,
            payload,
            amount_min: amount,
        });
    }
    Ok(out)
}

fn collect_payment_outputs() -> core::result::Result<Vec<PaymentOut>, ProcessError> {
    let process_script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let our_type_hash = our_process_type_id()?;
    let expected_cid = our_process_lock_args()?;
    let state = {
        let data = load_cell_data(0, Source::GroupInput).map_err(|_| ProcessError::ProcessPairInvalid)?;
        simple_orderbook_policy::decode_state(&data).map_err(|_| ProcessError::ReadFailed)?
    };
    let fee_lock = packed_script(&state.xudt_fee_lock)?;
    let mut out = Vec::new();
    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Output) {
            Ok(l) => l,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        };
        if is_process_lock(&lock, &process_script) { continue; }
        if lock == fee_lock { continue; }
        let args = lock.args().raw_data();
        if args.len() > PROCESS_TYPE_HASH_LEN {
            if let Ok(cid) = CidArgs::decode(&args) {
                if cid.process_type_hash == our_type_hash {
                    let code_hash: [u8; 32] = lock.code_hash().unpack();
                    let hash_type: u8 = lock.hash_type().into();
                    if expected_cid.matches_intention_lock(&code_hash, hash_type) {
                        continue;
                    }
                }
            }
        }
        let typ = load_cell_type(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let data = load_cell_data(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let cap = load_cell_capacity(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let (asset, amount) = match &typ {
            None => {
                let occ = load_cell_occupied_capacity(i, Source::Output)
                    .map_err(|_| ProcessError::ProcessPairInvalid)?;
                (simple_orderbook_policy::CKB_TYPE_HASH, u128::from(cap.saturating_sub(occ)))
            }
            Some(t) => {
                let h: [u8; 32] = t.calc_script_hash().unpack();
                (h, simple_orderbook_policy::parse_xudt_amount(&data).unwrap_or(0))
            }
        };
        if amount == 0 { continue; }
        out.push(PaymentOut { lock, asset, amount_min: amount });
    }
    Ok(out)
}

fn collect_xudt_fee_outputs() -> core::result::Result<Vec<FeeOut>, ProcessError> {
    let data = load_cell_data(0, Source::GroupInput).map_err(|_| ProcessError::ProcessPairInvalid)?;
    let state = simple_orderbook_policy::decode_state(&data).map_err(|_| ProcessError::ReadFailed)?;
    let fee_lock = packed_script(&state.xudt_fee_lock)?;
    let mut out = Vec::new();
    for i in 0.. {
        let lock = match load_cell_lock(i, Source::Output) {
            Ok(l) => l,
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        };
        if lock != fee_lock { continue; }
        let typ = load_cell_type(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let cell_data = load_cell_data(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let Some(t) = typ else { continue; };
        let h: [u8; 32] = t.calc_script_hash().unpack();
        let amt = simple_orderbook_policy::parse_xudt_amount(&cell_data).unwrap_or(0);
        if amt > 0 {
            out.push(FeeOut { asset: h, amount_min: amt });
        }
    }
    Ok(out)
}
\nfn side_ask(s: &SpentOrder) -> bool {
    matches!(s.payload.target, simple_orderbook_policy::TargetAsset::Xudt(_))
}

fn ask_better(a: &SpentOrder, ae: u64, b: &SpentOrder, be: u64) -> bool {
    // Strictly better on price-time; equal effective times are simultaneous.
    if a.payload.price != b.payload.price {
        return a.payload.price < b.payload.price;
    }
    if ae != be {
        return ae < be;
    }
    false
}

fn bid_better(a: &SpentOrder, ae: u64, b: &SpentOrder, be: u64) -> bool {
    if a.payload.price != b.payload.price {
        return a.payload.price > b.payload.price;
    }
    if ae != be {
        return ae < be;
    }
    false
}

fn verify_reconstructed_fills(
    spent: &[SpentOrder],
    eff: &[u64],
    filled: &[u128],
    residual_amt: &[u128],
    payments: &[PaymentOut],
    fee_cells: &[FeeOut],
    fee_rate: u8,
) -> core::result::Result<(), ProcessError> {
    let mut asks: Vec<usize> = Vec::new();
    let mut bids: Vec<usize> = Vec::new();
    for (i, s) in spent.iter().enumerate() {
        if side_ask(s) { asks.push(i); } else { bids.push(i); }
    }
    if asks.is_empty() || bids.is_empty() {
        return Err(ProcessError::IncompatibleBatch);
    }

    // Price-time: a better order with a residual must not coexist with a worse
    // order that filled, when the better order still crosses a filled counterparty.
    // Unobservable skip reasons are rejected (grill).
    for &ai in &asks {
        if residual_amt[ai] == 0 { continue; }
        for &aj in &asks {
            if ai == aj || filled[aj] == 0 { continue; }
            if !ask_better(&spent[ai], eff[ai], &spent[aj], eff[aj]) { continue; }
            // Better ask ai has residual; worse ask aj filled. Reject if ai crosses
            // any bid that aj also crosses (could have continued).
            for &bi in &bids {
                if filled[bi] == 0 { continue; }
                if spent[bi].payload.price >= spent[ai].payload.price
                    && spent[bi].payload.price >= spent[aj].payload.price
                {
                    return Err(ProcessError::IncompatibleBatch);
                }
            }
        }
    }
    for &bi in &bids {
        if residual_amt[bi] == 0 { continue; }
        for &bj in &bids {
            if bi == bj || filled[bj] == 0 { continue; }
            if !bid_better(&spent[bi], eff[bi], &spent[bj], eff[bj]) { continue; }
            for &ai in &asks {
                if filled[ai] == 0 { continue; }
                if spent[bi].payload.price >= spent[ai].payload.price
                    && spent[bj].payload.price >= spent[ai].payload.price
                {
                    return Err(ProcessError::IncompatibleBatch);
                }
            }
        }
    }

    asks.sort_by(|&a, &b| {
        spent[a].payload.price.cmp(&spent[b].payload.price).then(eff[a].cmp(&eff[b]))
    });
    bids.sort_by(|&a, &b| {
        spent[b].payload.price.cmp(&spent[a].payload.price).then(eff[a].cmp(&eff[b]))
    });

    let mut rem_base: Vec<u128> = filled.to_vec();
    let mut rem_quote: Vec<u128> = filled.to_vec();
    let mut inferred: Vec<(usize, usize, u128, u128, u128)> = Vec::new();

    for &ai in &asks {
        for &bi in &bids {
            if rem_base[ai] == 0 || rem_quote[bi] == 0 { continue; }
            let ask = &spent[ai];
            let bid = &spent[bi];
            if bid.payload.price < ask.payload.price { continue; }

            let trade_price = trade_price_for(ask, bid, eff[ai], eff[bi]);
            let b_dec = if ask.current_asset == simple_orderbook_policy::CKB_TYPE_HASH {
                simple_orderbook_policy::CKB_DECIMALS
            } else {
                simple_orderbook_policy::XUDT_DECIMALS
            };
            let q_dec = if matches!(ask.payload.target, simple_orderbook_policy::TargetAsset::Ckb) {
                simple_orderbook_policy::CKB_DECIMALS
            } else {
                simple_orderbook_policy::XUDT_DECIMALS
            };

            let base_for_bid = match simple_orderbook_policy::base_min_for_quote_min(
                rem_quote[bi], trade_price, b_dec, q_dec,
            ) {
                Some(b) if b > 0 => b,
                _ => continue,
            };
            let mut base_amt = rem_base[ai].min(base_for_bid);
            let mut quote_amt = match simple_orderbook_policy::quote_min_for_base_min(
                base_amt, trade_price, b_dec, q_dec,
            ) {
                Some(q) => q,
                None => continue,
            };
            if quote_amt > rem_quote[bi] {
                base_amt = match simple_orderbook_policy::base_min_for_quote_min(
                    rem_quote[bi], trade_price, b_dec, q_dec,
                ) { Some(b) => b, None => continue };
                quote_amt = match simple_orderbook_policy::quote_min_for_base_min(
                    base_amt, trade_price, b_dec, q_dec,
                ) { Some(q) => q, None => continue };
            }
            if base_amt == 0 || quote_amt == 0 { continue; }

            // Dust to counterparty when bid binding
            let next_needs = simple_orderbook_policy::quote_min_for_base_min(
                base_amt.saturating_add(1), trade_price, b_dec, q_dec,
            );
            let bid_binding = next_needs.map(|q| q > rem_quote[bi]).unwrap_or(true);
            if bid_binding && quote_amt < rem_quote[bi] {
                quote_amt = rem_quote[bi];
            }

            // Fee collection observed via fee cells (xUDT) or always for CKB.
            let ask_fee_cell = fee_amount_for(&fee_cells, &ask.current_asset);
            let bid_fee_cell = fee_amount_for(&fee_cells, &bid.current_asset);
            // Gross vs net delivery depends on whether fee was collected for that outflow.
            let ask_out_is_ckb = ask.current_asset == simple_orderbook_policy::CKB_TYPE_HASH;
            let bid_out_is_ckb = bid.current_asset == simple_orderbook_policy::CKB_TYPE_HASH;
            let ask_fee_collected = ask_out_is_ckb || ask_fee_cell > 0;
            let bid_fee_collected = bid_out_is_ckb || bid_fee_cell > 0;

            let base_delivered = if ask_fee_collected {
                simple_orderbook_policy::net_after_fee(base_amt, fee_rate)
            } else {
                base_amt
            };
            let quote_delivered = if bid_fee_collected {
                simple_orderbook_policy::net_after_fee(quote_amt, fee_rate)
            } else {
                quote_amt
            };

            // Slippage on net if fee collected, else on gross (== net when fee=0 path)
            let ask_expected = simple_orderbook_policy::net_after_fee(
                simple_orderbook_policy::quote_min_for_base_min(
                    base_amt, ask.payload.price, b_dec, q_dec,
                ).unwrap_or(0),
                fee_rate,
            );
            let ask_actual = if bid_fee_collected {
                simple_orderbook_policy::net_after_fee(quote_amt, fee_rate)
            } else {
                quote_amt
            };
            // When fee skipped, actual is gross; compare slippage against gross expected at limit
            let ask_expected_cmp = if bid_fee_collected {
                ask_expected
            } else {
                simple_orderbook_policy::quote_min_for_base_min(
                    base_amt, ask.payload.price, b_dec, q_dec,
                ).unwrap_or(0)
            };
            if !simple_orderbook_policy::price_within_slippage(
                ask_expected_cmp, ask_actual, ask.payload.slippage_bps,
            ) {
                continue;
            }
            let bid_expected_cmp = if ask_fee_collected {
                simple_orderbook_policy::net_after_fee(
                    simple_orderbook_policy::base_min_for_quote_min(
                        quote_amt, bid.payload.price, b_dec, q_dec,
                    ).unwrap_or(0),
                    fee_rate,
                )
            } else {
                simple_orderbook_policy::base_min_for_quote_min(
                    quote_amt, bid.payload.price, b_dec, q_dec,
                ).unwrap_or(0)
            };
            if !simple_orderbook_policy::price_within_slippage(
                bid_expected_cmp, base_delivered, bid.payload.slippage_bps,
            ) {
                continue;
            }

            rem_base[ai] -= base_amt;
            rem_quote[bi] -= quote_amt;
            inferred.push((ai, bi, base_amt, quote_amt, trade_price));
            let _ = (base_delivered, quote_delivered);
        }
    }

    for &ai in &asks {
        if rem_base[ai] != 0 {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    for &bi in &bids {
        if rem_quote[bi] != 0 {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    if inferred.is_empty() {
        return Err(ProcessError::IncompatibleBatch);
    }

    for &(ai, bi, _b, _q, tp) in &inferred {
        let ask = &spent[ai];
        let bid = &spent[bi];
        if eff[ai] == eff[bi] {
            if tp != ask.payload.price && tp != bid.payload.price {
                return Err(ProcessError::BeneficiaryAmountMismatch);
            }
        } else if tp != trade_price_for(ask, bid, eff[ai], eff[bi]) {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }

    // Expected payments (gross or net per fee collection)
    let mut expect_pay: Vec<(CidScript, [u8; 32], u128)> = Vec::new();
    let mut expect_fee: Vec<([u8; 32], u128)> = Vec::new();
    for &(ai, bi, base_amt, quote_amt, _) in &inferred {
        let ask = &spent[ai];
        let bid = &spent[bi];
        let ask_fee = simple_orderbook_policy::apply_fee_permille(base_amt, fee_rate);
        let bid_fee = simple_orderbook_policy::apply_fee_permille(quote_amt, fee_rate);
        let ask_is_ckb = ask.current_asset == simple_orderbook_policy::CKB_TYPE_HASH;
        let bid_is_ckb = bid.current_asset == simple_orderbook_policy::CKB_TYPE_HASH;
        let ask_fee_collected = ask_is_ckb || fee_amount_for(fee_cells, &ask.current_asset) > 0;
        let bid_fee_collected = bid_is_ckb || fee_amount_for(fee_cells, &bid.current_asset) > 0;

        let base_del = if ask_fee_collected {
            simple_orderbook_policy::net_after_fee(base_amt, fee_rate)
        } else { base_amt };
        let quote_del = if bid_fee_collected {
            simple_orderbook_policy::net_after_fee(quote_amt, fee_rate)
        } else { quote_amt };

        let quote_asset = simple_orderbook_policy::type_hash_of_target(&ask.payload.target);
        add_expect(&mut expect_pay, &ask.user_lock, quote_asset, quote_del);
        add_expect(&mut expect_pay, &bid.user_lock, ask.current_asset, base_del);

        if ask_fee_collected && !ask_is_ckb && ask_fee > 0 {
            add_fee(&mut expect_fee, ask.current_asset, ask_fee);
        }
        if bid_fee_collected && !bid_is_ckb && bid_fee > 0 {
            add_fee(&mut expect_fee, bid.current_asset, bid_fee);
        }
    }

    // Exact payment match (no overpay)
    for (user, asset, amt) in &expect_pay {
        let user_script = packed_script(user)?;
        let mut found = 0u128;
        for p in payments {
            if p.lock == user_script && p.asset == *asset {
                found = found.saturating_add(p.amount_min);
            }
        }
        if found != *amt {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    // No unexplained payment outputs
    for p in payments {
        let mut matched = false;
        for (user, asset, _) in &expect_pay {
            let user_script = packed_script(user)?;
            if p.lock == user_script && p.asset == *asset {
                matched = true;
                break;
            }
        }
        if !matched {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }

    // Fee cells exact
    for (asset, amt) in &expect_fee {
        let found = fee_amount_for(fee_cells, asset);
        if found != *amt {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    for f in fee_cells {
        let mut ok = false;
        for (asset, _) in &expect_fee {
            if f.asset == *asset { ok = true; break; }
        }
        if !ok {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }

    // Conservation per asset: input = residual + payments + collected fees
    verify_asset_conservation(spent, residual_amt, payments, fee_cells)?;
    Ok(())
}

fn verify_asset_conservation(
    spent: &[SpentOrder],
    residual_amt: &[u128],
    payments: &[PaymentOut],
    fee_cells: &[FeeOut],
) -> core::result::Result<(), ProcessError> {
    let mut inputs: Vec<([u8; 32], u128)> = Vec::new();
    for (i, s) in spent.iter().enumerate() {
        let amt = spent_input_amount(s)?;
        add_amt(&mut inputs, s.current_asset, amt);
        let _ = residual_amt[i];
    }
    let mut outs: Vec<([u8; 32], u128)> = Vec::new();
    for (i, s) in spent.iter().enumerate() {
        if residual_amt[i] > 0 {
            add_amt(&mut outs, s.current_asset, residual_amt[i]);
        }
    }
    for p in payments {
        add_amt(&mut outs, p.asset, p.amount_min);
    }
    for f in fee_cells {
        add_amt(&mut outs, f.asset, f.amount_min);
    }
    // CKB fees into state are not in fee_cells; input CKB may exceed outs by the
    // CKB fee credited to process capacity. Allow outs_ckb + ckb_fee <= inputs_ckb
    // with ckb_fee inferred as difference when process absorbs it.
    for (asset, in_amt) in &inputs {
        let out_amt = outs.iter().find(|(a, _)| a == asset).map(|(_, v)| *v).unwrap_or(0);
        if *asset == simple_orderbook_policy::CKB_TYPE_HASH {
            if out_amt > *in_amt {
                return Err(ProcessError::BeneficiaryAmountMismatch);
            }
            // remainder goes to state as fee/excess — OK
        } else if out_amt != *in_amt {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    for (asset, out_amt) in &outs {
        if inputs.iter().all(|(a, _)| a != asset) && *out_amt > 0 {
            return Err(ProcessError::BeneficiaryAmountMismatch);
        }
    }
    Ok(())
}

fn trade_price_for(ask: &SpentOrder, bid: &SpentOrder, at: u64, bt: u64) -> u128 {
    if at < bt { ask.payload.price } else if bt < at { bid.payload.price } else { ask.payload.price }
}

fn add_expect(out: &mut Vec<(CidScript, [u8; 32], u128)>, user: &CidScript, asset: [u8; 32], amt: u128) {
    if let Some(e) = out.iter_mut().find(|(u, a, _)| u == user && *a == asset) {
        e.2 = e.2.saturating_add(amt);
    } else {
        out.push((user.clone(), asset, amt));
    }
}

fn add_fee(out: &mut Vec<([u8; 32], u128)>, asset: [u8; 32], amt: u128) {
    if let Some(e) = out.iter_mut().find(|(a, _)| *a == asset) {
        e.1 = e.1.saturating_add(amt);
    } else {
        out.push((asset, amt));
    }
}

fn add_amt(out: &mut Vec<([u8; 32], u128)>, asset: [u8; 32], amt: u128) {
    if let Some(e) = out.iter_mut().find(|(a, _)| *a == asset) {
        e.1 = e.1.saturating_add(amt);
    } else {
        out.push((asset, amt));
    }
}

fn fee_amount_for(fees: &[FeeOut], asset: &[u8; 32]) -> u128 {
    fees.iter().filter(|f| f.asset == *asset).map(|f| f.amount_min).sum()
}
\nfn our_process_type_id() -> core::result::Result<[u8; 32], ProcessError> {
    let typ = load_cell_type(0, Source::GroupInput)
        .or_else(|_| load_cell_type(0, Source::GroupOutput))
        .map_err(|_| ProcessError::ProcessPairInvalid)?;
    let Some(typ) = typ else {
        return Err(ProcessError::TypeIdInvalid);
    };
    Ok(typ.calc_script_hash().unpack())
}

fn type_hashes_in_both_io() -> core::result::Result<Vec<[u8; 32]>, ProcessError> {
    let input_hashes = type_hashes(Source::Input)?;
    let output_hashes = type_hashes(Source::Output)?;
    Ok(input_hashes
        .into_iter()
        .filter(|h| output_hashes.iter().any(|o| o == h))
        .collect())
}

fn type_hashes(source: Source) -> core::result::Result<Vec<[u8; 32]>, ProcessError> {
    let mut hashes = Vec::new();
    for i in 0.. {
        match load_cell_type(i, source) {
            Ok(Some(type_script)) => {
                let hash: [u8; 32] = type_script.calc_script_hash().unpack();
                if !hashes.contains(&hash) {
                    hashes.push(hash);
                }
            }
            Ok(None) => {}
            Err(ckb_std::error::SysError::IndexOutOfBound) => break,
            Err(_) => return Err(ProcessError::ProcessPairInvalid),
        }
    }
    Ok(hashes)
}
fn parse_payment(
    index: usize,
    cid: &CidArgs,
) -> core::result::Result<Option<OutputObligation>, ProcessError> {
    let Ok(beneficiary_cid) = cid.entry.payload.to_script() else {
        return Ok(None);
    };
    let lock = packed_script(&beneficiary_cid)?;
    Ok(Some(parse_transfer(index, lock)?))
}

fn parse_transfer(
    index: usize,
    lock: Script,
) -> core::result::Result<OutputObligation, ProcessError> {
    let capacity =
        load_cell_capacity(index, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
    let data =
        load_cell_data(index, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
    let type_script =
        load_cell_type(index, Source::Input).map_err(|_| ProcessError::ProcessPairInvalid)?;
    validate_supported_asset(&type_script, &data)?;
    Ok(OutputObligation {
        lock,
        capacity,
        data,
        type_script,
    })
}

fn validate_supported_asset(
    type_script: &Option<Script>,
    data: &[u8],
) -> core::result::Result<(), ProcessError> {
    match type_script {
        None => Ok(()),
        Some(type_script) => {
            let code_hash: [u8; 32] = type_script.code_hash().unpack();
            let hash_type: u8 = type_script.hash_type().into();
            if !is_standard_xudt(&code_hash, hash_type) {
                return Err(ProcessError::UnsupportedAsset);
            }
            if data.len() < XUDT_AMOUNT_LEN {
                return Err(ProcessError::UnsupportedAsset);
            }
            Ok(())
        }
    }
}

fn verify_unique_outputs(obligations: &[OutputObligation]) -> Result<Option<&'static str>> {
    let process_script = load_script().map_err(|_| ProcessError::ProcessPairInvalid)?;
    let output_count = QueryIter::new(load_cell_lock, Source::Output).count();
    let mut claimed = vec![false; output_count];

    for obligation in obligations {
        claim_output(obligation, &process_script, &mut claimed)?;
    }

    Ok(None)
}

fn claim_output(
    obligation: &OutputObligation,
    process_script: &Script,
    claimed: &mut [bool],
) -> core::result::Result<(), ProcessError> {
    let mut lock_seen = false;

    for (i, claimed_flag) in claimed.iter_mut().enumerate() {
        if *claimed_flag {
            continue;
        }

        let lock =
            load_cell_lock(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let type_script =
            load_cell_type(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        // Skip Process recreate cells (this binary as lock, any hash_type alias).
        if is_process_lock(&lock, process_script) {
            continue;
        }
        if lock != obligation.lock {
            continue;
        }

        lock_seen = true;
        let capacity =
            load_cell_capacity(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        let data =
            load_cell_data(i, Source::Output).map_err(|_| ProcessError::ProcessPairInvalid)?;
        if capacity == obligation.capacity
            && data.as_slice() == obligation.data.as_slice()
            && type_script == obligation.type_script
        {
            *claimed_flag = true;
            return Ok(());
        }
    }

    if lock_seen {
        Err(ProcessError::BeneficiaryAmountMismatch)
    } else {
        Err(ProcessError::BeneficiaryMissing)
    }
}

/// Skip Process recreate cells of this binary (any hash_type alias).
fn is_process_lock(lock: &Script, ours: &Script) -> bool {
    lock.code_hash() == ours.code_hash()
}

fn packed_script(script: &CidScript) -> core::result::Result<Script, ProcessError> {
    // Same hash_type allow-list as `classify_intention` / assemble.
    if !is_supported_script_hash_type(script.hash_type) {
        return Err(ProcessError::BeneficiaryMissing);
    }
    let hash_type = match script.hash_type {
        0 => ScriptHashType::Data,
        1 => ScriptHashType::Type,
        2 => ScriptHashType::Data1,
        4 => ScriptHashType::Data2,
        _ => return Err(ProcessError::BeneficiaryMissing),
    };
    Ok(Script::new_builder()
        .code_hash(script.code_hash.pack())
        .hash_type(hash_type)
        .args(script.args.pack())
        .build())
}
