//! Orderbook Process policy: payload, state, price math, matching, settlement.
//!
//! Shared by on-chain Verify and SSRI `handle` / `assemble` (grill Spec 2026-12-17).
//! Intention payload bytes are opaque hex at the CLI; this crate decodes them.

#![no_std]

extern crate alloc;

use alloc::vec::Vec;
use cid_protocol::{CidArgs, Script as CidScript, XUDT_AMOUNT_LEN};

pub mod capacity;
pub mod check;
pub mod match_engine;
pub mod payload;
pub mod price;
pub mod settle;
pub mod state;

pub use capacity::{
    free_ckb, occupied_capacity_shannons, settle_order_capacity, state_balance, OrderCapacity,
    OrderCapacityResult, SHANNONS_PER_BYTE,
};
pub use check::{check_settlement, CheckError, SettlementView, ViewOrder, ViewOutput};
pub use match_engine::{
    ask_strictly_better, bid_strictly_better, effective_order_time, match_window, Blocked,
    FeePolicy, MatchError, MatchFill, MatchPlan, MatchSide, OpenOrder,
};
pub use payload::{
    decode_payload_v0, encode_payload_v0, PayloadV0, TargetAsset, ORDERBOOK_PAYLOAD_VERSION,
};
pub use price::{
    apply_fee_permille, base_min_for_quote_min, decimals_of, decimals_of_live_asset,
    display_price_to_quote_min, is_legacy_data1_xudt, min_to_display_price, net_after_fee,
    price_within_slippage, quote_min_for_base_min, type_hash_of_target, CKB_DECIMALS,
    CKB_TYPE_HASH, PRICE_SCALE, TESTNET_QUOTES, TESTNET_XUDT_CODE_HASH, XUDT_DECIMALS,
};
pub use settle::{
    packed_script_args_len, plan_settlement, SettleInput, SettlementOutput, SettlementPlan,
    SETTLE_MAX_ORDERS, XUDT_DATA_LEN,
};
pub use state::{
    decode_state, encode_state, find_pair, OrderbookState, TradingPair, FEE_RATE_DEFAULT_PERMILLE,
};

/// Process-owned fee rate (shannons per kB), matching testnet `min_fee_rate`.
pub const FEE_RATE: u64 = 1000;

/// CKB `FeeRate(FEE_RATE).fee(serialized_size_in_block)` with
/// `serialized_size_in_block = molecule_len + 4`.
#[inline]
pub fn fee_from_tx_molecule_len(molecule_len: u64) -> u64 {
    let weight = molecule_len.saturating_add(4);
    weight.saturating_mul(FEE_RATE) / 1000
}

/// Fee-independent reserve every settlement **shape** decision is taken
/// against.
///
/// The miner fee depends on the transaction length, and the length depends on
/// the shape (an xUDT fee cell, one more matched fill). A shape decision that
/// reads the fee can therefore flip with it: a guest iterating towards a
/// self-consistent fee never settles and skips the round forever on unchanged
/// inputs, and a host that tops the state debit up after merging deps would
/// verify against a different shape. Deciding against a constant bound makes
/// the shape a pure function of the state cell and the Intentions, so the
/// iteration converges and on-chain Verify re-plans the same shape whatever
/// fee the transaction actually pays.
///
/// CKB caps a transaction at `MAX_BLOCK_BYTES` (597_000) bytes and
/// [`fee_from_tx_molecule_len`] charges `len + 4` shannons, so no settlement
/// — including one whose host merged cell deps and header deps — can owe more
/// than 597_004 shannons.
pub const MINER_FEE_RESERVE: u64 = 600_000;

/// Maximum miner fee on-chain Verify allows the state cell to pay for a
/// transaction whose size-derived minimum fee is `required_fee`.
///
/// Allows up to 2x `FEE_RATE` (for mempool congestion) while capping at
/// [`MINER_FEE_RESERVE`], preventing a keyless spender or miner from draining
/// the state cell via an inflated miner fee.
#[inline]
pub fn max_allowed_fee(required_fee: u64) -> u64 {
    required_fee.saturating_mul(2).min(MINER_FEE_RESERVE)
}

