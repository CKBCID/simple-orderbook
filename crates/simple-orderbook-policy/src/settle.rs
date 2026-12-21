//! Settlement planning from a matched window (host-testable).
//!
//! The plan is a pure function of (state, orders in feed order, state-cell
//! capacity, miner fee). On-chain Verify re-runs it and compares every output
//! (see `check`), so the planner and the chain rules cannot drift apart.
//!
//! Only the capacities the plan emits read the miner fee. Which fills match
//! and which xUDT fee cells exist is decided against the constant
//! [`crate::MINER_FEE_RESERVE`], so the shape of a settlement never depends
//! on the fee the transaction happens to pay.
//!
//! Capacity rules follow grill Spec section 5:
//! - payment / residual cells are funded from the relevant spent Intention
//!   first, the state cell covers shortfalls;
//! - capacity freed by a fully spent Intention goes to the state cell;
//! - an xUDT fee the state cell cannot fund is not collected and is not
//!   deducted from the payer's delivery.

use alloc::vec::Vec;
use cid_protocol::{CidArgs, Payload as CidPayload};

use crate::capacity::{
    occupied_capacity_shannons, settle_order_capacity, state_balance, OrderCapacity,
};
use crate::match_engine::{match_window, Blocked, FeePolicy, MatchFill, OpenOrder};
use crate::payload::encode_payload_v0;
use crate::price::{apply_fee_permille, net_after_fee, type_hash_of_target, CKB_TYPE_HASH};
use crate::state::{find_pair, OrderbookState};
use crate::MINER_FEE_RESERVE;

/// Maximum Intentions one settlement transaction may spend.
/// Must match `batch`'s `max_intentions` and the contract's `BATCH_MAX`.
pub const SETTLE_MAX_ORDERS: usize = 4;

/// xUDT amount data length (16-byte little endian).
pub const XUDT_DATA_LEN: usize = 16;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettlementOutput {
    ProcessRecreate {
        capacity: u64,
    },
    Payment {
        to_index: usize,
        user_lock: cid_protocol::Script,
        asset: [u8; 32],
        amount_min: u128,
        capacity: u64,
        type_script: Option<Vec<u8>>,
    },
    Residual {
        residual_seq: u64,
        order_time: u64,
        amount_min: u128,
        asset: [u8; 32],
        capacity: u64,
        payload: Vec<u8>,
        /// Full CID Intention lock args of the residual cell.
        lock_args: Vec<u8>,
        from_index: usize,
    },
    XudtFee {
        amount_min: u128,
        asset: [u8; 32],
        capacity: u64,
        type_script: Option<Vec<u8>>,
    },
}

