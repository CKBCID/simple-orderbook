//! Settlement planning from a matched window (host-testable).

use alloc::vec::Vec;

use crate::match_engine::{match_window, MatchFill, OpenOrder};
use crate::payload::encode_payload_v0;
use crate::price::{apply_fee_permille, net_after_fee, CKB_TYPE_HASH};
use crate::state::OrderbookState;

/// One cell the assemble path should create.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SettlementOutput {
    /// Process state recreate (capacity already adjusted for fees/subsidies/inflows).
    ProcessRecreate { capacity: u64 },
    /// Payment of `amount_min` of `asset` to the taker's `user_lock`.
    Payment {
        /// Index into `SettleInput.orders` identifying the recipient.
        to_index: usize,
        user_lock: cid_protocol::Script,
        asset: [u8; 32],
        amount_min: u128,
        /// CKB capacity on the payment cell.
        capacity: u64,
        /// Packed type script for xUDT payments (from the counterparty Intention).
        type_script: Option<Vec<u8>>,
    },
    /// Residual Intention: same user_lock + process, new payload bytes.
    Residual {
        residual_seq: u64,
        order_time: u64,
        amount_min: u128,
        asset: [u8; 32],
        capacity: u64,
        payload: Vec<u8>,
        from_index: usize,
    },
    /// xUDT fee cell to the configured fee lock.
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
    /// Open-order indices spent as inputs (unique; one per lock group).
    pub spend_indices: Vec<usize>,
    pub outputs: Vec<SettlementOutput>,
    pub miner_fee: u64,
    pub ckb_fee_to_state: u128,
    pub xudt_fees: Vec<([u8; 32], u128)>,
}

#[derive(Clone, Debug)]
pub struct SettleInput {
    pub state: OrderbookState,
    pub orders: Vec<OpenOrder>,
    pub process_capacity: u64,
    pub process_occupied: u64,
    pub miner_fee: u64,
    pub min_cell_capacity: u64,
}

