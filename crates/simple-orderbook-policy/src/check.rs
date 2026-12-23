//! Host-testable settlement check used by on-chain Verify.
//!
//! Verify gathers the transaction into a [`SettlementView`], re-runs the same
//! deterministic planner on the spent Intentions (in input order) and requires
//! every output to match exactly. One comparison then covers price-time
//! priority, slippage, fee handling, residual order time and the whole
//! capacity accounting (grill sections 3-5).

use alloc::vec::Vec;
use cid_protocol::Script as CidScript;

use crate::match_engine::OpenOrder;
use crate::payload::PayloadV0;
use crate::price::CKB_TYPE_HASH;
use crate::settle::{
    plan_settlement, SettleInput, SettlementOutput, SETTLE_MAX_ORDERS, XUDT_DATA_LEN,
};
use crate::state::OrderbookState;
use crate::{fee_from_tx_molecule_len, max_allowed_fee};

/// One spent Intention as seen on chain.
#[derive(Clone, Debug)]
pub struct ViewOrder {
    /// Full CID Intention lock args.
    pub lock_args: Vec<u8>,
    pub lock_code_hash: [u8; 32],
    pub lock_hash_type: u8,
    pub user_lock: CidScript,
    pub payload: PayloadV0,
    /// Type hash of the locked asset (CKB = zeros).
    pub current_asset: [u8; 32],
    pub capacity: u64,
    pub occupied: u64,
    /// Locked amount in min units (free CKB or xUDT amount).
    pub amount_min: u128,
    /// Block height that confirmed this Intention (used when order_time == 0).
    pub confirm_height: u64,
    /// Packed type script of the locked xUDT, if any.
    pub type_script: Option<Vec<u8>>,
}

/// One transaction output other than the Process state recreate.
#[derive(Clone, Debug)]
pub struct ViewOutput {
    pub lock: CidScript,
    pub capacity: u64,
    pub occupied: u64,
    /// Type hash of the cell's asset (CKB = zeros).
    pub asset: [u8; 32],
    /// Free CKB or xUDT amount.
    pub amount_min: u128,
    pub data_len: usize,
}

