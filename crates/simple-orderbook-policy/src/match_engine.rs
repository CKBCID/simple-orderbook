//! Price-time matching within one fed Intention window.

use alloc::vec::Vec;

use crate::payload::PayloadV0;
use crate::price::{
    base_min_for_quote_min, decimals_of_live_asset, net_after_fee, price_within_slippage,
    quote_min_for_base_min, type_hash_of_target, CKB_TYPE_HASH,
};
use crate::state::{find_pair, OrderbookState, TradingPair};

/// Side relative to the pair's base asset.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MatchSide {
    /// Selling base for quote (ask).
    SellBase,
    /// Buying base with quote (bid).
    BuyBase,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MatchError {
    InvalidPayload,
    UnsupportedPair,
    SameAsset,
    ZeroAmount,
}

/// One live Intention prepared for matching.
#[derive(Clone, Debug)]
pub struct OpenOrder {
    pub index: usize,
    pub payload: PayloadV0,
    /// Type hash of the asset locked in the Intention (CKB = zeros).
    pub current_asset: [u8; 32],
    /// Spendable amount in min units (CKB free capacity or xUDT amount).
    pub amount_min: u128,
    pub confirmation_block_number: u64,
    /// Feed order within this round (lower = earlier fed).
    pub feed_seq: u32,
    /// Full CID Intention lock args (identity + residual rebuild template).
    pub lock_args: Vec<u8>,
    /// User lock from CID entry (payment destination).
    pub user_lock: cid_protocol::Script,
    /// Live cell capacity (shannons).
    pub capacity: u64,
    /// Packed type script bytes when the Intention locks xUDT; None for CKB.
    pub type_script: Option<Vec<u8>>,
    /// Occupied capacity of the live Intention cell.
    pub occupied_capacity: u64,
}

impl OpenOrder {
    pub fn effective_time(&self) -> u64 {
        effective_order_time(self.payload.order_time, self.confirmation_block_number)
    }

    pub fn side_on(&self, pair: &TradingPair) -> Result<MatchSide, MatchError> {
        let target = type_hash_of_target(&self.payload.target);
        if self.current_asset == target {
            return Err(MatchError::SameAsset);
        }
        if self.current_asset == pair.base && target == pair.quote {
            Ok(MatchSide::SellBase)
        } else if self.current_asset == pair.quote && target == pair.base {
            Ok(MatchSide::BuyBase)
        } else {
            Err(MatchError::UnsupportedPair)
        }
    }
}

fn decimals_for_pair_asset(orders: &[OpenOrder], type_hash: &[u8; 32]) -> Option<u32> {
    if let Some(decimals) = crate::price::decimals_of(type_hash) {
        return Some(decimals);
    }
    orders.iter().find_map(|order| {
        if &order.current_asset == type_hash {
            decimals_of_live_asset(type_hash, order.type_script.as_deref())
        } else {
            None
        }
    })
}

pub fn effective_order_time(order_time: u64, confirmation_block_number: u64) -> u64 {
    if order_time == 0 {
        confirmation_block_number
    } else {
        order_time
    }
}

/// Ask `a` is strictly better than ask `b`: lower price, then earlier time.
pub fn ask_strictly_better(a: &OpenOrder, b: &OpenOrder) -> bool {
    if a.payload.price != b.payload.price {
        a.payload.price < b.payload.price
    } else {
        a.effective_time() < b.effective_time()
    }
}

/// Bid `a` is strictly better than bid `b`: higher price, then earlier time.
pub fn bid_strictly_better(a: &OpenOrder, b: &OpenOrder) -> bool {
    if a.payload.price != b.payload.price {
        a.payload.price > b.payload.price
    } else {
        a.effective_time() < b.effective_time()
    }
}

/// Fee policy for one transaction: rate plus, per xUDT asset, whether the
/// state cell can fund a fee cell (grill: otherwise the fee is not collected).
#[derive(Clone, Debug)]
pub struct FeePolicy {
    pub rate_permille: u8,
    pub xudt_collectable: Vec<([u8; 32], bool)>,
}