/// Build a settlement plan. Returns `None` when there is nothing to settle
/// (assemble should return empty bytes).
pub fn plan_settlement(input: &SettleInput) -> Option<SettlementPlan> {
    let mut plan = SettlementPlan {
        miner_fee: input.miner_fee,
        ..SettlementPlan::default()
    };

    // One spend per identical lock: keep first feed_seq only for matching.
    let mut lock_seen: Vec<Vec<u8>> = Vec::new();
    let mut eligible: Vec<OpenOrder> = Vec::new();
    let mut index_map: Vec<usize> = Vec::new(); // eligible idx -> original idx
    for (i, o) in input.orders.iter().enumerate() {
        if o.amount_min == 0 {
            continue;
        }
        if !o.lock_args.is_empty() && lock_seen.iter().any(|k| k == &o.lock_args) {
            continue;
        }
        if !o.lock_args.is_empty() {
            lock_seen.push(o.lock_args.clone());
        }
        let mut copy = o.clone();
        copy.index = eligible.len();
        eligible.push(copy);
        index_map.push(i);
    }
    if eligible.len() < 2 {
        return None;
    }

    let raw = match_window(&input.state, &eligible);
    if raw.fills.is_empty() {
        return None;
    }

    // Remap fill indices back to original order indices.
    let mut fills: Vec<MatchFill> = Vec::new();
    for mut f in raw.fills {
        let ask_o = index_map[f.ask_index];
        let bid_o = index_map[f.bid_index];
        f.ask_index = ask_o;
        f.bid_index = bid_o;
        fills.push(f);
    }
    let mut spent_orig = alloc::vec![false; input.orders.len()];
    if fills.is_empty() {
        return None;
    }

    let fee_rate = input.state.fee_rate_permille;
    let mut process_cap = input.process_capacity;
    let mut process_free = process_cap.saturating_sub(input.process_occupied);

    if process_free < input.miner_fee {
        return None;
    }
    process_free -= input.miner_fee;
    process_cap -= input.miner_fee;

    let mut remaining: Vec<u128> = input.orders.iter().map(|o| o.amount_min).collect();
    let mut ckb_fee_total: u128 = 0;
    let mut xudt_fees: Vec<([u8; 32], u128)> = Vec::new();
    let mut outputs: Vec<SettlementOutput> = Vec::new();
    let mut spend: Vec<usize> = Vec::new();

    for f in &fills {
        if spent_orig[f.ask_index] || spent_orig[f.bid_index] {
            continue;
        }
        let ask = &input.orders[f.ask_index];
        let bid = &input.orders[f.bid_index];
        let target = crate::price::type_hash_of_target(&ask.payload.target);
        let Some(pair) = crate::state::find_pair(&input.state, &ask.current_asset, &target) else {
            continue;
        };

        let ask_fee = apply_fee_permille(f.base_amount, fee_rate);
        let bid_fee = apply_fee_permille(f.quote_amount, fee_rate);
        let ask_net_out = f.base_amount;
        let bid_net_out = f.quote_amount;
        let base_to_bid = net_after_fee(f.base_amount, fee_rate);
        let quote_to_ask = net_after_fee(f.quote_amount, fee_rate);

        if remaining[f.ask_index] < ask_net_out || remaining[f.bid_index] < bid_net_out {
            continue;
        }
        let ask_left = remaining[f.ask_index] - ask_net_out;
        let bid_left = remaining[f.bid_index] - bid_net_out;

        // Residual subsidies must come from process free capacity when needed.
        let residual_need = (if ask_left > 0 {
            input.min_cell_capacity
        } else {
            0
        }) + (if bid_left > 0 {
            input.min_cell_capacity
        } else {
            0
        });
        if residual_need > 0 && process_free < residual_need {
            // Skip this partial fill; leave both Intentions live.
            continue;
        }

        let ask_is_ckb = ask.current_asset == CKB_TYPE_HASH;
        let bid_is_ckb = bid.current_asset == CKB_TYPE_HASH;

        // xUDT fee cell: skip fee (not the fill) if process cannot cover new cell.
        let mut skip_ask_xudt_fee = false;
        let mut skip_bid_xudt_fee = false;
        if !ask_is_ckb && ask_fee > 0 {
            if process_free < input.min_cell_capacity.saturating_add(residual_need) {
                skip_ask_xudt_fee = true;
            }
        }
        if !bid_is_ckb && bid_fee > 0 {
            let extra = if skip_ask_xudt_fee {
                0
            } else if !ask_is_ckb && ask_fee > 0 {
                input.min_cell_capacity
            } else {
                0
            };
            if process_free < input.min_cell_capacity.saturating_add(residual_need).saturating_add(extra)
            {
                skip_bid_xudt_fee = true;
            }
        }

        // Commit fill
        remaining[f.ask_index] = ask_left;
        remaining[f.bid_index] = bid_left;
        spent_orig[f.ask_index] = true;
        spent_orig[f.bid_index] = true;
        spend.push(f.ask_index);
        spend.push(f.bid_index);

        if ask_is_ckb {
            ckb_fee_total = ckb_fee_total.saturating_add(ask_fee);
        } else if ask_fee > 0 && !skip_ask_xudt_fee {
            xudt_fees.push((ask.current_asset, ask_fee));
            process_free = process_free.saturating_sub(input.min_cell_capacity);
            process_cap = process_cap.saturating_sub(input.min_cell_capacity);
            outputs.push(SettlementOutput::XudtFee {
                amount_min: ask_fee,
                asset: ask.current_asset,
                capacity: input.min_cell_capacity,
                type_script: ask.type_script.clone(),
            });
        }
        if bid_is_ckb {
            ckb_fee_total = ckb_fee_total.saturating_add(bid_fee);
        } else if bid_fee > 0 && !skip_bid_xudt_fee {
            xudt_fees.push((bid.current_asset, bid_fee));
            process_free = process_free.saturating_sub(input.min_cell_capacity);
            process_cap = process_cap.saturating_sub(input.min_cell_capacity);
            outputs.push(SettlementOutput::XudtFee {
                amount_min: bid_fee,
                asset: bid.current_asset,
                capacity: input.min_cell_capacity,
                type_script: bid.type_script.clone(),
            });
        }

        // Ask receives quote (from bid's asset); bid receives base (from ask's asset).
        let quote_type = bid.type_script.clone();
        let base_type = ask.type_script.clone();
        outputs.push(SettlementOutput::Payment {
            to_index: f.ask_index,
            user_lock: ask.user_lock.clone(),
            asset: pair.quote,
            amount_min: quote_to_ask,
            capacity: if pair.quote == CKB_TYPE_HASH {
                // CKB payment: capacity carries the amount (plus occupied).
                u64::try_from(quote_to_ask.min(u128::from(u64::MAX))).unwrap_or(u64::MAX)
                    .saturating_add(input.min_cell_capacity)
            } else {
                input.min_cell_capacity
            },
            type_script: if pair.quote == CKB_TYPE_HASH {
                None
            } else {
                quote_type
            },
        });
        outputs.push(SettlementOutput::Payment {
            to_index: f.bid_index,
            user_lock: bid.user_lock.clone(),
            asset: pair.base,
            amount_min: base_to_bid,
            capacity: if pair.base == CKB_TYPE_HASH {
                u64::try_from(base_to_bid.min(u128::from(u64::MAX))).unwrap_or(u64::MAX)
                    .saturating_add(input.min_cell_capacity)
            } else {
                input.min_cell_capacity
            },
            type_script: if pair.base == CKB_TYPE_HASH {
                None
            } else {
                base_type
            },
        });

        for (idx, left, fill_seq, order_time) in [
            (f.ask_index, ask_left, f.ask_residual_seq, f.ask_order_time),
            (f.bid_index, bid_left, f.bid_residual_seq, f.bid_order_time),
        ] {
            if left == 0 {
                continue;
            }
            let order = &input.orders[idx];
            let mut payload = order.payload.clone();
            payload.residual_seq = fill_seq;
            payload.order_time = order_time;
            let payload_bytes = encode_payload_v0(&payload).ok()?;

            // Capacity for residual:
            // - CKB residual: leftover free amount + occupied
            // - xUDT-sell-CKB residual: capacity from process (excess CKB → state)
            // - other xUDT residual: prefer original capacity, subsidy from process
            let mut res_cap = input.min_cell_capacity;
            if order.current_asset == CKB_TYPE_HASH {
                let left_u64 =
                    u64::try_from(left.min(u128::from(u64::MAX))).unwrap_or(u64::MAX);
                res_cap = left_u64.saturating_add(order.occupied_capacity.max(input.min_cell_capacity));
            } else if crate::price::type_hash_of_target(&order.payload.target) == CKB_TYPE_HASH {
                // xUDT seller receiving CKB: excess CKB into state; residual from state.
                if process_free < input.min_cell_capacity {
                    // Cannot fund — should have been skipped above.
                    return None;
                }
                process_free -= input.min_cell_capacity;
                process_cap -= input.min_cell_capacity;
                // Excess from original intention capacity into state.
                if order.capacity > order.occupied_capacity {
                    let excess = order.capacity - order.occupied_capacity;
                    process_cap = process_cap.saturating_add(excess);
                    process_free = process_free.saturating_add(excess);
                }
                res_cap = input.min_cell_capacity;
            } else {
                // xUDT residual: reuse capacity when possible.
                res_cap = order.capacity.max(input.min_cell_capacity);
                if res_cap > order.capacity {
                    let need = res_cap - order.capacity;
                    if process_free < need {
                        return None;
                    }
                    process_free -= need;
                    process_cap -= need;
                }
            }

            outputs.push(SettlementOutput::Residual {
                residual_seq: fill_seq,
                order_time,
                amount_min: left,
                asset: order.current_asset,
                capacity: res_cap,
                payload: payload_bytes,
                from_index: idx,
            });
        }

        plan.fills.push(f.clone());
    }

    if plan.fills.is_empty() {
        return None;
    }

    let ckb_fee_u64 = u64::try_from(ckb_fee_total.min(u128::from(u64::MAX))).unwrap_or(u64::MAX);
    process_cap = process_cap.saturating_add(ckb_fee_u64);

    outputs.insert(
        0,
        SettlementOutput::ProcessRecreate {
            capacity: process_cap,
        },
    );

    plan.spend_indices = spend;
    plan.outputs = outputs;
    plan.ckb_fee_to_state = ckb_fee_total;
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
            xudt_fee_lock: Script {
                code_hash: [1; 32],
                hash_type: 1,
                args: alloc::vec![],
            },
            pairs: alloc::vec![TradingPair {
                base: CKB_TYPE_HASH,
                quote: [0xDD; 32],
            }],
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
        OpenOrder {
            index: feed as usize,
            payload: PayloadV0 {
                version: 0,
                target,
                price,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: time,
            },
            current_asset: current,
            amount_min: amount,
            confirmation_block_number: time,
            feed_seq: feed,
            lock_args: alloc::vec![feed as u8],
            user_lock: Script {
                code_hash: [0xAA; 32],
                hash_type: 1,
                args: alloc::vec![feed as u8],
            },
            capacity: 200_0000_0000,
            type_script: if sell_base {
                None
            } else {
                Some(alloc::vec![0xDD])
            },
            occupied_capacity: 146_0000_0000,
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
            process_capacity: 10_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
            min_cell_capacity: 146_0000_0000,
        };
        let plan = plan_settlement(&input).expect("plan");
        assert_eq!(plan.fills.len(), 1);
        assert!(plan.ckb_fee_to_state > 0 || !plan.xudt_fees.is_empty());
        assert!(matches!(
            plan.outputs.first(),
            Some(SettlementOutput::ProcessRecreate { .. })
        ));
        let payments: Vec<_> = plan
            .outputs
            .iter()
            .filter(|o| matches!(o, SettlementOutput::Payment { .. }))
            .collect();
        assert_eq!(payments.len(), 2);
        for p in payments {
            if let SettlementOutput::Payment { user_lock, .. } = p {
                assert_eq!(user_lock.code_hash, [0xAA; 32]);
            }
        }
    }

    #[test]
    fn none_when_no_cross() {
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![
                order(true, 5 * PRICE_SCALE, 100_000_000, 10, 0),
                order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
            ],
            process_capacity: 10_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
            min_cell_capacity: 146_0000_0000,
        };
        assert!(plan_settlement(&input).is_none());
    }

    #[test]
    fn identical_lock_spent_once() {
        let mut a = order(true, PRICE_SCALE, 100_000_000, 10, 0);
        let mut a2 = order(true, PRICE_SCALE, 100_000_000, 10, 2);
        a.lock_args = alloc::vec![0x11, 0x22];
        a2.lock_args = alloc::vec![0x11, 0x22]; // identical lock
        let b = order(false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1);
        let input = SettleInput {
            state: state(),
            orders: alloc::vec![a, b, a2],
            process_capacity: 10_000_0000_0000,
            process_occupied: 200_0000_0000,
            miner_fee: 1000,
            min_cell_capacity: 146_0000_0000,
        };
        let plan = plan_settlement(&input).expect("plan");
        assert!(!plan.spend_indices.contains(&2));
        assert!(plan.spend_indices.contains(&0));
        assert!(plan.spend_indices.contains(&1));
    }
}