impl SettlementOutput {
    pub fn capacity(&self) -> u64 {
        match self {
            SettlementOutput::ProcessRecreate { capacity }
            | SettlementOutput::Payment { capacity, .. }
            | SettlementOutput::Residual { capacity, .. }
            | SettlementOutput::XudtFee { capacity, .. } => *capacity,
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct SettlementPlan {
    pub fills: Vec<MatchFill>,
    pub spend_indices: Vec<usize>,
    pub outputs: Vec<SettlementOutput>,
    pub miner_fee: u64,
    pub state_out: u64,
    /// CKB fees collected into the state cell (part of `excess_to_state`).
    pub ckb_fee_to_state: u128,
    /// Capacity freed by spent Intentions and handed to the state cell.
    pub excess_to_state: u64,
    /// Capacity the state cell pays for new cells.
    pub subsidies_from_state: u64,
    pub xudt_fees: Vec<([u8; 32], u128)>,
}

#[derive(Clone, Debug)]
pub struct SettleInput {
    pub state: OrderbookState,
    /// Fed Intentions in feed order.
    pub orders: Vec<OpenOrder>,
    pub process_capacity: u64,
    pub process_occupied: u64,
    pub miner_fee: u64,
}

/// Args length of a packed molecule `Script`
/// (`table Script { code_hash: Byte32, hash_type: byte, args: Bytes }`).
///
/// Layout: 16-byte table header (total size + 3 field offsets), `code_hash` at
/// 16, `hash_type` at 48, `args` at 49 as a 4-byte length followed by the
/// args bytes — so a packed Script is `53 + args_len` bytes. `None` when
/// `packed` is not a well-formed Script.
pub fn packed_script_args_len(packed: &[u8]) -> Option<usize> {
    if packed.len() < 53 {
        return None;
    }
    let total = u32::from_le_bytes(packed[0..4].try_into().ok()?) as usize;
    let code_off = u32::from_le_bytes(packed[4..8].try_into().ok()?) as usize;
    let type_off = u32::from_le_bytes(packed[8..12].try_into().ok()?) as usize;
    let args_off = u32::from_le_bytes(packed[12..16].try_into().ok()?) as usize;
    if total != packed.len() || code_off != 16 || type_off != 48 || args_off != 49 {
        return None;
    }
    let args_len = u32::from_le_bytes(packed[49..53].try_into().ok()?) as usize;
    if 53 + args_len != packed.len() {
        return None;
    }
    Some(args_len)
}

/// Args length of a type script when the cell has one (`None` = no type
/// script). A malformed packed type script reads as "none"; `plan_settlement`
/// rejects such orders up front so no capacity is ever mis-counted.
pub(crate) fn type_args_len(type_script: &Option<Vec<u8>>) -> Option<usize> {
    type_script.as_ref().and_then(|b| packed_script_args_len(b))
}

fn rebuild_lock_args(order: &OpenOrder, payload: &[u8]) -> Option<Vec<u8>> {
    let mut cid = CidArgs::decode(&order.lock_args).ok()?;
    cid.entry.payload = CidPayload {
        data: payload.to_vec(),
    };
    cid.encode().ok()
}

/// Decide once per transaction which xUDT assets the state cell can fund a fee
/// cell for (first appearance in feed order, capacity reserved cumulatively).
fn decide_fee_policy(state: &OrderbookState, orders: &[OpenOrder], mut free: u64) -> FeePolicy {
    let mut xudt_collectable: Vec<([u8; 32], bool)> = Vec::new();
    for o in orders {
        if o.current_asset == CKB_TYPE_HASH {
            continue;
        }
        if xudt_collectable.iter().any(|(a, _)| *a == o.current_asset) {
            continue;
        }
        let occ = occupied_capacity_shannons(
            state.xudt_fee_lock.args.len(),
            type_args_len(&o.type_script),
            XUDT_DATA_LEN,
        );
        let ok = free >= occ;
        if ok {
            free -= occ;
        }
        xudt_collectable.push((o.current_asset, ok));
    }
    FeePolicy {
        rate_permille: state.fee_rate_permille,
        xudt_collectable,
    }
}

/// Build a settlement plan. `None` when there is nothing to settle or the
/// state cell cannot fund the settlement.
///
/// When only a strict subset of `input.orders` is spent, re-plans on that
/// spent subset until reaching a fixed point so `FeePolicy` and matching
/// cannot diverge from on-chain Verify (which only sees spent inputs).
///
/// If the spent-subset replan fails because dropping unfilled orders changes
/// the fee policy (and the original fills no longer clear), the lowest-priority
/// spent order is excluded and planning restarts from the original window so
/// alternative fillable orders keep price-time priority.
pub fn plan_settlement(input: &SettleInput) -> Option<SettlementPlan> {
    let mut blocked: Vec<usize> = Vec::new();
    for _ in 0..=SETTLE_MAX_ORDERS {
        let filtered: Vec<OpenOrder> = input
            .orders
            .iter()
            .enumerate()
            .filter(|(i, _)| !blocked.contains(i))
            .enumerate()
            .map(|(new_idx, (orig_idx, o))| {
                let mut copy = o.clone();
                copy.index = new_idx;
                copy.feed_seq = new_idx as u32;
                // Stash original index in a side map via remap later.
                let _ = orig_idx;
                copy
            })
            .collect();
        let index_map: Vec<usize> = input
            .orders
            .iter()
            .enumerate()
            .filter(|(i, _)| !blocked.contains(i))
            .map(|(i, _)| i)
            .collect();
        if filtered.len() < 2 {
            return None;
        }
        let filtered_input = SettleInput {
            state: input.state.clone(),
            orders: filtered,
            process_capacity: input.process_capacity,
            process_occupied: input.process_occupied,
            miner_fee: input.miner_fee,
        };
        let Some(plan) = plan_settlement_once(&filtered_input) else {
            return None;
        };
        if plan.spend_indices.len() == filtered_input.orders.len() {
            return Some(remap_plan(plan, &index_map));
        }
        let mut sub_indices = plan.spend_indices;
        loop {
            if sub_indices.len() < 2 {
                return None;
            }
            let sub_orders: Vec<OpenOrder> = sub_indices
                .iter()
                .enumerate()
                .map(|(new_idx, &idx)| {
                    let mut o = filtered_input.orders[idx].clone();
                    o.index = new_idx;
                    o.feed_seq = new_idx as u32;
                    o
                })
                .collect();
            match plan_settlement_once(&SettleInput {
                state: input.state.clone(),
                orders: sub_orders,
                process_capacity: input.process_capacity,
                process_occupied: input.process_occupied,
                miner_fee: input.miner_fee,
            }) {
                Some(sub_plan) if sub_plan.spend_indices.len() == sub_indices.len() => {
                    let remapped_sub: Vec<usize> =
                        sub_indices.iter().map(|&i| index_map[i]).collect();
                    return Some(remap_plan(sub_plan, &remapped_sub));
                }
                Some(sub_plan) => {
                    sub_indices = sub_plan
                        .spend_indices
                        .into_iter()
                        .map(|i| sub_indices[i])
                        .collect();
                }
                None => {
                    // Fee-policy collapse: exclude the lowest-priority spent
                    // order (last in feed_seq among the spent subset) and
                    // restart from the original window.
                    // Highest priority among the spent subset (earliest time,
                    // then earliest feed): the fill that won under the
                    // inflated fee budget but cannot clear once unfilled
                    // fee-budget occupants are gone.
                    let victim_filtered = *sub_indices.iter().min_by_key(|&&i| {
                        (
                            filtered_input.orders[i].effective_time(),
                            filtered_input.orders[i].feed_seq,
                        )
                    })?;
                    blocked.push(index_map[victim_filtered]);
                    break;
                }
            }
        }
    }
    None
}

fn remap_plan(mut plan: SettlementPlan, index_map: &[usize]) -> SettlementPlan {
    for f in &mut plan.fills {
        f.ask_index = index_map[f.ask_index];
        f.bid_index = index_map[f.bid_index];
    }
    plan.spend_indices = plan
        .spend_indices
        .into_iter()
        .map(|i| index_map[i])
        .collect();
    for out in &mut plan.outputs {
        match out {
            SettlementOutput::Payment { to_index, .. } => {
                *to_index = index_map[*to_index];
            }
            SettlementOutput::Residual { from_index, .. } => {
                *from_index = index_map[*from_index];
            }
            SettlementOutput::ProcessRecreate { .. } | SettlementOutput::XudtFee { .. } => {}
        }
    }
    plan
}

fn plan_settlement_once(input: &SettleInput) -> Option<SettlementPlan> {
    let n = input.orders.len();
    if n < 2 || n > SETTLE_MAX_ORDERS {
        return None;
    }
    // Every packed type script must be a real molecule Script, otherwise its
    // occupied capacity cannot be computed.
    if !input.orders.iter().all(|o| match &o.type_script {
        None => true,
        Some(b) => packed_script_args_len(b).is_some(),
    }) {
        return None;
    }

    // Same lock may be spent at most once per transaction (grill 2.16 / 8.15).
    let mut eligible: Vec<OpenOrder> = Vec::new();
    let mut index_map: Vec<usize> = Vec::new();
    for (i, o) in input.orders.iter().enumerate() {
        if o.amount_min == 0 {
            continue;
        }
        if !o.lock_args.is_empty() && eligible.iter().any(|e| e.lock_args == o.lock_args) {
            continue;
        }
        let mut copy = o.clone();
        copy.index = eligible.len();
        eligible.push(copy);
        index_map.push(i);
    }
    if eligible.len() < 2 {
        return None;
    }

    // Budget for xUDT fee cells. Read against the reserve, never the fee the
    // transaction pays: a fee cell that fits at one fee and not at the other
    // would flip the shape on every fixed-point pass.
    let state_free = input
        .process_capacity
        .checked_sub(input.process_occupied)?
        .checked_sub(MINER_FEE_RESERVE)?;
    let fees = decide_fee_policy(&input.state, &eligible, state_free);

    // Capacity shortfall never lets a worse order trade in place of a better
    // one: the lowest-priority fill is dropped and re-matched until the state
    // cell can fund the result.
    let mut blocked = Blocked::default();
    loop {
        let raw = match_window(&input.state, &eligible, &fees, &blocked);
        if raw.fills.is_empty() {
            return None;
        }
        let fills: Vec<MatchFill> = raw
            .fills
            .iter()
            .map(|f| {
                let mut g = f.clone();
                g.ask_index = index_map[f.ask_index];
                g.bid_index = index_map[f.bid_index];
                g
            })
            .collect();
        if let Some(plan) = build_plan(input, &fills, &fees) {
            return Some(plan);
        }
        let last = raw.fills.last()?;
        blocked.pairs.push((last.ask_index, last.bid_index));
    }
}

struct AggregatedPayment {
    to: usize,
    asset: [u8; 32],
    amount: u128,
    /// (payer, amount) in first-appearance order.
    payers: Vec<(usize, u128)>,
    type_script: Option<Vec<u8>>,
}

fn build_plan(
    input: &SettleInput,
    fills: &[MatchFill],
    fees: &FeePolicy,
) -> Option<SettlementPlan> {
    let n = input.orders.len();
    let mut remaining: Vec<u128> = input.orders.iter().map(|o| o.amount_min).collect();
    let mut touched = alloc::vec![false; n];
    let mut ckb_fee: u128 = 0;
    let mut xudt_fees: Vec<([u8; 32], u128)> = Vec::new();
    // (receiver, asset, amount, payer)
    let mut pays: Vec<(usize, [u8; 32], u128, usize)> = Vec::new();

    for f in fills {
        let ask = &input.orders[f.ask_index];
        let bid = &input.orders[f.bid_index];
        let target = type_hash_of_target(&ask.payload.target);
        let pair = find_pair(&input.state, &ask.current_asset, &target)?;
        if remaining[f.ask_index] < f.base_amount || remaining[f.bid_index] < f.quote_amount {
            return None;
        }
        remaining[f.ask_index] -= f.base_amount;
        remaining[f.bid_index] -= f.quote_amount;
        touched[f.ask_index] = true;
        touched[f.bid_index] = true;

        let ask_collects = fees.collects(&ask.current_asset);
        let bid_collects = fees.collects(&bid.current_asset);
        let ask_fee = apply_fee_permille(f.base_amount, fees.rate_permille);
        let bid_fee = apply_fee_permille(f.quote_amount, fees.rate_permille);

        // Ask gives base, receives quote; bid gives quote, receives base.
        let quote_delivered = if bid_collects {
            net_after_fee(f.quote_amount, fees.rate_permille)
        } else {
            f.quote_amount
        };
        let base_delivered = if ask_collects {
            net_after_fee(f.base_amount, fees.rate_permille)
        } else {
            f.base_amount
        };

        if ask_collects && ask_fee > 0 {
            if ask.current_asset == CKB_TYPE_HASH {
                ckb_fee = ckb_fee.saturating_add(ask_fee);
            } else {
                add_amount(&mut xudt_fees, ask.current_asset, ask_fee);
            }
        }
        if bid_collects && bid_fee > 0 {
            if bid.current_asset == CKB_TYPE_HASH {
                ckb_fee = ckb_fee.saturating_add(bid_fee);
            } else {
                add_amount(&mut xudt_fees, bid.current_asset, bid_fee);
            }
        }

        pays.push((f.ask_index, pair.quote, quote_delivered, f.bid_index));
        pays.push((f.bid_index, pair.base, base_delivered, f.ask_index));
    }

    // One payment cell per (receiver, asset); occupied capacity is counted once.
    let mut aggs: Vec<AggregatedPayment> = Vec::new();
    for (to, asset, amount, payer) in pays {
        if amount == 0 {
            continue;
        }
        match aggs.iter_mut().find(|a| a.to == to && a.asset == asset) {
            Some(a) => {
                a.amount = a.amount.checked_add(amount)?;
                a.payers.push((payer, amount));
            }
            None => {
                let type_script = if asset == CKB_TYPE_HASH {
                    None
                } else {
                    input
                        .orders
                        .iter()
                        .find(|o| o.current_asset == asset)
                        .and_then(|o| o.type_script.clone())
                };
                aggs.push(AggregatedPayment {
                    to,
                    asset,
                    amount,
                    payers: alloc::vec![(payer, amount)],
                    type_script,
                });
            }
        }
    }

    let mut own_xudt_receipts = alloc::vec![0u64; n];
    let mut ckb_payments = alloc::vec![0u64; n];
    let mut payment_outputs: Vec<SettlementOutput> = Vec::new();
    for a in &aggs {
        let user_lock = input.orders[a.to].user_lock.clone();
        let is_ckb = a.asset == CKB_TYPE_HASH;
        let data_len = if is_ckb { 0 } else { XUDT_DATA_LEN };
        let occ = occupied_capacity_shannons(
            user_lock.args.len(),
            type_args_len(&a.type_script),
            data_len,
        );
        if is_ckb {
            let amount_u64 = u64::try_from(a.amount).ok()?;
            // First payer funds the cell's occupied capacity, every payer funds its amount.
            for (k, (payer, amt)) in a.payers.iter().enumerate() {
                let mut part = u64::try_from(*amt).ok()?;
                if k == 0 {
                    part = part.checked_add(occ)?;
                }
                ckb_payments[*payer] = ckb_payments[*payer].checked_add(part)?;
            }
            payment_outputs.push(SettlementOutput::Payment {
                to_index: a.to,
                user_lock,
                asset: a.asset,
                amount_min: a.amount,
                capacity: occ.checked_add(amount_u64)?,
                type_script: None,
            });
        } else {
            own_xudt_receipts[a.to] = own_xudt_receipts[a.to].checked_add(occ)?;
            payment_outputs.push(SettlementOutput::Payment {
                to_index: a.to,
                user_lock,
                asset: a.asset,
                amount_min: a.amount,
                capacity: occ,
                type_script: a.type_script.clone(),
            });
        }
    }

    // Residuals and per-Intention capacity accounting.
    let mut residual_outputs: Vec<SettlementOutput> = Vec::new();
    let mut spend: Vec<usize> = Vec::new();
    let mut total_subsidy: u64 = 0;
    let mut total_excess: u64 = 0;
    for (i, order) in input.orders.iter().enumerate() {
        if !touched[i] {
            continue;
        }
        spend.push(i);
        let left = remaining[i];
        let has_residual = left > 0;
        let mut payload_bytes: Vec<u8> = Vec::new();
        let mut new_args: Vec<u8> = Vec::new();
        let mut residual_seq = order.payload.residual_seq;
        let mut order_time = order.payload.order_time;
        let mut res_need: u64 = 0;
        if has_residual {
            let mut payload = order.payload.clone();
            payload.residual_seq = order.payload.residual_seq.checked_add(1)?;
            payload.order_time = order.effective_time();
            residual_seq = payload.residual_seq;
            order_time = payload.order_time;
            payload_bytes = encode_payload_v0(&payload).ok()?;
            new_args = rebuild_lock_args(order, &payload_bytes)?;
            let data_len = if order.current_asset == CKB_TYPE_HASH {
                0
            } else {
                XUDT_DATA_LEN
            };
            let occ = occupied_capacity_shannons(
                new_args.len(),
                type_args_len(&order.type_script),
                data_len,
            );
            res_need = if order.current_asset == CKB_TYPE_HASH {
                occ.checked_add(u64::try_from(left).ok()?)?
            } else {
                occ
            };
        }
        let target = type_hash_of_target(&order.payload.target);
        let residual_from_state = order.current_asset != CKB_TYPE_HASH && target == CKB_TYPE_HASH;
        let r = settle_order_capacity(&OrderCapacity {
            capacity: order.capacity,
            own_xudt_receipts: own_xudt_receipts[i],
            ckb_payments: ckb_payments[i],
            has_residual,
            residual_from_state,
            residual_need: res_need,
        });
        total_subsidy = total_subsidy.checked_add(r.subsidy_from_state)?;
        total_excess = total_excess.checked_add(r.excess_to_state)?;
        if has_residual {
            residual_outputs.push(SettlementOutput::Residual {
                residual_seq,
                order_time,
                amount_min: left,
                asset: order.current_asset,
                capacity: r.residual_capacity,
                payload: payload_bytes,
                lock_args: new_args,
                from_index: i,
            });
        }
    }

    // xUDT fee cells are funded by the state cell (grill 4.1).
    let mut fee_cell_caps: u64 = 0;
    let mut fee_outputs: Vec<SettlementOutput> = Vec::new();
    for (asset, amt) in &xudt_fees {
        let typ = input
            .orders
            .iter()
            .find(|o| o.current_asset == *asset)
            .and_then(|o| o.type_script.clone());
        let occ = occupied_capacity_shannons(
            input.state.xudt_fee_lock.args.len(),
            type_args_len(&typ),
            XUDT_DATA_LEN,
        );
        fee_cell_caps = fee_cell_caps.checked_add(occ)?;
        fee_outputs.push(SettlementOutput::XudtFee {
            amount_min: *amt,
            asset: *asset,
            capacity: occ,
            type_script: typ,
        });
    }

    // Which fills the state cell can fund is decided against the reserve, so
    // the blocking loop above never depends on the fee either.
    let state_out_at_reserve = state_balance(
        input.process_capacity,
        MINER_FEE_RESERVE,
        total_subsidy,
        fee_cell_caps,
        total_excess,
    )?;
    if state_out_at_reserve < input.process_occupied {
        return None;
    }
    // The emitted recreate is sized with the fee this plan charges, and may
    // never fall below its occupied capacity.
    let state_out = state_balance(
        input.process_capacity,
        input.miner_fee,
        total_subsidy,
        fee_cell_caps,
        total_excess,
    )?;
    if state_out < input.process_occupied {
        return None;
    }

    let mut outputs: Vec<SettlementOutput> = Vec::new();
    outputs.push(SettlementOutput::ProcessRecreate {
        capacity: state_out,
    });
    outputs.extend(payment_outputs);
    outputs.extend(residual_outputs);
    outputs.extend(fee_outputs);

    Some(SettlementPlan {
        fills: fills.to_vec(),
        spend_indices: spend,
        outputs,
        miner_fee: input.miner_fee,
        state_out,
        ckb_fee_to_state: ckb_fee,
        excess_to_state: total_excess,
        subsidies_from_state: total_subsidy,
        xudt_fees,
    })
}

fn add_amount(list: &mut Vec<([u8; 32], u128)>, asset: [u8; 32], amount: u128) {
    match list.iter_mut().find(|(a, _)| *a == asset) {
        Some(e) => e.1 = e.1.saturating_add(amount),
        None => list.push((asset, amount)),
    }
}

#[cfg(test)]
pub(crate) mod testutil {
    use super::*;
    use crate::payload::{PayloadV0, TargetAsset};
    use crate::state::TradingPair;
    use cid_protocol::Script;

    pub const XUDT: [u8; 32] = [0xDD; 32];
    pub const PROCESS_TYPE_HASH: [u8; 32] = [0xAA; 32];
    pub const INTENTION_CODE_HASH: [u8; 32] = [0xC1; 32];
    pub const INTENTION_HASH_TYPE: u8 = 1;

    pub fn state() -> OrderbookState {
        OrderbookState {
            timeout_blocks: 25,
            xudt_fee_lock: Script {
                code_hash: [1; 32],
                hash_type: 1,
                args: alloc::vec![0xFE],
            },
            pairs: alloc::vec![TradingPair {
                base: CKB_TYPE_HASH,
                quote: XUDT,
            }],
            fee_rate_permille: 3,
        }
    }

    #[allow(dead_code)]
    pub fn user_lock(tag: u8) -> Script {
        Script {
            code_hash: [0xAA; 32],
            hash_type: 1,
            args: alloc::vec![tag],
        }
    }

    /// Packed molecule xUDT type script (`table Script`): 16-byte header,
    /// code_hash 32, hash_type 1, args as 4-byte length + 32 bytes.
    pub fn packed_xudt_type() -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&85u32.to_le_bytes()); // total size
        v.extend_from_slice(&16u32.to_le_bytes()); // code_hash offset
        v.extend_from_slice(&48u32.to_le_bytes()); // hash_type offset
        v.extend_from_slice(&49u32.to_le_bytes()); // args offset
        v.extend_from_slice(&[0x11; 32]); // code_hash
        v.push(1u8); // hash_type
        v.extend_from_slice(&32u32.to_le_bytes()); // args length
        v.extend_from_slice(&[0x22; 32]); // args
        v
    }

    pub fn order(sell_base: bool, price: u128, amount: u128, time: u64, feed: u32) -> OpenOrder {
        order_with_user_args(
            sell_base,
            price,
            amount,
            time,
            feed,
            alloc::vec![feed as u8],
        )
    }

    pub fn order_with_user_args(
        sell_base: bool,
        price: u128,
        amount: u128,
        time: u64,
        feed: u32,
        user_args: Vec<u8>,
    ) -> OpenOrder {
        let (current, target) = if sell_base {
            (CKB_TYPE_HASH, TargetAsset::Xudt(XUDT))
        } else {
            (XUDT, TargetAsset::Ckb)
        };
        let payload = PayloadV0 {
            version: 0,
            target,
            price,
            slippage_bps: 10_000,
            residual_seq: 0,
            order_time: time,
        };
        let ul = Script {
            code_hash: [0xAA; 32],
            hash_type: 1,
            args: user_args,
        };
        let lock_args = CidArgs::new(
            PROCESS_TYPE_HASH,
            ul.clone(),
            CidPayload {
                data: encode_payload_v0(&payload).unwrap(),
            },
        )
        .encode()
        .unwrap();
        let type_script = if sell_base {
            None
        } else {
            Some(packed_xudt_type())
        };
        let data_len = if sell_base { 0 } else { XUDT_DATA_LEN };
        let occupied =
            occupied_capacity_shannons(lock_args.len(), type_args_len(&type_script), data_len);
        let capacity = if sell_base {
            occupied + amount as u64
        } else {
            occupied + 200_0000_0000
        };
        OpenOrder {
            index: feed as usize,
            payload,
            current_asset: current,
            amount_min: amount,
            confirmation_block_number: time,
            feed_seq: feed,
            lock_args,
            user_lock: ul,
            capacity,
            type_script,
            occupied_capacity: occupied,
        }
    }

    pub fn settle_input(orders: Vec<OpenOrder>, process_capacity: u64) -> SettleInput {
        let process_occupied = occupied_capacity_shannons(33, None, 64);
        SettleInput {
            state: state(),
            orders,
            process_capacity,
            process_occupied,
            miner_fee: 1000,
        }
    }

    /// Capacity conservation: spent inputs == outputs + miner fee (nothing
    /// burned). Orders the plan does not spend stay live and are not counted.
    pub fn assert_capacity_conserved(input: &SettleInput, plan: &SettlementPlan) {
        let spent: u64 = plan
            .spend_indices
            .iter()
            .map(|&i| input.orders[i].capacity)
            .sum();
        let inputs_total: u64 = input.process_capacity + spent;
        let outputs_total: u64 = plan.outputs.iter().map(|o| o.capacity()).sum();
        assert_eq!(inputs_total, outputs_total + plan.miner_fee);
    }
}

#[cfg(test)]
mod tests {
    use super::testutil::*;
    use super::*;
    use crate::price::PRICE_SCALE;

