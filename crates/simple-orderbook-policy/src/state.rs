//! Process state cell data for the orderbook.

use alloc::vec::Vec;
use cid_protocol::Script as CidScript;
use serde::{Deserialize, Serialize};

use crate::price::CKB_TYPE_HASH;

/// Default fee: 3 per mille (千分之三).
pub const FEE_RATE_DEFAULT_PERMILLE: u8 = 3;

/// One trading pair: first type hash is base, second is quote (CKB = all-zero).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TradingPair {
    pub base: [u8; 32],
    pub quote: [u8; 32],
}

/// Orderbook Process state cell data (serde_molecule table).
///
/// Field order (grill): timeout_blocks, xudt fee lock, pairs, fee_rate_permille.
/// CID lock reads `timeout_blocks` as the first field.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct OrderbookState {
    pub timeout_blocks: u64,
    pub xudt_fee_lock: CidScript,
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub pairs: Vec<TradingPair>,
    pub fee_rate_permille: u8,
}

pub fn encode_state(state: &OrderbookState) -> Result<Vec<u8>, ()> {
    serde_molecule::to_vec(state, false).map_err(|_| ())
}

pub fn decode_state(bytes: &[u8]) -> Result<OrderbookState, ()> {
    serde_molecule::from_slice(bytes, false).map_err(|_| ())
}

/// Find the unique pair containing both asset type hashes (order: base, quote).
pub fn find_pair<'a>(
    state: &'a OrderbookState,
    a: &[u8; 32],
    b: &[u8; 32],
) -> Option<&'a TradingPair> {
    state
        .pairs
        .iter()
        .find(|p| (&p.base == a && &p.quote == b) || (&p.base == b && &p.quote == a))
}

pub fn is_ckb(type_hash: &[u8; 32]) -> bool {
    type_hash == &CKB_TYPE_HASH
}

#[cfg(test)]
mod tests {
    use super::*;
    use cid_protocol::Script;

    #[test]
    fn state_roundtrip_and_timeout_first_field() {
        let state = OrderbookState {
            timeout_blocks: 25, // ~5 min
            xudt_fee_lock: Script {
                code_hash: [0xAA; 32],
                hash_type: 1,
                args: alloc::vec![1, 2, 3],
            },
            pairs: alloc::vec![TradingPair {
                base: CKB_TYPE_HASH,
                quote: [0xBB; 32],
            }],
            fee_rate_permille: 3,
        };
        let bytes = encode_state(&state).unwrap();
        assert_eq!(decode_state(&bytes).unwrap(), state);
        // CID lock convention: first field u64 at molecule offset
        let offset0 = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let timeout = u64::from_le_bytes(bytes[offset0..offset0 + 8].try_into().unwrap());
        assert_eq!(timeout, 25);
    }
}