impl FeePolicy {
    /// CKB fees always go into the state cell; xUDT fees need a funded cell.
    pub fn collects(&self, asset: &[u8; 32]) -> bool {
        if *asset == CKB_TYPE_HASH {
            return true;
        }
        self.xudt_collectable
            .iter()
            .find(|(a, _)| a == asset)
            .map(|(_, c)| *c)
            .unwrap_or(false)
    }
}

/// (ask, bid) pairs that must not fill, and everything that would make a
/// worse order trade against a counterparty a blocked better order could
/// have used (price-time priority inside the fed window).
#[derive(Clone, Debug, Default)]
pub struct Blocked {
    pub pairs: Vec<(usize, usize)>,
}

impl Blocked {
    pub fn contains(&self, ask: usize, bid: usize) -> bool {
        self.pairs.iter().any(|p| *p == (ask, bid))
    }

    /// True when `(ask, bid)` would let a worse order trade against a
    /// counterparty a blocked better order could still have used. A blocked
    /// order that has since been filled out (`remaining == 0`) no longer
    /// blocks anything: it will not carry a residual.
    pub fn blocks(
        &self,
        orders: &[OpenOrder],
        remaining: &[(usize, u128)],
        ask: usize,
        bid: usize,
    ) -> bool {
        self.pairs.iter().any(|&(sa, sb)| {
            (remaining[sa].1 > 0
                && ask_strictly_better(&orders[sa], &orders[ask])
                && orders[bid].payload.price >= orders[sa].payload.price)
                || (remaining[sb].1 > 0
                    && bid_strictly_better(&orders[sb], &orders[bid])
                    && orders[ask].payload.price <= orders[sb].payload.price)
        })
    }
}

/// One fill between two orders at a trade price.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MatchFill {
    pub ask_index: usize,
    pub bid_index: usize,
    /// Trade price (display fixed-point) = earlier order's limit.
    pub trade_price: u128,
    /// Base amount exchanged (min units), before fees.
    pub base_amount: u128,
    /// Quote amount exchanged (min units), before fees. Includes rounding remainder to counterparty.
    pub quote_amount: u128,
    pub ask_residual_seq: u64,
    pub bid_residual_seq: u64,
    /// Effective order time to stamp on residuals.
    pub ask_order_time: u64,
    pub bid_order_time: u64,
}

/// Result of matching one window.
#[derive(Clone, Debug, Default)]
pub struct MatchPlan {
    pub fills: Vec<MatchFill>,
}

