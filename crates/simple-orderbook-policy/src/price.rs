//! Fixed-point base/quote price math (grill 2026-12-17).
//!
//! Price = quote_display / base_display * PRICE_SCALE (10^8).
//! Asset decimals come from the full type script hash. Conversion floors toward zero.

use super::TargetAsset;

/// Fixed-point scale for display prices.
pub const PRICE_SCALE: u128 = 100_000_000; // 10^8

/// CKB decimal places.
pub const CKB_DECIMALS: u32 = 8;
/// CKB testnet xUDT TYPE_ID. Keep this aligned with
/// `cid_protocol::XUDT_TESTNET_TYPE_HASH` (accepted by `is_standard_xudt`
/// only when `cid-protocol` is built with the `testnet` feature).
pub const TESTNET_XUDT_CODE_HASH: [u8; 32] = [
    0x25, 0xc2, 0x9d, 0xc3, 0x17, 0x81, 0x1a, 0x6f, 0x6f, 0x39, 0x85, 0xa7, 0xa9, 0xeb, 0xc4, 0x83,
    0x8b, 0xd3, 0x88, 0xd1, 0x9d, 0x0f, 0xee, 0xec, 0xf0, 0xbc, 0xd6, 0x0f, 0x6c, 0x09, 0x75, 0xbb,
];

/// Full type script hashes in default market order. All four use 8 decimals.
pub const TESTNET_QUOTES: [[u8; 32]; 4] = [
    // DOSOPEOPLE
    [
        0xc4, 0x94, 0x9a, 0xc9, 0xb3, 0xb3, 0x22, 0xe1, 0xb3, 0x5e, 0x87, 0x84, 0x8e, 0x80, 0x13,
        0xf6, 0x98, 0x18, 0xd7, 0xa4, 0x87, 0xbf, 0x0e, 0x13, 0x5f, 0xc8, 0xcb, 0x94, 0xba, 0x01,
        0xd9, 0xd4,
    ],
    // STT
    [
        0xd7, 0x53, 0x2c, 0x00, 0xfd, 0x09, 0x28, 0xbd, 0x9c, 0x91, 0x32, 0xe1, 0x6d, 0x82, 0x7d,
        0xe0, 0x36, 0xd3, 0x81, 0x48, 0x31, 0x9b, 0xc2, 0xbf, 0x47, 0x44, 0x7e, 0xb7, 0x0d, 0x39,
        0x03, 0x7f,
    ],
    // BTTT
    [
        0x48, 0x36, 0x62, 0x9b, 0x46, 0x03, 0x64, 0x88, 0x7c, 0xfe, 0x22, 0x86, 0xe8, 0xb0, 0x2b,
        0x4a, 0x8c, 0x7f, 0x4a, 0xd8, 0xe5, 0x64, 0x3f, 0xae, 0xa9, 0xde, 0x89, 0xf4, 0x94, 0x49,
        0xcb, 0x6c,
    ],
    // ABC
    [
        0xc6, 0xc7, 0x01, 0xcc, 0x09, 0x54, 0x5c, 0xff, 0x87, 0x29, 0x4c, 0x90, 0x0f, 0x8a, 0x8d,
        0x5e, 0x5c, 0xa0, 0x2a, 0xb4, 0xab, 0x6f, 0xa4, 0x07, 0xc3, 0x33, 0x80, 0x42, 0xdf, 0x03,
        0xec, 0x0a,
    ],
];

/// Decimal places for historical Data1 markets.
pub const XUDT_DECIMALS: u32 = 18;
/// All-zero type hash means CKB in a trading pair.
pub const CKB_TYPE_HASH: [u8; 32] = [0u8; 32];

/// Decimal places for a known asset type hash.
///
/// CKB and the four registered testnet quotes use 8. Any other hash is
/// unknown here: callers must not invent a precision. Legacy Data1 markets
/// keep 18 decimals only when [`decimals_of_live_asset`] sees the official
/// Data1 type script on the live Intention.
#[inline]
pub fn decimals_of(type_hash: &[u8; 32]) -> Option<u32> {
    if type_hash == &CKB_TYPE_HASH || TESTNET_QUOTES.contains(type_hash) {
        Some(CKB_DECIMALS)
    } else {
        None
    }
}

/// Resolve decimals for a live Intention asset.
///
/// Known hashes use [`decimals_of`]. An otherwise unknown hash is accepted
/// as 18-decimal xUDT only when `type_script` is the official Data1
/// deployment. Unknown TYPE_ID tokens and unreadable scripts return `None`.
pub fn decimals_of_live_asset(type_hash: &[u8; 32], type_script: Option<&[u8]>) -> Option<u32> {
    if let Some(decimals) = decimals_of(type_hash) {
        return Some(decimals);
    }
    if type_script.is_some_and(is_legacy_data1_xudt) {
        Some(XUDT_DECIMALS)
    } else {
        None
    }
}

/// True when packed molecule `Script` bytes are the official Data1 xUDT.
pub fn is_legacy_data1_xudt(type_script: &[u8]) -> bool {
    let Some((code_hash, hash_type)) = packed_script_identity(type_script) else {
        return false;
    };
    hash_type == cid_protocol::SCRIPT_HASH_TYPE_DATA1 && code_hash == cid_protocol::XUDT_CODE_HASH
}

fn packed_script_identity(bytes: &[u8]) -> Option<([u8; 32], u8)> {
    if bytes.len() < 53 {
        return None;
    }
    let total = u32::from_le_bytes(bytes[0..4].try_into().ok()?) as usize;
    if total != bytes.len() {
        return None;
    }
    let code_off = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    let hash_off = u32::from_le_bytes(bytes[8..12].try_into().ok()?) as usize;
    let args_off = u32::from_le_bytes(bytes[12..16].try_into().ok()?) as usize;
    if code_off != 16 || hash_off != 48 || args_off != 49 || bytes.len() < args_off + 4 {
        return None;
    }
    let mut code_hash = [0u8; 32];
    code_hash.copy_from_slice(&bytes[code_off..hash_off]);
    Some((code_hash, bytes[hash_off]))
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

    #[test]
    fn decimals_reject_unknown_type_hashes() {
        assert_eq!(decimals_of(&CKB_TYPE_HASH), Some(CKB_DECIMALS));
        assert_eq!(decimals_of(&TESTNET_QUOTES[0]), Some(CKB_DECIMALS));
        assert_eq!(decimals_of(&[0x11; 32]), None);
        assert_eq!(decimals_of_live_asset(&[0x11; 32], None), None);
    }
}
