//! Settlement planning from a matched window (host-testable).
//!
//! Capacity rules follow grill Spec section 5.\n//!\n//! Skipped xUDT fee (state cannot fund fee cell): the fee is not collected and\n//! is **not** deducted from the payer delivery — the counterparty receives the\n//! gross fill amount for that asset (tokens balance; no burn). One Intention may fill against
//! several counterparties in a single spend; residual_seq increments once.

use alloc::vec::Vec;

use crate::capacity::{free_ckb, occupied_capacity_shannons};
use crate::match_engine::{match_window, MatchFill, OpenOrder};
use crate::payload::encode_payload_v0;
use crate::price::{apply_fee_permille, net_after_fee, CKB_TYPE_HASH};
use crate::state::OrderbookState;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettlementOutput {
    ProcessRecreate { capacity: u64 },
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
        from_index: usize,
    },
    XudtFee {
        amount_min: u128,
        asset: [u8; 32],
        capacity: u64,
        type_script: Option<Vec<u8>>,
    },
}

#[derive(Clone, Debug, Default)]
pub struct SettlementPlan {
    pub fills: Vec<MatchFill>,
    pub spend_indices: Vec<usize>,
    pub outputs: Vec<SettlementOutput>,
    pub miner_fee: u64,
    pub ckb_fee_to_state: u128,
    pub xudt_seller_excess_to_state: u64,
    pub xudt_fees: Vec<([u8; 32], u128)>,
}

#[derive(Clone, Debug)]
pub struct SettleInput {
    pub state: OrderbookState,
    pub orders: Vec<OpenOrder>,
    pub process_capacity: u64,
    pub process_occupied: u64,
    pub miner_fee: u64,
}
fn type_args_len(type_script: &Option<Vec<u8>>) -> Option<usize> {
    type_script.as_ref().map(|b| b.len().saturating_sub(33))
}

fn payment_occupied(user_lock: &cid_protocol::Script, type_script: &Option<Vec<u8>>, data_len: usize) -> u64 {
    occupied_capacity_shannons(user_lock.args.len(), type_args_len(type_script), data_len)
}

fn residual_lock_args_len(order: &OpenOrder, new_payload_len: usize) -> usize {
    let old_len = encode_payload_v0(&order.payload).map(|b| b.len()).unwrap_or(0);
    order
        .lock_args
        .len()
        .saturating_sub(old_len)
        .saturating_add(new_payload_len)
        .max(33)
}