/// Beneficiary / lock `hash_type` values CKB recognizes.
#[inline]
pub fn is_supported_script_hash_type(hash_type: u8) -> bool {
    matches!(hash_type, 0 | 1 | 2 | 4)
}

/// `cid_code_hash` length in [`ProcessLockArgs`].
pub const PROCESS_LOCK_CID_CODE_HASH_LEN: usize = 32;
/// Minimum Process lock args length: `cid_code_hash[32] || cid_hash_type[1]`.
pub const PROCESS_LOCK_ARGS_MIN_LEN: usize = PROCESS_LOCK_CID_CODE_HASH_LEN + 1;

/// Process state-cell **lock args** layout.
///
/// ```text
/// cid_code_hash[32] || cid_hash_type[1] || instance_salt[0..]
/// ```
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ProcessLockArgs {
    pub cid_code_hash: [u8; 32],
    pub cid_hash_type: u8,
    pub instance_salt: Vec<u8>,
}

/// Why Process lock args are invalid.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ProcessLockArgsError {
    TooShort,
    UnsupportedHashType,
    LooksLikeCidIntention,
}

impl ProcessLockArgs {
    pub fn new(cid_code_hash: [u8; 32], cid_hash_type: u8, instance_salt: Vec<u8>) -> Self {
        Self {
            cid_code_hash,
            cid_hash_type,
            instance_salt,
        }
    }

    pub fn encode(&self) -> Result<Vec<u8>, ProcessLockArgsError> {
        if !is_supported_script_hash_type(self.cid_hash_type) {
            return Err(ProcessLockArgsError::UnsupportedHashType);
        }
        let mut out = Vec::with_capacity(PROCESS_LOCK_ARGS_MIN_LEN + self.instance_salt.len());
        out.extend_from_slice(&self.cid_code_hash);
        out.push(self.cid_hash_type);
        out.extend_from_slice(&self.instance_salt);
        if CidArgs::decode(&out).is_ok() {
            return Err(ProcessLockArgsError::LooksLikeCidIntention);
        }
        Ok(out)
    }

    pub fn decode(bytes: &[u8]) -> Result<Self, ProcessLockArgsError> {
        if bytes.len() < PROCESS_LOCK_ARGS_MIN_LEN {
            return Err(ProcessLockArgsError::TooShort);
        }
        if CidArgs::decode(bytes).is_ok() {
            return Err(ProcessLockArgsError::LooksLikeCidIntention);
        }
        let mut cid_code_hash = [0u8; 32];
        cid_code_hash.copy_from_slice(&bytes[..32]);
        let cid_hash_type = bytes[32];
        if !is_supported_script_hash_type(cid_hash_type) {
            return Err(ProcessLockArgsError::UnsupportedHashType);
        }
        Ok(Self {
            cid_code_hash,
            cid_hash_type,
            instance_salt: bytes[PROCESS_LOCK_ARGS_MIN_LEN..].to_vec(),
        })
    }

    pub fn matches_intention_lock(&self, code_hash: &[u8; 32], hash_type: u8) -> bool {
        &self.cid_code_hash == code_hash && self.cid_hash_type == hash_type
    }
}

/// Read xUDT amount from standard 16-byte little-endian cell data prefix.
pub fn parse_xudt_amount(data: &[u8]) -> Option<u128> {
    if data.len() < XUDT_AMOUNT_LEN {
        return None;
    }
    let mut buf = [0u8; 16];
    buf.copy_from_slice(&data[..XUDT_AMOUNT_LEN]);
    Some(u128::from_le_bytes(buf))
}

/// Encode xUDT amount as 16-byte LE.
pub fn encode_xudt_amount(amount: u128) -> Vec<u8> {
    amount.to_le_bytes()[..XUDT_AMOUNT_LEN].to_vec()
}