/// Match asks and bids inside `orders` for pairs listed in `state`.
///
/// Price-time priority only among fed Intentions. Trade price = earlier order's
/// limit; equal time -> earlier `feed_seq`. Slippage judged on net after fees
/// (gross when the fee is not collected). Zero delivery after floor -> bump to
/// >= 1 min unit or skip. Pairs in `blocked` and their dependents never fill.
pub fn match_window(
    state: &OrderbookState,
    orders: &[OpenOrder],
    fees: &FeePolicy,
    blocked: &Blocked,
) -> MatchPlan {
    let fee = fees.rate_permille;
    let mut remaining: Vec<(usize, u128)> = orders
        .iter()
        .enumerate()
        .map(|(i, o)| (i, o.amount_min))
        .collect();
    let mut plan = MatchPlan::default();

    let mut asks: Vec<usize> = Vec::new();
    let mut bids: Vec<usize> = Vec::new();
    let mut pair_of: Vec<Option<usize>> = alloc::vec![None; orders.len()];

    for (i, order) in orders.iter().enumerate() {
        if order.amount_min == 0 || order.payload.price == 0 {
            continue;
        }
        let target = type_hash_of_target(&order.payload.target);
        let Some(pair) = find_pair(state, &order.current_asset, &target) else {
            continue;
        };
        let pair_idx = state.pairs.iter().position(|p| p == pair).unwrap();
        let Ok(side) = order.side_on(pair) else {
            continue;
        };
        pair_of[i] = Some(pair_idx);
        match side {
            MatchSide::SellBase => asks.push(i),
            MatchSide::BuyBase => bids.push(i),
        }
    }

    // Asks: lower price first, then earlier time, then earlier feed.
    asks.sort_by(|&a, &b| {
        let oa = &orders[a];
        let ob = &orders[b];
        oa.payload
            .price
            .cmp(&ob.payload.price)
            .then(oa.effective_time().cmp(&ob.effective_time()))
            .then(oa.feed_seq.cmp(&ob.feed_seq))
    });
    // Bids: higher price first, then earlier time, then earlier feed.
    bids.sort_by(|&a, &b| {
        let oa = &orders[a];
        let ob = &orders[b];
        ob.payload
            .price
            .cmp(&oa.payload.price)
            .then(oa.effective_time().cmp(&ob.effective_time()))
            .then(oa.feed_seq.cmp(&ob.feed_seq))
    });

    for &ai in &asks {
        let ask_pair = match pair_of[ai] {
            Some(p) => p,
            None => continue,
        };
        for &bi in &bids {
            if pair_of[bi] != Some(ask_pair) {
                continue;
            }
            if blocked.contains(ai, bi) || blocked.blocks(orders, &remaining, ai, bi) {
                continue;
            }
            let ask_rem = remaining[ai].1;
            let bid_rem = remaining[bi].1;
            if ask_rem == 0 || bid_rem == 0 {
                continue;
            }
            let ask = &orders[ai];
            let bid = &orders[bi];
            let pair = &state.pairs[ask_pair];
            let Some(b_dec) = decimals_for_pair_asset(orders, &pair.base) else {
                continue;
            };
            let Some(q_dec) = decimals_for_pair_asset(orders, &pair.quote) else {
                continue;
            };

            // Cross if bid.price >= ask.price.
            if bid.payload.price < ask.payload.price {
                continue;
            }

            // Trade price = earlier order's limit; equal time -> earlier feed_seq.
            let trade_price = {
                let at = ask.effective_time();
                let bt = bid.effective_time();
                if at < bt || (at == bt && ask.feed_seq <= bid.feed_seq) {
                    ask.payload.price
                } else {
                    bid.payload.price
                }
            };

            let base_for_bid = match base_min_for_quote_min(bid_rem, trade_price, b_dec, q_dec) {
                Some(b) => b,
                None => continue,
            };

            let mut base_amt = ask_rem.min(base_for_bid);
            let mut quote_amt = match quote_min_for_base_min(base_amt, trade_price, b_dec, q_dec) {
                Some(q) => q,
                None => continue,
            };
            if quote_amt > bid_rem {
                // Shrink base to what the bid can pay.
                base_amt = match base_min_for_quote_min(bid_rem, trade_price, b_dec, q_dec) {
                    Some(b) => b,
                    None => continue,
                };
                quote_amt = match quote_min_for_base_min(base_amt, trade_price, b_dec, q_dec) {
                    Some(q) => q,
                    None => continue,
                };
            }

            // Rounding dust (grill): leftover current asset that cannot buy one
            // more target min unit goes to the counterparty. When the bid is the
            // binding limit, any unused bid quote is delivered to the ask.
            let next_needs =
                quote_min_for_base_min(base_amt.saturating_add(1), trade_price, b_dec, q_dec);
            let bid_binding = base_amt > 0 && next_needs.map(|q| q > bid_rem).unwrap_or(true);
            if bid_binding && quote_amt < bid_rem {
                quote_amt = bid_rem;
            }

            // Zero-delivery bump: both sides must deliver >= 1 min unit.
            if base_amt == 0 || quote_amt == 0 {
                let bumped_base = base_amt.max(1);
                let bumped_quote =
                    match quote_min_for_base_min(bumped_base, trade_price, b_dec, q_dec) {
                        Some(q) => q.max(1),
                        None => continue,
                    };
                if bumped_base > ask_rem || bumped_quote > bid_rem {
                    continue;
                }
                base_amt = bumped_base;
                quote_amt = bumped_quote;
            }

            // Slippage on net after fees; gross when that side's fee is not collected.
            let ask_fee_collected = fees.collects(&ask.current_asset);
            let bid_fee_collected = fees.collects(&bid.current_asset);

            let ask_expected_gross =
                match quote_min_for_base_min(base_amt, ask.payload.price, b_dec, q_dec) {
                    Some(q) => q,
                    None => continue,
                };
            // Grill 3.18: judge slippage on post-fee net receipt against the
            // order's limit-price expectation (do not deduct fee from expected).
            let ask_actual = if bid_fee_collected {
                net_after_fee(quote_amt, fee)
            } else {
                quote_amt
            };
            if !price_within_slippage(ask_expected_gross, ask_actual, ask.payload.slippage_bps) {
                continue;
            }

            let bid_expected_gross =
                match base_min_for_quote_min(quote_amt, bid.payload.price, b_dec, q_dec) {
                    Some(b) => b,
                    None => continue,
                };
            let bid_actual = if ask_fee_collected {
                net_after_fee(base_amt, fee)
            } else {
                base_amt
            };
            if !price_within_slippage(bid_expected_gross, bid_actual, bid.payload.slippage_bps) {
                continue;
            }

            remaining[ai].1 -= base_amt;
            remaining[bi].1 -= quote_amt;
            plan.fills.push(MatchFill {
                ask_index: ai,
                bid_index: bi,
                trade_price,
                base_amount: base_amt,
                quote_amount: quote_amt,
                ask_residual_seq: ask.payload.residual_seq.saturating_add(1),
                bid_residual_seq: bid.payload.residual_seq.saturating_add(1),
                ask_order_time: ask.effective_time(),
                bid_order_time: bid.effective_time(),
            });
        }
    }

    plan
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::payload::{PayloadV0, TargetAsset};
    use crate::price::PRICE_SCALE;
    use crate::state::TradingPair;
    use cid_protocol::Script;

    fn state_ckb_xudt() -> OrderbookState {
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

    fn fees_collecting() -> FeePolicy {
        FeePolicy {
            rate_permille: 3,
            xudt_collectable: alloc::vec![([0xDD; 32], true)],
        }
    }

    fn packed_data1_xudt() -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(&85u32.to_le_bytes());
        v.extend_from_slice(&16u32.to_le_bytes());
        v.extend_from_slice(&48u32.to_le_bytes());
        v.extend_from_slice(&49u32.to_le_bytes());
        v.extend_from_slice(&cid_protocol::XUDT_CODE_HASH);
        v.push(cid_protocol::SCRIPT_HASH_TYPE_DATA1);
        v.extend_from_slice(&32u32.to_le_bytes());
        v.extend_from_slice(&[0x22; 32]);
        v
    }

    fn order(
        index: usize,
        side_sell_base: bool,
        price: u128,
        amount: u128,
        time: u64,
        feed: u32,
    ) -> OpenOrder {
        let xudt = [0xDD; 32];
        let (current, target, amt) = if side_sell_base {
            (CKB_TYPE_HASH, TargetAsset::Xudt(xudt), amount)
        } else {
            (xudt, TargetAsset::Ckb, amount)
        };
        OpenOrder {
            index,
            payload: PayloadV0 {
                version: 0,
                target,
                price,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: time,
            },
            current_asset: current,
            amount_min: amt,
            confirmation_block_number: time,
            feed_seq: feed,
            lock_args: alloc::vec![],
            user_lock: Script {
                code_hash: [0u8; 32],
                hash_type: 1,
                args: alloc::vec![],
            },
            capacity: 0,
            type_script: if side_sell_base {
                None
            } else {
                Some(packed_data1_xudt())
            },
            occupied_capacity: 0,
        }
    }

    #[test]
    fn matches_crossing_orders_at_earlier_price() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, 2 * PRICE_SCALE, 100_000_000, 10, 0),
            order(1, false, 3 * PRICE_SCALE, 2_000_000_000_000_000_000, 20, 1),
        ];
        let plan = match_window(&st, &orders, &fees_collecting(), &Blocked::default());
        assert_eq!(plan.fills.len(), 1);
        let f = &plan.fills[0];
        assert_eq!(f.trade_price, 2 * PRICE_SCALE);
        assert_eq!(f.base_amount, 100_000_000);
        assert_eq!(f.quote_amount, 2_000_000_000_000_000_000);
        assert_eq!(f.ask_order_time, 10);
        assert_eq!(f.bid_order_time, 20);
    }

    #[test]
    fn equal_time_uses_feed_seq_for_price() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, 2 * PRICE_SCALE, 100_000_000, 10, 1),
            order(1, false, 3 * PRICE_SCALE, 3_000_000_000_000_000_000, 10, 0),
        ];
        let plan = match_window(&st, &orders, &fees_collecting(), &Blocked::default());
        assert_eq!(plan.fills.len(), 1);
        assert_eq!(plan.fills[0].trade_price, 3 * PRICE_SCALE);
    }

    #[test]
    fn non_crossing_no_fill() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, 5 * PRICE_SCALE, 100_000_000, 10, 0),
            order(1, false, 2 * PRICE_SCALE, 2_000_000_000_000_000_000, 10, 1),
        ];
        assert!(
            match_window(&st, &orders, &fees_collecting(), &Blocked::default())
                .fills
                .is_empty()
        );
    }

    #[test]
    fn settlement_reconciles_fees_and_residuals() {
        use crate::price::apply_fee_permille;
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, PRICE_SCALE, 200_000_000, 5, 0),
            order(1, false, PRICE_SCALE, 1_000_000_000_000_000_000, 6, 1),
        ];
        let plan = match_window(&st, &orders, &fees_collecting(), &Blocked::default());
        assert_eq!(plan.fills.len(), 1);
        let f = &plan.fills[0];
        assert_eq!(f.base_amount, 100_000_000);
        assert_eq!(f.quote_amount, 1_000_000_000_000_000_000);
        assert_eq!(apply_fee_permille(f.base_amount, 3), 300_000);
        assert_eq!(apply_fee_permille(f.quote_amount, 3), 3_000_000_000_000_000);
        assert_eq!(f.ask_residual_seq, 1);
        assert_eq!(f.bid_residual_seq, 1);
        assert_eq!(f.ask_order_time, 5);
        assert_eq!(orders[0].amount_min - f.base_amount, 100_000_000);
    }

    #[test]
    fn multi_counterparty_ask_fills_two_bids() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, PRICE_SCALE, 200_000_000, 10, 0),
            order(1, false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
            order(2, false, PRICE_SCALE, 1_000_000_000_000_000_000, 30, 2),
        ];
        let plan = match_window(&st, &orders, &fees_collecting(), &Blocked::default());
        assert!(plan.fills.len() >= 2, "fills={}", plan.fills.len());
        assert!(plan.fills.iter().all(|f| f.ask_residual_seq == 1));
    }

    #[test]
    fn blocked_pair_also_blocks_worse_order_with_same_counterparty() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, 2 * PRICE_SCALE, 100_000_000, 10, 0), // better ask
            order(1, true, 3 * PRICE_SCALE, 100_000_000, 20, 1), // worse ask
            order(2, false, 4 * PRICE_SCALE, 5_000_000_000_000_000_000, 30, 2),
        ];
        let open = match_window(&st, &orders, &fees_collecting(), &Blocked::default());
        assert_eq!(open.fills.len(), 2);

        let mut blocked = Blocked::default();
        blocked.pairs.push((0, 2));
        let plan = match_window(&st, &orders, &fees_collecting(), &blocked);
        assert!(
            plan.fills.is_empty(),
            "worse ask must not fill against a counterparty the better ask could have used"
        );
    }

    #[test]
    fn blocked_pair_stops_blocking_once_better_order_is_filled_out() {
        let st = state_ckb_xudt();
        let orders = alloc::vec![
            order(0, true, 2 * PRICE_SCALE, 100_000_000, 10, 0), // better ask
            order(1, true, 3 * PRICE_SCALE, 100_000_000, 20, 1), // worse ask
            order(2, false, 4 * PRICE_SCALE, 5_000_000_000_000_000_000, 30, 2),
            order(3, false, 5 * PRICE_SCALE, 2_000_000_000_000_000_000, 40, 3), // fills ask 0 out
        ];
        let mut blocked = Blocked::default();
        blocked.pairs.push((0, 2));
        let plan = match_window(&st, &orders, &fees_collecting(), &blocked);
        let pairs: Vec<(usize, usize)> = plan
            .fills
            .iter()
            .map(|f| (f.ask_index, f.bid_index))
            .collect();
        assert_eq!(pairs, alloc::vec![(0, 3), (1, 2)]);
    }

    #[test]
    fn unsupported_pair_never_fills() {
        let mut st = state_ckb_xudt();
        st.pairs.clear();
        let orders = alloc::vec![
            order(0, true, PRICE_SCALE, 100_000_000, 10, 0),
            order(1, false, PRICE_SCALE, 1_000_000_000_000_000_000, 20, 1),
        ];
        assert!(
            match_window(&st, &orders, &fees_collecting(), &Blocked::default())
                .fills
                .is_empty()
        );
    }

    #[test]
    fn dusty_bid_cannot_fill_and_better_bid_is_unaffected() {
        let st = state_ckb_xudt();
        // 1 xUDT min unit cannot buy 1 shannon at price 1.0.
        let orders = alloc::vec![
            order(0, true, PRICE_SCALE, 100_000_000, 10, 0),
            order(1, false, PRICE_SCALE, 1, 20, 1),
        ];
        assert!(
            match_window(&st, &orders, &fees_collecting(), &Blocked::default())
                .fills
                .is_empty()
        );
    }

    #[test]
    fn net_slippage_deducts_fee_from_actual_not_expected() {
        let st = state_ckb_xudt(); // 3‰ fee = 30 bps
        let fees = fees_collecting();

        // At equal price (1.0) with 3‰ fee: net receipt is 99.7% of limit-price
        // gross expectation (30 bps worse). slippage_bps = 0 must reject; 30 bps allows.
        let mut ask = order(0, true, PRICE_SCALE, 100_000_000, 100, 0);
        let mut bid = order(1, false, PRICE_SCALE, 1_000_000_000_000_000_000, 101, 1);
        ask.payload.slippage_bps = 0;
        bid.payload.slippage_bps = 0;
        let rejected = match_window(&st, &[ask.clone(), bid.clone()], &fees, &Blocked::default());
        assert!(rejected.fills.is_empty());

        ask.payload.slippage_bps = 30;
        bid.payload.slippage_bps = 30;
        let accepted = match_window(&st, &[ask, bid], &fees, &Blocked::default());
        assert_eq!(accepted.fills.len(), 1);
    }

    #[test]
    fn zero_delivery_bumps_base_from_zero_to_one() {
        // Pair where both sides are xUDT (18 decimals) so 1:1 min units.
        // Price = 1.5 (1.5 * PRICE_SCALE): bid_rem = 1 quote min unit floors
        // base_min_for_quote_min(1, 1.5) to 0, while quote_min_for_base_min(1, 1.5) = 1.
        // §3.19 bumps base from 0 to 1 min unit; both sides afford (1, 1).
        let xudt_a = [0xBB; 32];
        let xudt_b = [0xCC; 32];
        let st = OrderbookState {
            timeout_blocks: 25,
            xudt_fee_lock: cid_protocol::Script::default(),
            pairs: alloc::vec![crate::TradingPair {
                base: xudt_a,
                quote: xudt_b,
            }],
            fee_rate_permille: 0,
        };
        let fees = FeePolicy {
            rate_permille: 0,
            xudt_collectable: alloc::vec![],
        };
        let mut ask = order(0, true, 150_000_000, 10, 100, 0);
        ask.current_asset = xudt_a;
        ask.payload.target = crate::TargetAsset::Xudt(xudt_b);
        ask.payload.slippage_bps = 10_000;
        ask.type_script = Some(packed_data1_xudt());

        let mut bid = order(1, false, 150_000_000, 1, 101, 1);
        bid.current_asset = xudt_b;
        bid.payload.target = crate::TargetAsset::Xudt(xudt_a);
        bid.payload.slippage_bps = 10_000;

        let plan = match_window(&st, &[ask, bid], &fees, &Blocked::default());
        assert_eq!(plan.fills.len(), 1);
        assert_eq!(plan.fills[0].base_amount, 1);
        assert_eq!(plan.fills[0].quote_amount, 1);
    }
}