/// Build a settlement plan. Returns None when there is nothing to settle.
pub fn plan_settlement(input: &SettleInput) -> Option<SettlementPlan> {
    let mut plan = SettlementPlan {
        miner_fee: input.miner_fee,
        ..SettlementPlan::default()
    };

    let mut lock_seen: Vec<Vec<u8>> = Vec::new();
    let mut eligible: Vec<OpenOrder> = Vec::new();
    let mut index_map: Vec<usize> = Vec::new();
    for (i, o) in input.orders.iter().enumerate() {
        if o.amount_min == 0 { continue; }
        if !o.lock_args.is_empty() && lock_seen.iter().any(|k| k == &o.lock_args) { continue; }
        if !o.lock_args.is_empty() { lock_seen.push(o.lock_args.clone()); }
        let mut copy = o.clone();
        copy.index = eligible.len();
        eligible.push(copy);
        index_map.push(i);
    }
    if eligible.len() < 2 { return None; }

    let raw = match_window(&input.state, &eligible);
    if raw.fills.is_empty() { return None; }

    let mut fills: Vec<MatchFill> = Vec::new();
    for mut f in raw.fills {
        f.ask_index = index_map[f.ask_index];
        f.bid_index = index_map[f.bid_index];
        fills.push(f);
    }

    let fee_rate = input.state.fee_rate_permille;
    let mut process_cap = input.process_capacity;
    let mut process_free = free_ckb(process_cap, input.process_occupied);
    if process_free < input.miner_fee { return None; }
    process_free -= input.miner_fee;
    process_cap -= input.miner_fee;

    let mut remaining: Vec<u128> = input.orders.iter().map(|o| o.amount_min).collect();
    let mut cap_left: Vec<u64> = input.orders.iter().map(|o| o.capacity).collect();
    let mut ckb_fee_total: u128 = 0;
    let mut xudt_seller_excess: u64 = 0;
    let mut xudt_fees: Vec<([u8; 32], u128)> = Vec::new();
    let mut pay_amt: Vec<(usize, [u8; 32], u128, Option<Vec<u8>>)> = Vec::new();
    let mut committed: Vec<MatchFill> = Vec::new();
    let mut touched = alloc::vec![false; input.orders.len()];

    for f in &fills {
        let ask = &input.orders[f.ask_index];
        let bid = &input.orders[f.bid_index];
        let target = crate::price::type_hash_of_target(&ask.payload.target);
        let Some(pair) = crate::state::find_pair(&input.state, &ask.current_asset, &target) else { continue; };

        let ask_fee = apply_fee_permille(f.base_amount, fee_rate);
        let bid_fee = apply_fee_permille(f.quote_amount, fee_rate);

        if remaining[f.ask_index] < f.base_amount || remaining[f.bid_index] < f.quote_amount {
            continue;
        }

        let ask_is_ckb = ask.current_asset == CKB_TYPE_HASH;
        let bid_is_ckb = bid.current_asset == CKB_TYPE_HASH;

        let snap = (process_cap, process_free, cap_left.clone(), ckb_fee_total, xudt_seller_excess, xudt_fees.len(), pay_amt.len());
        let mut ok = true;
        let mut ask_fee_collected = false;
        let mut bid_fee_collected = false;

        let fee_lock_args = input.state.xudt_fee_lock.args.len();
        if !ask_is_ckb && ask_fee > 0 {
            let fee_occ = occupied_capacity_shannons(fee_lock_args, type_args_len(&ask.type_script), 16);
            if process_free >= fee_occ {
                process_free -= fee_occ;
                process_cap -= fee_occ;
                xudt_fees.push((ask.current_asset, ask_fee));
                ask_fee_collected = true;
            }
            // else: skip fee — counterparty receives gross base (no token burn)
        } else if ask_is_ckb && ask_fee > 0 {
            ckb_fee_total = ckb_fee_total.saturating_add(ask_fee);
            ask_fee_collected = true;
        }
        if !bid_is_ckb && bid_fee > 0 {
            let fee_occ = occupied_capacity_shannons(fee_lock_args, type_args_len(&bid.type_script), 16);
            if process_free >= fee_occ {
                process_free -= fee_occ;
                process_cap -= fee_occ;
                xudt_fees.push((bid.current_asset, bid_fee));
                bid_fee_collected = true;
            }
        } else if bid_is_ckb && bid_fee > 0 {
            ckb_fee_total = ckb_fee_total.saturating_add(bid_fee);
            bid_fee_collected = true;
        }

        let base_to_bid = if ask_fee_collected {
            net_after_fee(f.base_amount, fee_rate)
        } else {
            f.base_amount
        };
        let quote_to_ask = if bid_fee_collected {
            net_after_fee(f.quote_amount, fee_rate)
        } else {
            f.quote_amount
        };

        // Payment to ask (quote)
        {
            let is_ckb = pair.quote == CKB_TYPE_HASH;
            let typ = if is_ckb { None } else { bid.type_script.clone() };
            let data_len = if is_ckb { 0 } else { 16 };
            let occ = payment_occupied(&ask.user_lock, &typ, data_len);
            let need_cap = if is_ckb {
                occ.saturating_add(u64::try_from(quote_to_ask.min(u128::from(u64::MAX))).unwrap_or(u64::MAX))
            } else { occ };
            let fund_from = if is_ckb { f.bid_index } else { f.ask_index };
            if cap_left[fund_from] >= need_cap {
                cap_left[fund_from] -= need_cap;
            } else {
                let short = need_cap.saturating_sub(cap_left[fund_from]);
                cap_left[fund_from] = 0;
                if process_free < short { ok = false; } else { process_free -= short; process_cap -= short; }
            }
            if ok { pay_amt.push((f.ask_index, pair.quote, quote_to_ask, typ)); }
        }

        // Payment to bid (base)
        if ok {
            let is_ckb = pair.base == CKB_TYPE_HASH;
            let typ = if is_ckb { None } else { ask.type_script.clone() };
            let data_len = if is_ckb { 0 } else { 16 };
            let occ = payment_occupied(&bid.user_lock, &typ, data_len);
            let need_cap = if is_ckb {
                occ.saturating_add(u64::try_from(base_to_bid.min(u128::from(u64::MAX))).unwrap_or(u64::MAX))
            } else { occ };
            let fund_from = if is_ckb { f.ask_index } else { f.bid_index };
            if cap_left[fund_from] >= need_cap {
                cap_left[fund_from] -= need_cap;
            } else {
                let short = need_cap.saturating_sub(cap_left[fund_from]);
                cap_left[fund_from] = 0;
                if process_free < short { ok = false; } else { process_free -= short; process_cap -= short; }
            }
            if ok { pay_amt.push((f.bid_index, pair.base, base_to_bid, typ)); }
        }

        if !ok {
            process_cap = snap.0;
            process_free = snap.1;
            cap_left = snap.2;
            ckb_fee_total = snap.3;
            xudt_seller_excess = snap.4;
            xudt_fees.truncate(snap.5);
            pay_amt.truncate(snap.6);
            continue;
        }

        remaining[f.ask_index] -= f.base_amount;
        remaining[f.bid_index] -= f.quote_amount;
        touched[f.ask_index] = true;
        touched[f.bid_index] = true;
        committed.push(f.clone());
    }

    if committed.is_empty() { return None; }

    let mut outputs: Vec<SettlementOutput> = Vec::new();
    let mut spend: Vec<usize> = Vec::new();
    for (idx, order) in input.orders.iter().enumerate() {
        if !touched[idx] { continue; }
        spend.push(idx);
        let left = remaining[idx];
        let xudt_sell_ckb = order.current_asset != CKB_TYPE_HASH
            && crate::price::type_hash_of_target(&order.payload.target) == CKB_TYPE_HASH;

        if left == 0 {
            if xudt_sell_ckb && cap_left[idx] > 0 {
                let excess = cap_left[idx];
                xudt_seller_excess = xudt_seller_excess.saturating_add(excess);
                process_cap = process_cap.saturating_add(excess);
                process_free = process_free.saturating_add(excess);
                cap_left[idx] = 0;
            }
            continue;
        }

        let mut payload = order.payload.clone();
        payload.residual_seq = order.payload.residual_seq.saturating_add(1);
        payload.order_time = order.effective_time();
        let payload_bytes = encode_payload_v0(&payload).ok()?;
        let new_args_len = residual_lock_args_len(order, payload_bytes.len());
        let data_len = if order.current_asset == CKB_TYPE_HASH { 0 } else { 16 };
        let res_occ = occupied_capacity_shannons(new_args_len, type_args_len(&order.type_script), data_len);

        let res_cap = if order.current_asset == CKB_TYPE_HASH {
            let left_u64 = u64::try_from(left.min(u128::from(u64::MAX))).unwrap_or(u64::MAX);
            let need = res_occ.saturating_add(left_u64);
            if cap_left[idx] >= need {
                cap_left[idx] -= need;
                need
            } else {
                let short = need.saturating_sub(cap_left[idx]);
                cap_left[idx] = 0;
                if process_free < short { return None; }
                process_free -= short;
                process_cap -= short;
                need
            }
        } else if xudt_sell_ckb {
            let excess = cap_left[idx];
            if excess > 0 {
                xudt_seller_excess = xudt_seller_excess.saturating_add(excess);
                process_cap = process_cap.saturating_add(excess);
                process_free = process_free.saturating_add(excess);
                cap_left[idx] = 0;
            }
            let need = res_occ;
            if process_free < need { return None; }
            process_free -= need;
            process_cap -= need;
            need
        } else {
            let need = res_occ;
            if cap_left[idx] >= need {
                cap_left[idx] -= need;
                need
            } else {
                let short = need.saturating_sub(cap_left[idx]);
                cap_left[idx] = 0;
                if process_free < short { return None; }
                process_free -= short;
                process_cap -= short;
                need
            }
        };

        outputs.push(SettlementOutput::Residual {
            residual_seq: payload.residual_seq,
            order_time: payload.order_time,
            amount_min: left,
            asset: order.current_asset,
            capacity: res_cap,
            payload: payload_bytes,
            from_index: idx,
        });
    }

    for (asset, amt) in &xudt_fees {
        let typ = input.orders.iter().find(|o| o.current_asset == *asset).and_then(|o| o.type_script.clone());
        let occ = occupied_capacity_shannons(input.state.xudt_fee_lock.args.len(), type_args_len(&typ), 16);
        outputs.push(SettlementOutput::XudtFee { amount_min: *amt, asset: *asset, capacity: occ, type_script: typ });
    }

    {
        let mut agg: Vec<(usize, [u8; 32], u128, Option<Vec<u8>>)> = Vec::new();
        for (to, asset, amt, typ) in pay_amt {
            if let Some(e) = agg.iter_mut().find(|(t, a, _, _)| *t == to && *a == asset) {
                e.2 = e.2.saturating_add(amt);
            } else {
                agg.push((to, asset, amt, typ));
            }
        }
        for (to, asset, amt, typ) in agg {
            let user_lock = input.orders[to].user_lock.clone();
            let is_ckb = asset == CKB_TYPE_HASH;
            let data_len = if is_ckb { 0 } else { 16 };
            let occ = payment_occupied(&user_lock, &typ, data_len);
            let capacity = if is_ckb {
                occ.saturating_add(u64::try_from(amt.min(u128::from(u64::MAX))).unwrap_or(u64::MAX))
            } else { occ };
            outputs.push(SettlementOutput::Payment {
                to_index: to, user_lock, asset, amount_min: amt, capacity, type_script: typ,
            });
        }
    }

    let ckb_fee_u64 = u64::try_from(ckb_fee_total.min(u128::from(u64::MAX))).unwrap_or(u64::MAX);
    process_cap = process_cap.saturating_add(ckb_fee_u64);
    outputs.insert(0, SettlementOutput::ProcessRecreate { capacity: process_cap });

    plan.fills = committed;
    plan.spend_indices = spend;
    plan.outputs = outputs;
    plan.ckb_fee_to_state = ckb_fee_total;
    plan.xudt_seller_excess_to_state = xudt_seller_excess;
    plan.xudt_fees = xudt_fees;
    Some(plan)
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::match_engine::OpenOrder;
    use crate::payload::{PayloadV0, TargetAsset};
    use crate::price::PRICE_SCALE;
    use crate::state::{OrderbookState, TradingPair};
    use cid_protocol::Script;

    fn state() -> OrderbookState {
        OrderbookState {
            timeout_blocks: 25,
            xudt_fee_lock: Script { code_hash: [1; 32], hash_type: 1, args: alloc::vec![0xFE] },
            pairs: alloc::vec![TradingPair { base: CKB_TYPE_HASH, quote: [0xDD; 32] }],
            fee_rate_permille: 3,
        }
    }

    fn order(sell_base: bool, price: u128, amount: u128, time: u64, feed: u32) -> OpenOrder {
        let xudt = [0xDD; 32];
        let (current, target) = if sell_base {
            (CKB_TYPE_HASH, TargetAsset::Xudt(xudt))
        } else {
            (xudt, TargetAsset::Ckb)
        };
        let lock_args = alloc::vec![feed as u8, 1, 2, 3];
        OpenOrder {
            index: feed as usize,
            payload: PayloadV0 {
                version: 0, target, price, slippage_bps: 10_000, residual_seq: 0, order_time: time,
            },
            current_asset: current,
            amount_min: amount,
            confirmation_block_number: time,
            feed_seq: feed,
            lock_args: lock_args.clone(),
            user_lock: Script { code_hash: [0xAA; 32], hash_type: 1, args: alloc::vec![feed as u8] },
            capacity: 500_0000_0000,
            type_script: if sell_base { None } else { Some(alloc::vec![0u8; 65]) },
            occupied_capacity: occupied_capacity_shannons(
                lock_args.len(),
                if sell_base { None } else { Some(32) },
                if sell_base { 0 } else { 16 },
            ),
        }
    }

    #[test]
    fn plans_full_fill_with_fees() {
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![
                order(true, PRICE_SCALE, 100_000_000, 10, 0),
                order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
            ],
            process_capacity: 50_000_0000_0000,
            process_occupied: occupied_capacity_shannons(33, None, 64),
            miner_fee: 1000,
        };
        let plan = plan_settlement(&input).expect("plan");
        assert_eq!(plan.fills.len(), 1);
        assert!(plan.ckb_fee_to_state > 0 || !plan.xudt_fees.is_empty());
    }

    #[test]
    fn none_when_no_cross() {
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![
                order(true, 5 * PRICE_SCALE, 100_000_000, 10, 0),
                order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
            ],
            process_capacity: 50_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
        };
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn identical_lock_spent_once() {
        let mut a = order(true, PRICE_SCALE, 100_000_000, 10, 0);
        let mut a2 = order(true, PRICE_SCALE, 100_000_000, 10, 2);
        a.lock_args = alloc::vec![0x11, 0x22];
        a2.lock_args = alloc::vec![0x11, 0x22];
        let b = order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1);
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![a, b, a2],
            process_capacity: 50_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
        };
        let plan = plan_settlement(&input).expect("plan");
        assert!(!plan.spend_indices.contains(&2));
        assert!(plan.spend_indices.contains(&0));
    }

    #[test]
    fn multi_counterparty_one_ask_two_bids() {
        let ask = order(true, PRICE_SCALE, 200_000_000, 10, 0);
        let bid1 = order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1);
        let bid2 = order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 30, 2);
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![ask, bid1, bid2],
            process_capacity: 50_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
        };
        let plan = plan_settlement(&input).expect("plan");
        assert!(plan.fills.len() >= 2, "fills={}", plan.fills.len());
        assert_eq!(plan.spend_indices.iter().filter(|&&i| i == 0).count(), 1);
        let ask_residuals: Vec<_> = plan.outputs.iter().filter_map(|o| match o {
            SettlementOutput::Residual { from_index, residual_seq, .. } if *from_index == 0 => Some(*residual_seq),
            _ => None,
        }).collect();
        assert!(ask_residuals.len() <= 1);
        if let Some(seq) = ask_residuals.first() { assert_eq!(*seq, 1); }
    }

    #[test]
    fn skips_when_process_cannot_fund_miner_fee() {
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![
                order(true, PRICE_SCALE, 100_000_000, 10, 0),
                order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
            ],
            process_capacity: 146_0000_0000,
            process_occupied: 146_0000_0000,
            miner_fee: 1000,
        };
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn partial_fill_creates_single_residual_seq() {
        // Ask 2 CKB, one bid takes 1 CKB worth → residual on ask
        let ask = order(true, PRICE_SCALE, 200_000_000, 10, 0);
        let bid = order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1);
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![ask, bid],
            process_capacity: 50_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
        };
        let plan = plan_settlement(&input).expect("plan");
        let ask_res: Vec<_> = plan.outputs.iter().filter_map(|o| match o {
            SettlementOutput::Residual { from_index, residual_seq, amount_min, .. }
                if *from_index == 0 => Some((*residual_seq, *amount_min)),
            _ => None,
        }).collect();
        assert_eq!(ask_res.len(), 1);
        assert_eq!(ask_res[0].0, 1);
        assert!(ask_res[0].1 > 0);
        // Payments exist for both sides
        let pays = plan.outputs.iter().filter(|o| matches!(o, SettlementOutput::Payment { .. })).count();
        assert!(pays >= 2);
    }

}