#[derive(Clone, Debug)]
pub struct SettlementView {
    pub state: OrderbookState,
    pub state_in: u64,
    pub state_occupied: u64,
    /// Capacity of the Process state recreate output.
    pub state_out: u64,
    pub total_in: u64,
    pub total_out: u64,
    pub tx_molecule_len: u64,
    /// Spent Intentions in transaction input order (= feed order).
    pub orders: Vec<ViewOrder>,
    pub outputs: Vec<ViewOutput>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CheckError {
    TooFewOrders,
    TooManyOrders,
    DuplicateLock,
    /// No canonical settlement exists for these inputs.
    NoPlan,
    /// A spent Intention is not part of the canonical settlement.
    UnspendableInput,
    /// Process state recreate capacity differs from the canonical plan.
    StateCapacity,
    /// Transaction fee differs from the fee the state cell must pay.
    TxFee,
    OutputCount,
    OutputMismatch,
}

fn data_len_of(asset: &[u8; 32]) -> usize {
    if *asset == CKB_TYPE_HASH {
        0
    } else {
        XUDT_DATA_LEN
    }
}

/// The transaction must be exactly the canonical settlement for its inputs.
pub fn check_settlement(view: &SettlementView) -> Result<(), CheckError> {
    let n = view.orders.len();
    if n < 2 {
        return Err(CheckError::TooFewOrders);
    }
    if n > SETTLE_MAX_ORDERS {
        return Err(CheckError::TooManyOrders);
    }
    for i in 0..n {
        for j in (i + 1)..n {
            if view.orders[i].lock_args == view.orders[j].lock_args {
                return Err(CheckError::DuplicateLock);
            }
        }
    }

    // The state cell funds the miner fee (grill 4.1). Plan with the fee the
    // transaction actually pays, so a host that merged cell deps / witnesses
    // and topped the state debit up to the final fee still verifies; the fee
    // may never be below what the transaction size requires.
    let required_fee = fee_from_tx_molecule_len(view.tx_molecule_len);
    let max_fee = max_allowed_fee(required_fee);
    let miner_fee = view
        .total_in
        .checked_sub(view.total_out)
        .ok_or(CheckError::TxFee)?;
    if miner_fee < required_fee || miner_fee > max_fee {
        return Err(CheckError::TxFee);
    }
    let orders: Vec<OpenOrder> = view
        .orders
        .iter()
        .enumerate()
        .map(|(i, o)| OpenOrder {
            index: i,
            payload: o.payload.clone(),
            current_asset: o.current_asset,
            amount_min: o.amount_min,
            confirmation_block_number: o.confirm_height,
            feed_seq: i as u32,
            lock_args: o.lock_args.clone(),
            user_lock: o.user_lock.clone(),
            capacity: o.capacity,
            type_script: o.type_script.clone(),
            occupied_capacity: o.occupied,
        })
        .collect();
    let plan = plan_settlement(&SettleInput {
        state: view.state.clone(),
        orders,
        process_capacity: view.state_in,
        process_occupied: view.state_occupied,
        miner_fee,
    })
    .ok_or(CheckError::NoPlan)?;

    if plan.spend_indices.len() != n {
        return Err(CheckError::UnspendableInput);
    }
    let expected_state_out = match plan.outputs.first() {
        Some(SettlementOutput::ProcessRecreate { capacity }) => *capacity,
        _ => return Err(CheckError::NoPlan),
    };
    if view.state_out != expected_state_out {
        return Err(CheckError::StateCapacity);
    }
    let expected = &plan.outputs[1..];
    if expected.len() != view.outputs.len() {
        return Err(CheckError::OutputCount);
    }
    for (e, o) in expected.iter().zip(view.outputs.iter()) {
        let (lock, asset, amount, capacity, data_len) = match e {
            SettlementOutput::Payment {
                user_lock,
                asset,
                amount_min,
                capacity,
                ..
            } => (
                user_lock.clone(),
                *asset,
                *amount_min,
                *capacity,
                data_len_of(asset),
            ),
            SettlementOutput::Residual {
                from_index,
                lock_args,
                amount_min,
                asset,
                capacity,
                ..
            } => {
                let src = &view.orders[*from_index];
                if o.lock.code_hash != src.lock_code_hash || o.lock.hash_type != src.lock_hash_type
                {
                    return Err(CheckError::OutputMismatch);
                }
                (
                    CidScript {
                        code_hash: src.lock_code_hash,
                        hash_type: src.lock_hash_type,
                        args: lock_args.clone(),
                    },
                    *asset,
                    *amount_min,
                    *capacity,
                    data_len_of(asset),
                )
            }
            SettlementOutput::XudtFee {
                amount_min,
                asset,
                capacity,
                ..
            } => (
                view.state.xudt_fee_lock.clone(),
                *asset,
                *amount_min,
                *capacity,
                XUDT_DATA_LEN,
            ),
            SettlementOutput::ProcessRecreate { .. } => return Err(CheckError::OutputMismatch),
        };
        if o.lock != lock
            || o.asset != asset
            || o.amount_min != amount
            || o.capacity != capacity
            || o.data_len != data_len
        {
            return Err(CheckError::OutputMismatch);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capacity::occupied_capacity_shannons;
    use crate::payload::encode_payload_v0;
    use crate::price::PRICE_SCALE;
    use crate::settle::testutil::*;
    use crate::settle::{type_args_len, SettlementPlan};

    const CKB: u128 = 100_000_000;
    const XUDT_UNIT: u128 = 1_000_000_000_000_000_000;

    /// Build the on-chain view of a canonical plan (what assemble emits).
    fn view_from_plan(input: &SettleInput, plan: &SettlementPlan) -> SettlementView {
        let orders = input
            .orders
            .iter()
            .map(|o| ViewOrder {
                lock_args: o.lock_args.clone(),
                lock_code_hash: INTENTION_CODE_HASH,
                lock_hash_type: INTENTION_HASH_TYPE,
                user_lock: o.user_lock.clone(),
                payload: o.payload.clone(),
                current_asset: o.current_asset,
                capacity: o.capacity,
                occupied: o.occupied_capacity,
                amount_min: o.amount_min,
                confirm_height: o.confirmation_block_number,
                type_script: o.type_script.clone(),
            })
            .collect();
        let mut outputs = Vec::new();
        let mut state_out = 0u64;
        for out in &plan.outputs {
            match out {
                SettlementOutput::ProcessRecreate { capacity } => state_out = *capacity,
                SettlementOutput::Payment {
                    user_lock,
                    asset,
                    amount_min,
                    capacity,
                    type_script,
                    ..
                } => {
                    let data_len = data_len_of(asset);
                    let occupied = if *asset == CKB_TYPE_HASH {
                        capacity - *amount_min as u64
                    } else {
                        occupied_capacity_shannons(
                            user_lock.args.len(),
                            type_args_len(type_script),
                            data_len,
                        )
                    };
                    outputs.push(ViewOutput {
                        lock: user_lock.clone(),
                        capacity: *capacity,
                        occupied,
                        asset: *asset,
                        amount_min: *amount_min,
                        data_len,
                    });
                }
                SettlementOutput::Residual {
                    from_index,
                    lock_args,
                    amount_min,
                    asset,
                    capacity,
                    ..
                } => {
                    let src = &input.orders[*from_index];
                    let data_len = data_len_of(asset);
                    let occupied = if *asset == CKB_TYPE_HASH {
                        capacity - *amount_min as u64
                    } else {
                        occupied_capacity_shannons(
                            lock_args.len(),
                            type_args_len(&src.type_script),
                            data_len,
                        )
                    };
                    outputs.push(ViewOutput {
                        lock: CidScript {
                            code_hash: INTENTION_CODE_HASH,
                            hash_type: INTENTION_HASH_TYPE,
                            args: lock_args.clone(),
                        },
                        capacity: *capacity,
                        occupied,
                        asset: *asset,
                        amount_min: *amount_min,
                        data_len,
                    });
                }
                SettlementOutput::XudtFee {
                    amount_min,
                    asset,
                    capacity,
                    type_script,
                } => {
                    outputs.push(ViewOutput {
                        lock: input.state.xudt_fee_lock.clone(),
                        capacity: *capacity,
                        occupied: occupied_capacity_shannons(
                            input.state.xudt_fee_lock.args.len(),
                            type_args_len(type_script),
                            XUDT_DATA_LEN,
                        ),
                        asset: *asset,
                        amount_min: *amount_min,
                        data_len: XUDT_DATA_LEN,
                    });
                }
            }
        }
        let total_in =
            input.process_capacity + input.orders.iter().map(|o| o.capacity).sum::<u64>();
        let total_out = state_out + outputs.iter().map(|o| o.capacity).sum::<u64>();
        SettlementView {
            state: input.state.clone(),
            state_in: input.process_capacity,
            state_occupied: input.process_occupied,
            state_out,
            total_in,
            total_out,
            tx_molecule_len: input.miner_fee.saturating_sub(4),
            orders,
            outputs,
        }
    }

    /// The same view with **real** occupied capacities.
    ///
    /// `verify.rs` derives a CKB output's amount as `capacity - occupied`, so
    /// the fabricated `occupied = capacity - amount_min` in `view_from_plan`
    /// can never expose a capacity-accounting bug in the planner.
    fn strict_view_from_plan(input: &SettleInput, plan: &SettlementPlan) -> SettlementView {
        let mut view = view_from_plan(input, plan);
        for (expected, output) in plan.outputs[1..].iter().zip(view.outputs.iter_mut()) {
            match expected {
                SettlementOutput::Payment {
                    user_lock,
                    asset,
                    type_script,
                    ..
                } => {
                    output.occupied = occupied_capacity_shannons(
                        user_lock.args.len(),
                        type_args_len(type_script),
                        data_len_of(asset),
                    );
                }
                SettlementOutput::Residual {
                    from_index,
                    lock_args,
                    asset,
                    ..
                } => {
                    output.occupied = occupied_capacity_shannons(
                        lock_args.len(),
                        type_args_len(&input.orders[*from_index].type_script),
                        data_len_of(asset),
                    );
                }
                SettlementOutput::XudtFee { .. } | SettlementOutput::ProcessRecreate { .. } => {}
            }
        }
        view
    }

    fn full_fill_view() -> SettlementView {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        view_from_plan(&input, &plan)
    }

    fn partial_view() -> SettlementView {
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 2 * CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        view_from_plan(&input, &plan)
    }

    #[test]
    fn canonical_settlement_passes() {
        assert_eq!(check_settlement(&full_fill_view()), Ok(()));
        assert_eq!(check_settlement(&partial_view()), Ok(()));
    }

    fn assert_large_xudt_payment(input: SettleInput, expected_net: u128, expected_fee: u128) {
        let plan = plan_settlement(&input).expect("large xUDT payment must settle");
        assert_eq!(plan.fills.len(), input.orders.len() - 1);
        assert_eq!(plan.xudt_fees, [(XUDT, expected_fee)]);
        assert_capacity_conserved(&input, &plan);

        let mut view = strict_view_from_plan(&input, &plan);
        assert_eq!(check_settlement(&view), Ok(()));
        let seller = &input.orders[0].user_lock;
        let mut receipts = view
            .outputs
            .iter_mut()
            .filter(|o| o.asset == XUDT && &o.lock == seller);
        let receipt = receipts.next().expect("seller xUDT receipt");
        assert!(receipts.next().is_none());
        assert!(receipt.amount_min > u128::from(u64::MAX));
        assert_eq!(receipt.amount_min, expected_net);
        assert_eq!(receipt.capacity, receipt.occupied);

        // Verify must compare all 128 bits even when the low 64 bits match.
        receipt.amount_min &= u128::from(u64::MAX);
        assert_eq!(check_settlement(&view), Err(CheckError::OutputMismatch));
    }

    #[test]
    fn large_xudt_payment_from_single_fill() {
        // 500 CKB at 1.0010 pays 500.5 xUDT gross, 498.9985 after 3 per mille.
        let price = 100_100_000;
        let input = settle_input(
            alloc::vec![
                order(true, price, 500 * CKB, 10, 0),
                order(false, price, 500_500_000_000_000_000_000, 20, 1),
            ],
            50_000_0000_0000,
        );
        assert_large_xudt_payment(
            input,
            498_998_500_000_000_000_000,
            1_501_500_000_000_000_000,
        );
    }

    #[test]
    fn large_xudt_payment_from_aggregated_fills() {
        // Both 9.97 xUDT payments fit u64 individually, but their sum does not.
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, 20 * CKB, 10, 0),
                order(false, PRICE_SCALE, 10 * XUDT_UNIT, 20, 1),
                order(false, PRICE_SCALE, 10 * XUDT_UNIT, 30, 2),
            ],
            50_000_0000_0000,
        );
        assert_large_xudt_payment(input, 19_940_000_000_000_000_000, 60_000_000_000_000_000);
    }

