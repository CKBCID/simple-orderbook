//! Fixed-point base/quote price math (grill 2026-12-17).
//!
//! Price = quote_display / base_display * PRICE_SCALE (10^8).
//! CKB has 8 decimals; xUDT has 18. Conversion floors toward zero.

use super::TargetAsset;

/// Fixed-point scale for display prices.
pub const PRICE_SCALE: u128 = 100_000_000; // 10^8

/// CKB decimal places.
pub const CKB_DECIMALS: u32 = 8;
/// Official xUDT decimal places (protocol constant).
pub const XUDT_DECIMALS: u32 = 18;
/// All-zero type hash means CKB in a trading pair.
pub const CKB_TYPE_HASH: [u8; 32] = [0u8; 32];

#[inline]
pub fn decimals_of(type_hash: &[u8; 32]) -> u32 {
    if type_hash == &CKB_TYPE_HASH {
        CKB_DECIMALS
    } else {
        XUDT_DECIMALS
    }
}

#[inline]
pub fn type_hash_of_target(target: &TargetAsset) -> [u8; 32] {
    match target {
        TargetAsset::Ckb => CKB_TYPE_HASH,
        TargetAsset::Xudt(h) => *h,
    }
}

/// `quote_min = base_min * price * 10^(q_dec - b_dec) / PRICE_SCALE` (floored).
pub fn quote_min_for_base_min(
    base_min: u128,
    price: u128,
    base_decimals: u32,
    quote_decimals: u32,
) -> Option<u128> {
    if price == 0 || base_min == 0 {
        return Some(0);
    }
    // base_min * price first
    let num = base_min.checked_mul(price)?;
    if quote_decimals >= base_decimals {
        let factor = 10u128.checked_pow(quote_decimals - base_decimals)?;
        let scaled = num.checked_mul(factor)?;
        Some(scaled / PRICE_SCALE)
    } else {
        let factor = 10u128.checked_pow(base_decimals - quote_decimals)?;
        let denom = PRICE_SCALE.checked_mul(factor)?;
        Some(num / denom)
    }
}

/// Inverse: how many base_min for a given quote_min at price (floored).
pub fn base_min_for_quote_min(
    quote_min: u128,
    price: u128,
    base_decimals: u32,
    quote_decimals: u32,
) -> Option<u128> {
    if price == 0 || quote_min == 0 {
        return Some(0);
    }
    if quote_decimals >= base_decimals {
        let factor = 10u128.checked_pow(quote_decimals - base_decimals)?;
        // base = quote * PRICE_SCALE / (price * factor)
        let num = quote_min.checked_mul(PRICE_SCALE)?;
        let denom = price.checked_mul(factor)?;
        Some(num / denom)
    } else {
        let factor = 10u128.checked_pow(base_decimals - quote_decimals)?;
        // base = quote * PRICE_SCALE * factor / price
        let num = quote_min.checked_mul(PRICE_SCALE)?.checked_mul(factor)?;
        Some(num / price)
    }
}

/// Display helper: price from amounts in min units.
pub fn min_to_display_price(
    base_min: u128,
    quote_min: u128,
    base_decimals: u32,
    quote_decimals: u32,
) -> Option<u128> {
    if base_min == 0 {
        return None;
    }
    // price = quote_display/base_display * SCALE
    // = (quote_min / 10^q) / (base_min / 10^b) * SCALE
    // = quote_min * 10^b * SCALE / (base_min * 10^q)
    let num = quote_min
        .checked_mul(10u128.checked_pow(base_decimals)?)?
        .checked_mul(PRICE_SCALE)?;
    let denom = base_min.checked_mul(10u128.checked_pow(quote_decimals)?)?;
    Some(num / denom)
}

pub fn display_price_to_quote_min(
    base_min: u128,
    price: u128,
    base_decimals: u32,
    quote_decimals: u32,
) -> Option<u128> {
    quote_min_for_base_min(base_min, price, base_decimals, quote_decimals)
}

/// Fee = amount * permille / 1000, floored.
#[inline]
pub fn apply_fee_permille(amount: u128, permille: u8) -> u128 {
    amount.saturating_mul(u128::from(permille)) / 1000
}

#[inline]
pub fn net_after_fee(gross: u128, permille: u8) -> u128 {
    gross.saturating_sub(apply_fee_permille(gross, permille))
}

/// Slippage check on **net** receipt after fees (grill).
///
/// For a buyer of `want` asset: expected net at limit price vs actual net.
/// `slippage_bps` is 万分比 relative to the limit. Better-than-limit always OK.
///
/// `actual_net` / `expected_net_at_limit` — if actual is worse by more than
/// slippage_bps / 10000, reject.
pub fn price_within_slippage(expected_net: u128, actual_net: u128, slippage_bps: u64) -> bool {
    if expected_net == 0 {
        return true;
    }
    // Better or equal is always OK.
    if actual_net >= expected_net {
        return true;
    }
    // worst allowed = expected * (1 - bps/10000) = expected * (10000 - bps) / 10000
    let bps = u128::from(slippage_bps);
    if bps >= 10000 {
        return actual_net > 0 || expected_net == 0;
    }
    let floor = expected_net.saturating_mul(10000 - bps) / 10000;
    actual_net >= floor
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ckb_xudt_price_one_to_one_display() {
        // 1 CKB display = 1 xUDT display → price = 1 * 1e8
        let price = PRICE_SCALE;
        // 1 CKB min = 1e8 shannons; expect 1e18 xUDT min
        let quote =
            quote_min_for_base_min(100_000_000, price, CKB_DECIMALS, XUDT_DECIMALS).unwrap();
        assert_eq!(quote, 1_000_000_000_000_000_000);
    }

    #[test]
    fn fee_and_slippage_net() {
        let gross = 1000u128;
        assert_eq!(apply_fee_permille(gross, 3), 3);
        assert_eq!(net_after_fee(gross, 3), 997);
        // 1% slippage (100 bps): expected 1000, actual 990 OK; 989 not
        assert!(price_within_slippage(1000, 990, 100));
        assert!(!price_within_slippage(1000, 989, 100));
        assert!(price_within_slippage(1000, 1001, 0)); // better OK
                                                       // Better-than-expected receipt when expected floors to 0 is always allowed.
        assert!(price_within_slippage(0, 0, 0));
        assert!(price_within_slippage(0, 1, 0));
        assert!(price_within_slippage(0, 50, 0));
    }

    #[test]
    fn floor_division() {
        // price such that conversion leaves remainder
        let q = quote_min_for_base_min(3, 1, 0, 0).unwrap(); // 3*1/1e8 = 0
        assert_eq!(q, 0);
    }
}