    const CKB: u128 = 100_000_000;
    const XUDT_UNIT: u128 = 1_000_000_000_000_000_000;

    #[test]
    fn plans_full_fill_with_fees() {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        assert_eq!(plan.fills.len(), 1);
        assert_eq!(plan.spend_indices, alloc::vec![0, 1]);
        assert!(plan.ckb_fee_to_state > 0);
        assert_eq!(plan.xudt_fees.len(), 1);
        assert!(
            plan.excess_to_state > 0,
            "freed capacity goes to the state cell"
        );
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn none_when_no_cross() {
        let input = settle_input(
            alloc::vec![
                order(true, 5 * PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn identical_lock_spent_once() {
        let a = order(true, PRICE_SCALE, CKB, 10, 0);
        let mut a2 = order(true, PRICE_SCALE, CKB, 10, 2);
        a2.lock_args = a.lock_args.clone();
        let b = order(false, PRICE_SCALE, XUDT_UNIT, 20, 1);
        let input = settle_input(alloc::vec![a, b, a2], 50_000_0000_0000);
        let plan = plan_settlement(&input).expect("plan");
        assert!(!plan.spend_indices.contains(&2));
        assert!(plan.spend_indices.contains(&0));
    }

    #[test]
    fn multi_counterparty_one_ask_two_bids() {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 2 * CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
                order(false, PRICE_SCALE, XUDT_UNIT, 30, 2),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        assert_eq!(plan.fills.len(), 2);
        assert_eq!(plan.spend_indices.iter().filter(|&&i| i == 0).count(), 1);
        let ask_residuals: Vec<_> = plan
            .outputs
            .iter()
            .filter_map(|o| match o {
                SettlementOutput::Residual {
                    from_index,
                    residual_seq,
                    ..
                } if *from_index == 0 => Some(*residual_seq),
                _ => None,
            })
            .collect();
        assert!(ask_residuals.len() <= 1);
        // One CKB receipt cell per bid; occupied capacity counted once.
        let ckb_payments = plan
            .outputs
            .iter()
            .filter(
                |o| matches!(o, SettlementOutput::Payment { asset, .. } if *asset == CKB_TYPE_HASH),
            )
            .count();
        assert_eq!(ckb_payments, 2);
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn skips_when_process_cannot_fund_the_fee_reserve() {
        let mut input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            146_0000_0000,
        );
        input.process_occupied = 146_0000_0000;
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn partial_fill_creates_single_residual_seq() {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 2 * CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        let ask_res: Vec<_> = plan
            .outputs
            .iter()
            .filter_map(|o| match o {
                SettlementOutput::Residual {
                    from_index,
                    residual_seq,
                    amount_min,
                    order_time,
                    ..
                } if *from_index == 0 => Some((*residual_seq, *amount_min, *order_time)),
                _ => None,
            })
            .collect();
        assert_eq!(ask_res.len(), 1);
        assert_eq!(ask_res[0].0, 1);
        assert_eq!(ask_res[0].1, CKB);
        assert_eq!(
            ask_res[0].2, 10,
            "residual inherits the first order's confirmation height"
        );
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn fully_spent_ckb_seller_capacity_goes_to_state_not_miner() {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 10 * CKB, 10, 0),
                order(false, PRICE_SCALE, 10 * XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        assert!(plan.excess_to_state > 0);
        assert!(plan.ckb_fee_to_state > 0);
        assert!(plan.ckb_fee_to_state <= plan.excess_to_state as u128);
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn xudt_fee_not_collected_when_state_cannot_fund_fee_cell() {
        let mut input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            1_0000_0000,
        );
        // Just enough for the fee reserve, nothing for an xUDT fee cell.
        input.process_capacity = input.process_occupied + MINER_FEE_RESERVE;
        let plan = plan_settlement(&input).expect("plan");
        assert!(plan.xudt_fees.is_empty());
        assert!(!plan
            .outputs
            .iter()
            .any(|o| matches!(o, SettlementOutput::XudtFee { .. })));
        // The payer delivers the gross amount; nothing is deducted without a fee cell.
        let quote_payment = plan
            .outputs
            .iter()
            .find_map(|o| match o {
                SettlementOutput::Payment {
                    to_index: 0,
                    amount_min,
                    ..
                } => Some(*amount_min),
                _ => None,
            })
            .expect("ask payment");
        assert_eq!(quote_payment, XUDT_UNIT);
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn fee_policy_collapse_replans_alternate_fillable_orders() {
        // Codex P2: unfilled xUDT_1 occupies the sole fee-cell budget, so the
        // first plan matches xUDT_2 with no fee (zero-slippage ask wins). The
        // spent-subset replan then applies the fee and that ask fails; the
        // later same-price ask with looser slippage must still fill.
        let xudt_1 = [0xD1; 32];
        let xudt_2 = XUDT;
        let state = OrderbookState {
            timeout_blocks: 25,
            xudt_fee_lock: cid_protocol::Script {
                code_hash: [0x55; 32],
                hash_type: 1,
                args: alloc::vec![0x77; 20],
            },
            pairs: alloc::vec![
                crate::TradingPair {
                    base: CKB_TYPE_HASH,
                    quote: xudt_1,
                },
                crate::TradingPair {
                    base: CKB_TYPE_HASH,
                    quote: xudt_2,
                },
            ],
            fee_rate_permille: 3,
        };
        let fee_occ = occupied_capacity_shannons(20, Some(32), XUDT_DATA_LEN);
        let process_occupied = 200 * CKB as u64;
        let process_capacity =
            process_occupied + crate::MINER_FEE_RESERVE + fee_occ + 10 * CKB as u64;

        let mut unmatched = order(false, PRICE_SCALE, XUDT_UNIT, 5, 0);
        unmatched.current_asset = xudt_1;
        unmatched.type_script = Some(packed_xudt_type());

        let mut strict_ask =
            order_with_user_args(true, PRICE_SCALE, CKB, 100, 1, alloc::vec![0x11]);
        strict_ask.payload.slippage_bps = 0;

        let mut loose_ask = order_with_user_args(true, PRICE_SCALE, CKB, 200, 2, alloc::vec![0x12]);
        loose_ask.payload.slippage_bps = 10_000;

        let bid = order_with_user_args(false, PRICE_SCALE, XUDT_UNIT, 150, 3, alloc::vec![0x13]);

        let input = SettleInput {
            state,
            orders: alloc::vec![unmatched, strict_ask, loose_ask, bid],
            process_capacity,
            process_occupied,
            miner_fee: 1000,
        };
        let once = plan_settlement_once(&input);
        let plan = plan_settlement(&input);
        assert!(
            plan.is_some(),
            "alternate ask must fill; once={:?}",
            once.as_ref().map(|p| p.spend_indices.clone())
        );
        let plan = plan.unwrap();
        assert!(
            plan.spend_indices.contains(&2) && plan.spend_indices.contains(&3),
            "expected later ask + bid, got {:?}",
            plan.spend_indices
        );
        assert!(
            !plan.spend_indices.contains(&1),
            "zero-slippage ask must not be spent after fee collapse: {:?}",
            plan.spend_indices
        );
        assert_capacity_conserved(&input, &plan);
    }

    #[test]
    fn capacity_shortfall_drops_lowest_priority_fill_only() {
        // Two asks with large user locks and two bids. The second fill leaves
        // ask 1 partially filled, so the state cell must fund its new receipt
        // cell; a state cell one shannon short of that drawdown can fund only
        // the first fill.
        let big = alloc::vec![0xAB; 1000];
        let orders = alloc::vec![
            order_with_user_args(true, PRICE_SCALE, CKB, 10, 0, big.clone()),
            order_with_user_args(true, PRICE_SCALE, 2 * CKB, 20, 1, big.clone()),
            order(false, PRICE_SCALE, XUDT_UNIT, 30, 2),
            order(false, PRICE_SCALE, XUDT_UNIT, 40, 3),
        ];
        let roomy = settle_input(orders.clone(), 50_000_0000_0000);
        let roomy_plan = plan_settlement(&roomy).expect("roomy plan");
        assert_eq!(roomy_plan.fills.len(), 2);
        // What the state cell pays for both fills: subsidies + fee cells minus
        // the capacity freed by fully spent Intentions.
        let both_fills_drawdown = roomy.process_capacity - roomy.miner_fee - roomy_plan.state_out;
        assert!(both_fills_drawdown > 0);

        let mut tight = settle_input(orders, 0);
        tight.process_capacity =
            tight.process_occupied + MINER_FEE_RESERVE + both_fills_drawdown - 1;
        let plan = plan_settlement(&tight).expect("tight plan");
        assert_eq!(plan.fills.len(), 1, "lowest-priority fill is dropped");
        assert_eq!((plan.fills[0].ask_index, plan.fills[0].bid_index), (0, 2));
        assert_eq!(plan.spend_indices, alloc::vec![0, 2]);
        // The fill is dropped for capacity, not because the fee policy
        // changed: the xUDT fee is still collectable and still collected.
        assert!(!plan.xudt_fees.is_empty());
        assert_capacity_conserved(&tight, &plan);
    }

    #[test]
    fn packed_script_args_len_parses_molecule_script() {
        let packed = packed_xudt_type();
        assert_eq!(packed.len(), 53 + 32);
        assert_eq!(packed_script_args_len(&packed), Some(32));
        // Truncated / not a Script at all.
        assert_eq!(packed_script_args_len(&packed[..packed.len() - 1]), None);
        assert_eq!(packed_script_args_len(&[]), None);
        assert_eq!(packed_script_args_len(&alloc::vec![0u8; 60]), None);
    }

    #[test]
    fn malformed_type_script_yields_no_plan() {
        let a = order(true, PRICE_SCALE, CKB, 10, 0);
        let mut b = order(false, PRICE_SCALE, XUDT_UNIT, 20, 1);
        b.type_script = Some(alloc::vec![0u8; 40]); // not a molecule Script
        let input = settle_input(alloc::vec![a, b], 50_000_0000_0000);
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn too_many_orders_is_rejected() {
        let orders: Vec<_> = (0..5u32)
            .map(|i| order(i % 2 == 0, PRICE_SCALE, CKB, 10 + i as u64, i))
            .collect();
        let input = settle_input(orders, 50_000_0000_0000);
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn plans_large_xudt_amount_exceeding_u64_max() {
        // 25 xUDT (18 decimals) = 25 * 10^18 > u64::MAX (~18.4467 * 10^18).
        let xudt_amt = 25 * XUDT_UNIT;
        assert!(u64::try_from(xudt_amt).is_err());
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 25 * CKB, 10, 0),
                order(false, PRICE_SCALE, xudt_amt, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("25 xUDT settlement must succeed");
        let xudt_payment = plan
            .outputs
            .iter()
            .find_map(|o| match o {
                SettlementOutput::Payment {
                    asset, amount_min, ..
                } if *asset == XUDT => Some(*amount_min),
                _ => None,
            })
            .expect("xUDT payment output");
        assert_eq!(xudt_payment, crate::net_after_fee(xudt_amt, 3));
    }

    #[test]
    fn unmatched_xudt_order_does_not_diverge_fee_policy_from_verify() {
        // Index 0: unmatched xUDT_1 order; Index 1-2: matching CKB/xUDT_2 pair.
        // State headroom fits only 1 xUDT fee cell (not 2).
        // plan_settlement must re-plan on spent [1, 2] so xUDT_2 fee IS collected,
        // matching on-chain Verify which only sees [1, 2].
        let xudt_1 = [0xAA; 32];
        let xudt_2 = XUDT;
        let state = OrderbookState {
            timeout_blocks: 25,
            xudt_fee_lock: cid_protocol::Script {
                code_hash: [0x55; 32],
                hash_type: 1,
                args: alloc::vec![0x77; 20],
            },
            pairs: alloc::vec![
                crate::TradingPair {
                    base: CKB_TYPE_HASH,
                    quote: xudt_1,
                },
                crate::TradingPair {
                    base: CKB_TYPE_HASH,
                    quote: xudt_2,
                },
            ],
            fee_rate_permille: 3,
        };
        let fee_occ = occupied_capacity_shannons(20, Some(32), XUDT_DATA_LEN);
        let process_occupied = 200 * CKB as u64;
        // Room for 1 fee cell + MINER_FEE_RESERVE, but not 2 fee cells.
        let process_capacity =
            process_occupied + crate::MINER_FEE_RESERVE + fee_occ + 10 * CKB as u64;

        let mut unmatched = order(false, PRICE_SCALE, XUDT_UNIT, 5, 0);
        unmatched.current_asset = xudt_1;
        unmatched.type_script = Some(packed_xudt_type());

        let ask = order(true, PRICE_SCALE, CKB, 10, 1);
        let bid = order(false, PRICE_SCALE, XUDT_UNIT, 20, 2);

        let full_input = SettleInput {
            state: state.clone(),
            orders: alloc::vec![unmatched, ask.clone(), bid.clone()],
            process_capacity,
            process_occupied,
            miner_fee: 1000,
        };
        let full_plan = plan_settlement(&full_input).expect("full window plan");
        assert_eq!(full_plan.spend_indices, alloc::vec![1, 2]);
        assert!(
            full_plan
                .outputs
                .iter()
                .any(|o| matches!(o, SettlementOutput::XudtFee { asset, .. } if *asset == xudt_2)),
            "re-plan on spent subset must collect xUDT_2 fee just like Verify"
        );

        let spent_input = SettleInput {
            state,
            orders: alloc::vec![ask, bid],
            process_capacity,
            process_occupied,
            miner_fee: 1000,
        };
        let verify_plan = plan_settlement(&spent_input).expect("verify subset plan");
        assert_eq!(full_plan.state_out, verify_plan.state_out);
        assert_eq!(full_plan.xudt_fees, verify_plan.xudt_fees);
        assert_eq!(full_plan.outputs.len(), verify_plan.outputs.len());
    }
}