    #[test]
    fn ckb_residual_holds_exactly_its_remaining_amount() {
        // A large CKB ask partially filled: the freed CKB fee (360 CKB at 3‰)
        // exceeds the occupied capacity the ask still has to fund (123 CKB
        // xUDT receipt cell + 42 CKB payment cell), so the residual must be
        // exactly `occupied + left` and the surplus must reach the state cell.
        // `view_from_plan` fabricates `occupied`, so only the strict view can
        // catch a residual that carries the surplus.
        //
        // Price 1e3 (1e-5 display) keeps the xUDT leg inside u64:
        // quote_min = base_min * price * 10^(18-8) / 10^8 = base_min * price * 100.
        const PRICE: u128 = 1_000;
        const ASK_BASE: u128 = 200_000 * CKB;
        const FILL_BASE: u128 = 120_000 * CKB;
        let input = settle_input(
            alloc::vec![
                order(true, PRICE, ASK_BASE, 10, 0),
                order(false, PRICE, FILL_BASE * PRICE * 100, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        let (from_index, lock_args, amount_min, capacity) = plan
            .outputs
            .iter()
            .find_map(|o| match o {
                SettlementOutput::Residual {
                    from_index,
                    lock_args,
                    amount_min,
                    asset,
                    capacity,
                    ..
                } if *asset == CKB_TYPE_HASH => Some((from_index, lock_args, amount_min, capacity)),
                _ => None,
            })
            .expect("CKB residual output");
        let occupied = occupied_capacity_shannons(
            lock_args.len(),
            type_args_len(&input.orders[*from_index].type_script),
            0,
        );
        assert_eq!(
            capacity - occupied,
            u64::try_from(*amount_min).expect("fits u64"),
            "a CKB residual must hold exactly its remaining amount"
        );
        assert_eq!(
            check_settlement(&strict_view_from_plan(&input, &plan)),
            Ok(())
        );
    }

    #[test]
    fn rejects_state_capacity_theft() {
        let mut view = full_fill_view();
        view.state_out -= 1;
        assert_eq!(check_settlement(&view), Err(CheckError::StateCapacity));
    }

    #[test]
    fn accepts_state_cell_topping_up_the_final_fee() {
        // Host merged cell deps / witnesses: the transaction grew, the required
        // fee grew with it, and the state cell pays the shortfall.
        let mut view = full_fill_view();
        let extra = 5_000u64;
        view.tx_molecule_len += extra;
        view.state_out -= extra;
        view.total_out -= extra;
        assert_eq!(check_settlement(&view), Ok(()));
    }

    #[test]
    fn rejects_tx_fee_manipulation() {
        let mut view = full_fill_view();
        view.total_out += 1;
        assert_eq!(check_settlement(&view), Err(CheckError::TxFee));
    }

    #[test]
    fn rejects_payment_amount_change() {
        let mut view = full_fill_view();
        view.outputs[0].amount_min += 1;
        assert_eq!(check_settlement(&view), Err(CheckError::OutputMismatch));
    }

    #[test]
    fn rejects_extra_output() {
        let mut view = full_fill_view();
        let extra = view.outputs[0].clone();
        view.outputs.push(extra);
        assert_eq!(check_settlement(&view), Err(CheckError::OutputCount));
    }

    #[test]
    fn rejects_missing_fee_cell() {
        let mut view = full_fill_view();
        let fee = view.outputs.pop().expect("fee cell");
        assert_eq!(fee.lock, view.state.xudt_fee_lock);
        assert_eq!(check_settlement(&view), Err(CheckError::OutputCount));
    }

    #[test]
    fn rejects_residual_order_time_tamper() {
        let mut view = partial_view();
        let residual = view
            .outputs
            .iter_mut()
            .find(|o| o.lock.code_hash == INTENTION_CODE_HASH)
            .expect("residual output");
        let mut cid = cid_protocol::CidArgs::decode(&residual.lock.args).expect("cid args");
        let mut payload = crate::decode_payload_v0(&cid.entry.payload.data).expect("payload");
        payload.order_time = 1; // earlier than the spent order's confirmation height
        cid.entry.payload = cid_protocol::Payload {
            data: encode_payload_v0(&payload).expect("encode"),
        };
        residual.lock.args = cid.encode().expect("encode args");
        assert_eq!(check_settlement(&view), Err(CheckError::OutputMismatch));
    }

    #[test]
    fn rejects_worse_order_spent_while_better_order_has_residual() {
        // Canonical: better ask 0 fills first; worse ask 1 must not be spent in
        // the same transaction while ask 0 still has a residual.
        let input = settle_input(
            alloc::vec![
                order(true, PRICE_SCALE, CKB, 10, 0),
                order(false, PRICE_SCALE, XUDT_UNIT, 20, 1),
            ],
            50_000_0000_0000,
        );
        let plan = plan_settlement(&input).expect("plan");
        let mut view = view_from_plan(&input, &plan);
        let worse = order(true, 2 * PRICE_SCALE, CKB, 30, 2);
        view.orders.push(ViewOrder {
            lock_args: worse.lock_args.clone(),
            lock_code_hash: INTENTION_CODE_HASH,
            lock_hash_type: INTENTION_HASH_TYPE,
            user_lock: worse.user_lock.clone(),
            payload: worse.payload.clone(),
            current_asset: worse.current_asset,
            capacity: worse.capacity,
            occupied: worse.occupied_capacity,
            amount_min: worse.amount_min,
            confirm_height: worse.confirmation_block_number,
            type_script: worse.type_script.clone(),
        });
        view.total_in += worse.capacity;
        view.state_out += worse.capacity;
        view.total_out += worse.capacity;
        assert_eq!(check_settlement(&view), Err(CheckError::UnspendableInput));
    }

    #[test]
    fn rejects_duplicate_lock() {
        let mut view = full_fill_view();
        let dup = view.orders[0].clone();
        view.orders[1].lock_args = dup.lock_args;
        assert_eq!(check_settlement(&view), Err(CheckError::DuplicateLock));
    }

    #[test]
    fn rejects_unsupported_pair() {
        let mut view = full_fill_view();
        view.state.pairs.clear();
        assert_eq!(check_settlement(&view), Err(CheckError::NoPlan));
    }

    #[test]
    fn rejects_single_order() {
        let mut view = full_fill_view();
        view.orders.truncate(1);
        assert_eq!(check_settlement(&view), Err(CheckError::TooFewOrders));
    }

    #[test]
    fn rejects_inflated_miner_fee_draining_state_cell() {
        let mut view = full_fill_view();
        let drain = view.state_out - view.state_occupied;
        assert!(drain > crate::MINER_FEE_RESERVE);
        view.state_out -= drain;
        view.total_out -= drain;
        assert_eq!(check_settlement(&view), Err(CheckError::TxFee));
    }
}
