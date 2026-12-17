//! Orderbook Intention payload v0.

use alloc::vec::Vec;
use serde::{Deserialize, Serialize};

/// Payload version field start value.
pub const ORDERBOOK_PAYLOAD_VERSION: u8 = 0;

/// Target asset the Intention wants to receive.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum TargetAsset {
    /// CKB (enum id 0).
    Ckb,
    /// Official xUDT identified by type script hash (enum id 1 + 32 bytes).
    Xudt([u8; 32]),
}

/// Version 0 payload fields (grill): version, target, price, slippage, residual, order_time.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PayloadV0 {
    pub version: u8,
    pub target: TargetAsset,
    /// Fixed-point display price: 1 base display = price / 10^8 quote display.
    pub price: u128,
    /// Slippage in basis points (万分比), relative to own limit.
    pub slippage_bps: u64,
    /// Residual sequence: 0 on first order, +1 after each partial fill.
    pub residual_seq: u64,
    /// Order time as block height; 0 means first order (use confirmation height).
    pub order_time: u64,
}

pub fn encode_payload_v0(p: &PayloadV0) -> Result<Vec<u8>, ()> {
    serde_molecule::to_vec(p, false).map_err(|_| ())
}

pub fn decode_payload_v0(bytes: &[u8]) -> Result<PayloadV0, ()> {
    let p: PayloadV0 = serde_molecule::from_slice(bytes, false).map_err(|_| ())?;
    if p.version != ORDERBOOK_PAYLOAD_VERSION {
        return Err(());
    }
    if p.price == 0 {
        return Err(());
    }
    Ok(p)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payload_roundtrip() {
        let p = PayloadV0 {
            version: 0,
            target: TargetAsset::Xudt([0x11; 32]),
            price: 25_000_0000u128, // 2.5 quote per base at 1e8 scale
            slippage_bps: 50,
            residual_seq: 0,
            order_time: 0,
        };
        let bytes = encode_payload_v0(&p).unwrap();
        assert_eq!(decode_payload_v0(&bytes).unwrap(), p);
    }

    #[test]
    fn rejects_price_zero() {
        let p = PayloadV0 {
            version: 0,
            target: TargetAsset::Ckb,
            price: 0,
            slippage_bps: 0,
            residual_seq: 0,
            order_time: 0,
        };
        let bytes = serde_molecule::to_vec(&p, false).unwrap();
        assert!(decode_payload_v0(&bytes).is_err());
    }
}
