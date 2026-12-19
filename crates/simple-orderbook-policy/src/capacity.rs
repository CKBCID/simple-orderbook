//! Occupied-capacity helpers and settlement capacity accounting (host-testable).

/// Shannons per byte of occupied capacity (CKB consensus).
pub const SHANNONS_PER_BYTE: u64 = 100_000_000;

/// Occupied capacity (shannons) of a cell.
///
/// Formula: 8 (capacity field) + lock(32+1+args) + optional type(32+1+args) + data,
/// times SHANNONS_PER_BYTE.
pub fn occupied_capacity_shannons(
    lock_args_len: usize,
    type_args_len: Option<usize>,
    data_len: usize,
) -> u64 {
    let mut bytes = 8usize + 32 + 1 + lock_args_len + data_len;
    if let Some(ta) = type_args_len {
        bytes = bytes.saturating_add(32 + 1 + ta);
    }
    (bytes as u64).saturating_mul(SHANNONS_PER_BYTE)
}

/// Free CKB in a cell: capacity minus occupied (floored at 0).
#[inline]
pub fn free_ckb(capacity: u64, occupied: u64) -> u64 {
    capacity.saturating_sub(occupied)
}

/// One spent Intention's capacity obligations (grill section 5).
#[derive(Clone, Debug)]
pub struct OrderCapacity {
    /// Live cell capacity.
    pub capacity: u64,
    /// Sum of the capacities of xUDT receipt cells funded from this Intention.
    pub own_xudt_receipts: u64,
    /// Sum of the capacities of CKB payment cells funded from this Intention.
    pub ckb_payments: u64,
    pub has_residual: bool,
    /// Residual capacity comes from the state cell (xUDT sold for CKB, partial fill).
    pub residual_from_state: bool,
    /// Minimum capacity of the residual cell (occupied + remaining CKB amount).
    pub residual_need: u64,
}

/// Result of one Intention's capacity accounting.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OrderCapacityResult {
    pub residual_capacity: u64,
    pub excess_to_state: u64,
    pub subsidy_from_state: u64,
}

/// Split one Intention's capacity between the cells it funds, the state cell
/// (shortfall / freed capacity) and its residual.
///
/// Order-independent: obligations are funded from the Intention's own capacity
/// first, the state cell covers any shortfall, and capacity freed by a fully
/// spent Intention goes to the state cell (grill 5.10 / 5.11).
pub fn settle_order_capacity(o: &OrderCapacity) -> OrderCapacityResult {
    let committed = o.own_xudt_receipts.saturating_add(o.ckb_payments);
    let avail = o.capacity as i128 - committed as i128;
    let short = if avail < 0 { (-avail) as u64 } else { 0 };
    let spare = if avail > 0 { avail as u64 } else { 0 };

    if !o.has_residual {
        return OrderCapacityResult {
            residual_capacity: 0,
            excess_to_state: spare,
            subsidy_from_state: short,
        };
    }
    if o.residual_from_state {
        return OrderCapacityResult {
            residual_capacity: o.residual_need,
            excess_to_state: spare,
            subsidy_from_state: short.saturating_add(o.residual_need),
        };
    }
    if spare >= o.residual_need {
        // The residual holds exactly `occupied + left`. Every shannon above
        // that is freed capacity (the CKB fee) and belongs to the state cell:
        // on chain a CKB output's amount is `capacity - occupied`, so a larger
        // residual would exceed the planned `amount_min` and fail Verify.
        OrderCapacityResult {
            residual_capacity: o.residual_need,
            excess_to_state: spare - o.residual_need,
            subsidy_from_state: short,
        }
    } else {
        OrderCapacityResult {
            residual_capacity: o.residual_need,
            excess_to_state: 0,
            subsidy_from_state: short.saturating_add(o.residual_need - spare),
        }
    }
}

/// State cell capacity after one settlement transaction.
///
/// `state_in - miner_fee - subsidies - xudt_fee_cells + excess`.
///
/// CKB fees are not a separate term: the payer's capacity funds only the
/// delivered amount, so the fee is part of that Intention's freed capacity
/// (`excess`) and reaches the state cell through it. `None` on underflow /
/// overflow.
pub fn state_balance(
    state_in: u64,
    miner_fee: u64,
    subsidies: u64,
    xudt_fee_cells: u64,
    excess: u64,
) -> Option<u64> {
    let out = state_in as i128 - miner_fee as i128 - subsidies as i128 - xudt_fee_cells as i128
        + excess as i128;
    if out < 0 || out > u64::MAX as i128 {
        None
    } else {
        Some(out as u64)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occupied_grows_with_args_and_data() {
        let base = occupied_capacity_shannons(32, None, 0);
        let bigger = occupied_capacity_shannons(64, Some(32), 16);
        assert!(bigger > base);
        assert_eq!(base % SHANNONS_PER_BYTE, 0);
    }

    #[test]
    fn fully_spent_order_sends_freed_capacity_to_state() {
        let r = settle_order_capacity(&OrderCapacity {
            capacity: 100,
            own_xudt_receipts: 30,
            ckb_payments: 0,
            has_residual: false,
            residual_from_state: false,
            residual_need: 0,
        });
        assert_eq!(
            r,
            OrderCapacityResult {
                residual_capacity: 0,
                excess_to_state: 70,
                subsidy_from_state: 0
            }
        );
    }

    #[test]
    fn shortfall_is_subsidised_by_state() {
        let r = settle_order_capacity(&OrderCapacity {
            capacity: 100,
            own_xudt_receipts: 0,
            ckb_payments: 130,
            has_residual: false,
            residual_from_state: false,
            residual_need: 0,
        });
        assert_eq!(
            r,
            OrderCapacityResult {
                residual_capacity: 0,
                excess_to_state: 0,
                subsidy_from_state: 30
            }
        );
    }

    #[test]
    fn xudt_seller_partial_fill_residual_comes_from_state() {
        let r = settle_order_capacity(&OrderCapacity {
            capacity: 100,
            own_xudt_receipts: 0,
            ckb_payments: 0,
            has_residual: true,
            residual_from_state: true,
            residual_need: 61,
        });
        assert_eq!(
            r,
            OrderCapacityResult {
                residual_capacity: 61,
                excess_to_state: 100,
                subsidy_from_state: 61
            }
        );
    }

    #[test]
    fn ckb_partial_fill_residual_keeps_only_its_need() {
        let r = settle_order_capacity(&OrderCapacity {
            capacity: 200,
            own_xudt_receipts: 20,
            ckb_payments: 50,
            has_residual: true,
            residual_from_state: false,
            residual_need: 90,
        });
        assert_eq!(
            r,
            OrderCapacityResult {
                residual_capacity: 90,
                excess_to_state: 40,
                subsidy_from_state: 0
            }
        );
    }

    #[test]
    fn ckb_partial_fill_without_surplus_sends_nothing_to_state() {
        let r = settle_order_capacity(&OrderCapacity {
            capacity: 160,
            own_xudt_receipts: 20,
            ckb_payments: 50,
            has_residual: true,
            residual_from_state: false,
            residual_need: 90,
        });
        assert_eq!(
            r,
            OrderCapacityResult {
                residual_capacity: 90,
                excess_to_state: 0,
                subsidy_from_state: 0
            }
        );
    }

    #[test]
    fn state_balance_arithmetic() {
        assert_eq!(state_balance(1000, 10, 50, 20, 30), Some(950));
        assert_eq!(state_balance(100, 10, 200, 0, 0), None);
    }
}