/// Re-export CidScript for callers building state fee locks.
pub type FeeLockScript = CidScript;

/// Legacy deposit floor constant (orderbook has no CKB deposit minimum).
/// Kept so the contract `deposit` module re-export still resolves.
pub const MIN_DEPOSIT_CAPACITY: u64 = 0;

use cid_intention_filter::{FILTER_ACCEPTED, FILTER_MALFORMED_DIGEST, FILTER_UNSUPPORTED_ASSET};
use cid_protocol::is_standard_xudt;

/// Business classification for one Intention (no CID ownership check).
///
/// Orderbook rules: decode payload v0; reject price 0 / bad version; allow CKB
/// or standard xUDT as the locked asset; target must differ from current.
pub fn classify_intention_excluding_process_lock(
    _lock: &CidScript,
    _capacity: u64,
    type_script: Option<(&[u8; 32], u8)>,
    type_hash: Option<&[u8; 32]>,
    data: &[u8],
    _process_lock_code_hash: Option<&[u8; 32]>,
) -> i8 {
    // Asset shape
    match type_script {
        None => {
            // CKB Intention: data must be empty
            if !data.is_empty() {
                return FILTER_UNSUPPORTED_ASSET;
            }
        }
        Some((code_hash, hash_type)) => {
            let testnet = hash_type == cid_protocol::SCRIPT_HASH_TYPE_TYPE
                && *code_hash == TESTNET_XUDT_CODE_HASH;
            if testnet {
                // Only the four registered TYPE_ID quotes have a defined
                // precision. An unregistered token on the same deployment
                // is not a Data1 18-decimal market.
                match type_hash {
                    Some(hash) if TESTNET_QUOTES.contains(hash) => {}
                    _ => return FILTER_UNSUPPORTED_ASSET,
                }
            } else if !is_standard_xudt(code_hash, hash_type) {
                return FILTER_UNSUPPORTED_ASSET;
            }
            if parse_xudt_amount(data).unwrap_or(0) == 0 {
                return FILTER_UNSUPPORTED_ASSET;
            }
        }
    }

    // Payload lives in CID lock args; classify_packed path only has cell data.
    // Full payload checks happen in handle once CidArgs are decoded from lock.
    // Here we only gate asset shape for the scaffold classify wrappers.
    let _ = FILTER_MALFORMED_DIGEST;
    FILTER_ACCEPTED
}

/// Classify using lock args payload when available (SSRI handle / assemble).
pub fn classify_order_from_cid_args(
    args: &CidArgs,
    type_script: Option<(&[u8; 32], u8)>,
    type_hash: Option<&[u8; 32]>,
    data: &[u8],
) -> i8 {
    let asset_ok = classify_intention_excluding_process_lock(
        &args.entry.user_lock,
        0,
        type_script,
        type_hash,
        data,
        None,
    );
    if asset_ok != FILTER_ACCEPTED {
        return asset_ok;
    }
    match decode_payload_v0(&args.entry.payload.data) {
        Ok(p) => {
            let current = match type_script {
                None => price::CKB_TYPE_HASH,
                Some((code_hash, hash_type)) => {
                    // Use type script hash of the live cell when available —
                    // callers that only have code_hash should pass the full
                    // type hash via a different API. For classify we approximate
                    // with zeros for CKB and require xUDT target ≠ current code.
                    let _ = (code_hash, hash_type);
                    price::CKB_TYPE_HASH // refined in handle with real type hash
                }
            };
            let target = price::type_hash_of_target(&p.target);
            if current == target && type_script.is_none() {
                // CKB → CKB
                if matches!(p.target, payload::TargetAsset::Ckb) {
                    return FILTER_MALFORMED_DIGEST;
                }
            }
            let _ = current;
            FILTER_ACCEPTED
        }
        Err(()) => FILTER_MALFORMED_DIGEST,
    }
}
