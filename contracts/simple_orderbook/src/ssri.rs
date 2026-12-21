//! SSRI handlers: `Process.init_state` / `new_context` / `batch` / `handle` / `assemble`.
//!
//! Wire codecs come from `cid-intention-filter` (the same crate the sequencer
//! uses), so handle argv and batch stdout cannot drift from the backend.
//! Context bytes are opaque to the sequencer (grill 9.12 / 9.15).

extern crate alloc;

use crate::classify::{classify_live_intention_excluding, classify_packed_intention};
use crate::host::{self, GetTxError, HostCell};
use crate::ProcessError;
use alloc::vec::Vec;
use cid_intention_filter::{
    decode_intention_list, encode_batch_plan, read_capped_from, BatchPlan, IntentionCell, Order,
    FILTER_ACCEPTED, HANDLE_STDIN_MAX,
};
use cid_protocol::{CidArgs, TYPE_ID_CODE_HASH};
use ckb_cinnabar_verifier::ssri::{SsriArgs, SsriSource};
use ckb_ssri_std::indexer::{
    Order as IndexerOrder, Script as IndexerScript, ScriptType, SearchKey,
};
use ckb_std::ckb_types::packed::{
    Byte32, Bytes, CellInput, CellOutput, OutPoint, RawTransaction, Script, Transaction,
    TransactionReader,
};
use ckb_std::ckb_types::prelude::*;
use serde::{Deserialize, Serialize};
use simple_orderbook_policy::{
    fee_from_tx_molecule_len, occupied_capacity_shannons, packed_script_args_len, plan_settlement,
    ProcessLockArgs, SettleInput, SettlementOutput, SettlementPlan, CKB_TYPE_HASH,
    FEE_RATE_DEFAULT_PERMILLE,
};

/// Max Intentions the sequencer may feed this round.
const MAX_INTENTIONS: u32 = 4;
/// Upper bound on Intentions per `Process.handle` call (grill 9.24: a maximum,
/// not a fixed count).
const HANDLE_SIZE: u32 = 4;
/// First-pass transaction size guess for the miner-fee fixed point.
const INITIAL_TX_LEN: u64 = 2048;
/// Passes allowed before giving up on a self-consistent miner fee.
const MAX_FEE_PASSES: usize = 4;

/// Process-internal round context (opaque to the sequencer; serde_molecule table).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RoundContext {
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub selected: Vec<IntentionCell>,
}

fn encode_context(ctx: &RoundContext) -> core::result::Result<Vec<u8>, ProcessError> {
    serde_molecule::to_vec(ctx, false).map_err(|_| ProcessError::ReadFailed)
}

fn decode_context(bytes: &[u8]) -> core::result::Result<RoundContext, ProcessError> {
    if bytes.is_empty() {
        return Ok(RoundContext::default());
    }
    serde_molecule::from_slice(bytes, false).map_err(|_| ProcessError::ReadFailed)
}

/// SSRI handler for `Process.init_state`.
///
/// Stdin: `instance_salt` (opaque bytes; may be empty), or a canonically
/// encoded [`simple_orderbook_policy::OrderbookState`] table when the deployer
/// configures pairs / fee lock / fee rate / timeout up front. Anything else
/// falls back to the default state (5-minute timeout, no pairs, 3‰ fee), which
/// settles nothing until the state cell is configured.
/// Stdout: **only** the initial Process state cell data.
pub fn init_state_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let stdin = read_stdin().unwrap_or_default();
    let state = match simple_orderbook_policy::decode_state(&stdin) {
        Ok(state)
            if simple_orderbook_policy::encode_state(&state)
                .ok()
                .as_deref()
                == Some(&stdin[..]) =>
        {
            state
        }
        _ => default_state(),
    };
    simple_orderbook_policy::encode_state(&state).map_err(|_| ProcessError::ReadFailed)
}

fn default_state() -> simple_orderbook_policy::OrderbookState {
    simple_orderbook_policy::OrderbookState {
        timeout_blocks: 25,
        xudt_fee_lock: cid_protocol::Script {
            code_hash: [0u8; 32],
            hash_type: 1,
            args: Vec::new(),
        },
        pairs: Vec::new(),
        fee_rate_permille: FEE_RATE_DEFAULT_PERMILLE,
    }
}

/// SSRI handler for `Process.new_context`.
///
/// Stdin: empty. Stdout: initial round context as raw bytes (Process-internal
/// serde). Does not use host queries (grill 9.13).
pub fn new_context_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    encode_context(&RoundContext::default())
}

/// SSRI handler for `Process.batch`.
///
/// Stdin: empty. Stdout: serde_molecule `BatchPlan` table
/// (`max_intentions`, `order`, `handle_size`).
pub fn batch_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let plan = BatchPlan {
        max_intentions: MAX_INTENTIONS,
        order: Order::Asc,
        handle_size: HANDLE_SIZE,
    };
    encode_batch_plan(&plan).map_err(|_| ProcessError::ReadFailed)
}

/// SSRI handler for `Process.handle`.
///
/// Grill 9.18 / 9.19: argv[1] = context, argv[2] = Intention array (each item
/// carries out point, output, data and confirmation height). Argv-only: missing
/// slots return `ReadFailed` (no stdin fallback).
/// Stdout: updated opaque context bytes.
///
/// Residuals are provenance-checked via host `get_transaction` (lineage back
/// to a first order). Unverified or unreadable residuals are skipped;
/// transient host errors abort the round. Requires a real host
/// (`handle_with_host`).
///
/// Selected order = actual feed order for this round. Invalid / non-orderbook
/// Intentions are not selected and stay live (grill 2.6 / 2.11 / 2.17). Two
/// Intentions with the same lock but different out points are both kept
/// (grill 8.15); only the settlement limits one spend per lock.
pub fn handle_handler(
    _src: &SsriSource,
    args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let (context_bytes, intentions) = read_handle_args(args)?;
    let mut ctx = decode_context(&context_bytes)?;
    let mut cache = TxCache::default();
    for cell in &intentions {
        if (ctx.selected.len() as u32) >= MAX_INTENTIONS {
            break;
        }
        if !is_selectable(cell) {
            continue; // stays live
        }
        if !residual_provenance_cell(cell, &mut cache)? {
            continue; // unverified residual: stays live, never matched
        }
        ctx.selected.push(cell.clone());
    }
    encode_context(&ctx)
}

/// Orderbook gate for one fed Intention. No chain queries (grill 9.14).
fn is_selectable(cell: &IntentionCell) -> bool {
    if classify_packed_intention(&cell.output, &cell.data) != FILTER_ACCEPTED {
        return false;
    }
    let Ok(output) = CellOutput::from_slice(&cell.output) else {
        return false;
    };
    let Ok(cid) = CidArgs::decode(&output.lock().args().raw_data()) else {
        return false;
    };
    let Ok(payload) = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data) else {
        return false;
    };
    // Same asset on both sides is an invalid order (grill 2.6).
    let current = match output.type_().to_opt() {
        Some(t) => {
            let hash: [u8; 32] = t.calc_script_hash().unpack();
            hash
        }
        None => CKB_TYPE_HASH,
    };
    current != simple_orderbook_policy::type_hash_of_target(&payload.target)
}

/// Bound on residual lineage depth (and `residual_seq`).
const MAX_RESIDUAL_SEQ: u64 = 64;

/// Input lists longer than this are walked by re-fetching one out-point at a
/// time, so a large out-point vector is never retained beside the next payload.
const MAX_RETAINED_INPUTS: usize = 512;
/// Output / data blobs larger than this are compared from a fresh fetch and
/// are never copied into the round cache.
const MAX_CACHED_CELL_BYTES: usize = 2048;
/// Per-output metadata is retained only up to this count. A longer output list
/// is re-read from the host for the specific index under check.
const MAX_CACHED_OUTPUTS: usize = 64;
/// Cap on retained input out-points plus small cell copies across one round.
const MAX_RETAINED_CACHE_BYTES: usize = 128 * 1024;

/// Lineage facts for one output. Bytes are kept only when the cell is small
/// enough that it could be a live Intention or a compact state cell.
#[derive(Clone)]
struct CachedOutput {
    output_len: usize,
    data_len: usize,
    type_hash: Option<[u8; 32]>,
    output: Option<CellOutput>,
    data: Option<Vec<u8>>,
}

#[derive(Clone)]
struct CachedTx {
    block_number: u64,
    inputs: Vec<OutPoint>,
    outputs: Vec<CachedOutput>,
    inputs_complete: bool,
    outputs_complete: bool,
    input_len: usize,
    output_len: usize,
}

/// Per-round cache of hash-verified creating-tx facts.
///
/// A chain-legal transaction can place ~597 KiB in witnesses, outputs, or
/// `outputs_data`. The raw payload is hash-checked, reduced to bounded facts,
/// and dropped before the next fetch.
#[derive(Default)]
struct TxCache {
    entries: Vec<([u8; 32], Option<CachedTx>)>,
    retained_bytes: usize,
}

impl TxCache {
    fn cached(&self, tx_hash: &[u8; 32]) -> Option<Option<CachedTx>> {
        self.entries
            .iter()
            .find(|(h, _)| h == tx_hash)
            .map(|(_, hit)| hit.clone())
    }

    fn remember(&mut self, tx_hash: [u8; 32], hit: Option<CachedTx>) {
        if self.cached(&tx_hash).is_none() {
            if let Some(facts) = &hit {
                self.retained_bytes = self.retained_bytes.saturating_add(facts.retained_bytes());
            }
            self.entries.push((tx_hash, hit));
        }
    }

    fn can_retain(&self, extra: usize) -> bool {
        self.retained_bytes.saturating_add(extra) <= MAX_RETAINED_CACHE_BYTES
    }
}

impl CachedTx {
    fn retained_bytes(&self) -> usize {
        let mut total = self.inputs.len().saturating_mul(36);
        for output in &self.outputs {
            total = total.saturating_add(
                output
                    .output
                    .as_ref()
                    .map(|o| o.as_slice().len())
                    .unwrap_or(0),
            );
            total = total.saturating_add(output.data.as_ref().map(|d| d.len()).unwrap_or(0));
        }
        total
    }
}

fn output_type_hash(output: &ckb_std::ckb_types::packed::CellOutputReader<'_>) -> Option<[u8; 32]> {
    output
        .type_()
        .to_opt()
        .map(|t| t.calc_script_hash().unpack())
}

/// Hash-check one fetched creating transaction and run `read` while the raw
/// payload is alive. The payload is dropped before this returns.
fn with_verified_tx<T>(
    tx_hash: &[u8; 32],
    read: impl FnOnce(u64, TransactionReader<'_>) -> T,
) -> core::result::Result<Option<T>, ProcessError> {
    let fetched = match host::get_transaction(tx_hash) {
        Ok(fetched) => fetched,
        Err(GetTxError::Missing) | Err(GetTxError::Unreadable) => return Ok(None),
        Err(GetTxError::Failed) => return Err(ProcessError::HostQueryFailed),
    };
    let block_number = fetched.block_number;
    let verified = {
        let Ok(reader) = TransactionReader::from_slice(&fetched.transaction) else {
            return Ok(None);
        };
        let actual: [u8; 32] = reader.calc_tx_hash().unpack();
        if &actual != tx_hash {
            None
        } else {
            Some(read(block_number, reader))
        }
    };
    Ok(verified)
}

fn extract_cached_tx(
    cache: &TxCache,
    block_number: u64,
    reader: TransactionReader<'_>,
) -> CachedTx {
    let raw = reader.raw();
    let input_len = raw.inputs().len();
    let output_len = raw.outputs().len();
    let input_bytes = input_len.saturating_mul(36);
    let inputs_complete = input_len <= MAX_RETAINED_INPUTS && cache.can_retain(input_bytes);
    let mut inputs = Vec::new();
    if inputs_complete {
        inputs.reserve(input_len);
        for input in raw.inputs().iter() {
            inputs.push(input.previous_output().to_entity());
        }
    }
    let outputs_complete =
        output_len <= MAX_CACHED_OUTPUTS && output_len == raw.outputs_data().len();
    let mut outputs = Vec::new();
    let mut retained = if inputs_complete { input_bytes } else { 0 };
    if outputs_complete {
        for (i, output) in raw.outputs().iter().enumerate() {
            let data = raw.outputs_data().get(i).expect("bounded");
            let cell_len = output.as_slice().len();
            let data_len = data.raw_data().len();
            let keep_output = cell_len <= MAX_CACHED_CELL_BYTES
                && cache.can_retain(retained.saturating_add(cell_len));
            let keep_data = data_len <= MAX_CACHED_CELL_BYTES
                && cache.can_retain(
                    retained
                        .saturating_add(if keep_output { cell_len } else { 0 })
                        .saturating_add(data_len),
                );
            if keep_output {
                retained = retained.saturating_add(cell_len);
            }
            if keep_data {
                retained = retained.saturating_add(data_len);
            }
            outputs.push(CachedOutput {
                output_len: cell_len,
                data_len,
                type_hash: output_type_hash(&output),
                output: keep_output.then(|| output.to_entity()),
                data: keep_data.then(|| data.raw_data().to_vec()),
            });
        }
    }
    CachedTx {
        block_number,
        inputs,
        outputs,
        inputs_complete,
        outputs_complete,
        input_len,
        output_len,
    }
}

/// Fetch, hash-check, and reduce one creating transaction to bounded facts.
///
/// `Ok(None)` means missing, unreadable, or hash / molecule failure.
fn load_cached_tx(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
) -> core::result::Result<Option<CachedTx>, ProcessError> {
    if let Some(hit) = cache.cached(tx_hash) {
        return Ok(hit);
    }
    let facts = match with_verified_tx(tx_hash, |block_number, reader| {
        extract_cached_tx(cache, block_number, reader)
    })? {
        Some(facts) => facts,
        None => {
            cache.remember(*tx_hash, None);
            return Ok(None);
        }
    };
    cache.remember(*tx_hash, Some(facts.clone()));
    Ok(Some(facts))
}

/// Read one previous out-point. Oversized input lists are not retained, so the
/// creating transaction is re-fetched and dropped before the caller continues.
fn creating_input(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    index: usize,
) -> core::result::Result<Option<OutPoint>, ProcessError> {
    let Some(facts) = load_cached_tx(cache, tx_hash)? else {
        return Ok(None);
    };
    if index >= facts.input_len {
        return Ok(None);
    }
    if facts.inputs_complete {
        return Ok(facts.inputs.get(index).cloned());
    }
    with_verified_tx(tx_hash, |_, reader| {
        reader
            .raw()
            .inputs()
            .get(index)
            .map(|input| input.previous_output().to_entity())
    })
    .map(|hit| hit.flatten())
}

struct OutputView {
    type_hash: Option<[u8; 32]>,
    output: Option<CellOutput>,
    data: Option<Vec<u8>>,
}

/// Resolve one creating-tx output. Small cells may come from the cache. A cell
/// that was too large to retain is copied for this lookup only; the raw payload
/// is dropped before this returns, and the copy is not stored in the cache.
fn creating_output(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    index: usize,
) -> core::result::Result<Option<OutputView>, ProcessError> {
    let Some(facts) = load_cached_tx(cache, tx_hash)? else {
        return Ok(None);
    };
    if index >= facts.output_len {
        return Ok(None);
    }
    if facts.outputs_complete {
        let Some(cached) = facts.outputs.get(index) else {
            return Ok(None);
        };
        if cached.output.is_some() && cached.data.is_some() {
            return Ok(Some(OutputView {
                type_hash: cached.type_hash,
                output: cached.output.clone(),
                data: cached.data.clone(),
            }));
        }
    }
    with_verified_tx(tx_hash, |_, reader| {
        let raw = reader.raw();
        let output = raw.outputs().get(index)?;
        let data = raw.outputs_data().get(index)?;
        Some(OutputView {
            type_hash: output_type_hash(&output),
            output: Some(output.to_entity()),
            data: Some(data.raw_data().to_vec()),
        })
    })
    .map(|hit| hit.flatten())
}

/// Byte-for-byte match of a live cell against its creating output.
///
/// Large blobs are compared from the raw payload and are not retained.
fn creating_output_matches(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    index: usize,
    output: &CellOutput,
    data: &[u8],
) -> core::result::Result<bool, ProcessError> {
    let Some(facts) = load_cached_tx(cache, tx_hash)? else {
        return Ok(false);
    };
    if index >= facts.output_len {
        return Ok(false);
    }
    if facts.outputs_complete {
        if let Some(cached) = facts.outputs.get(index) {
            if cached.output_len != output.as_slice().len() || cached.data_len != data.len() {
                return Ok(false);
            }
            if let (Some(cached_output), Some(cached_data)) = (&cached.output, &cached.data) {
                return Ok(
                    cached_output.as_slice() == output.as_slice() && cached_data.as_slice() == data
                );
            }
        }
    }
    let matched = with_verified_tx(tx_hash, |_, reader| {
        let raw = reader.raw();
        let Some(created) = raw.outputs().get(index) else {
            return false;
        };
        let Some(created_data) = raw.outputs_data().get(index) else {
            return false;
        };
        created.as_slice() == output.as_slice() && created_data.raw_data().as_ref() == data
    })?;
    Ok(matched.unwrap_or(false))
}

/// Residual provenance (audit P1 on simple-orderbook#2), checked off-chain.
///
/// A residual (`residual_seq > 0`) may inherit its `order_time` only when its
/// full lineage back to a first order (`residual_seq == 0 && order_time == 0`)
/// is verified:
/// - each creating transaction spends this Process's TYPE_ID state cell
/// - the specific output at `out_point.index` equals the live cell
/// - a parent Intention spent by that transaction matches user_lock, asset,
///   price/slippage/target, `residual_seq + 1`, and inherited `order_time`
/// - the root first order's confirmation height equals the residual's
///   `order_time`
///
/// Trust boundary: this is an off-chain filter. On-chain `Verify` still
/// accepts a settlement that a party submits directly, bypassing the
/// Sequencer. Transient host failures abort the SSRI round
/// ([`ProcessError::HostQueryFailed`]). Missing or unreadable history skips
/// the residual so an honest matching round is not permanently stuck.
fn residual_provenance_cell(
    cell: &IntentionCell,
    cache: &mut TxCache,
) -> core::result::Result<bool, ProcessError> {
    let Ok(output) = CellOutput::from_slice(&cell.output) else {
        return Ok(false);
    };
    let Ok(op) = OutPoint::from_slice(&cell.out_point) else {
        return Ok(false);
    };
    residual_provenance(&output, &cell.data, &op, cache)
}

fn residual_provenance(
    output: &CellOutput,
    data: &[u8],
    out_point: &OutPoint,
    cache: &mut TxCache,
) -> core::result::Result<bool, ProcessError> {
    let Ok(cid) = CidArgs::decode(&output.lock().args().raw_data()) else {
        return Ok(false);
    };
    let Ok(payload) = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data) else {
        return Ok(false);
    };
    if payload.residual_seq == 0 {
        return Ok(payload.order_time == 0);
    }
    if payload.order_time == 0 || payload.residual_seq > MAX_RESIDUAL_SEQ {
        return Ok(false);
    }
    verify_residual_lineage(output, data, out_point, &cid, &payload, cache, 0)
}

fn verify_residual_lineage(
    output: &CellOutput,
    data: &[u8],
    out_point: &OutPoint,
    cid: &CidArgs,
    payload: &simple_orderbook_policy::PayloadV0,
    cache: &mut TxCache,
    depth: u64,
) -> core::result::Result<bool, ProcessError> {
    if depth > MAX_RESIDUAL_SEQ {
        return Ok(false);
    }
    let tx_hash: [u8; 32] = out_point.tx_hash().unpack();
    let index: u32 = out_point.index().unpack();
    if !creating_output_matches(cache, &tx_hash, index as usize, output, data)? {
        return Ok(false);
    }
    let Some(created_tx) = load_cached_tx(cache, &tx_hash)? else {
        return Ok(false);
    };
    let Ok(created_cid) = CidArgs::decode(&output.lock().args().raw_data()) else {
        return Ok(false);
    };
    if created_cid.process_type_hash != cid.process_type_hash {
        return Ok(false);
    }
    let Some((spends_state, parent)) = scan_creating_inputs(
        &tx_hash,
        created_tx.input_len,
        &cid.process_type_hash,
        output,
        cid,
        payload,
        cache,
    )?
    else {
        return Ok(false);
    };
    if !spends_state {
        return Ok(false);
    }
    let Some(parent) = parent else {
        return Ok(false);
    };
    if parent.payload.residual_seq == 0 {
        return Ok(parent.payload.order_time == 0 && payload.order_time == parent.confirm_height);
    }
    // Parent residual: recurse.
    verify_residual_lineage(
        &parent.output,
        &parent.data,
        &parent.out_point,
        &parent.cid,
        &parent.payload,
        cache,
        depth + 1,
    )
}

struct ParentHit {
    output: CellOutput,
    data: Vec<u8>,
    out_point: OutPoint,
    cid: CidArgs,
    payload: simple_orderbook_policy::PayloadV0,
    confirm_height: u64,
}

fn child_asset_hash(output: &CellOutput) -> [u8; 32] {
    match output.type_().to_opt() {
        Some(t) => t.calc_script_hash().unpack(),
        None => CKB_TYPE_HASH,
    }
}

fn scan_creating_inputs(
    tx_hash: &[u8; 32],
    input_len: usize,
    process_type_hash: &[u8; 32],
    child_output: &CellOutput,
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    cache: &mut TxCache,
) -> core::result::Result<Option<(bool, Option<ParentHit>)>, ProcessError> {
    let child_asset = child_asset_hash(child_output);
    let mut spends_state = false;
    let mut parent = None;
    for i in 0..input_len {
        let Some(prev) = creating_input(cache, tx_hash, i)? else {
            return Ok(None);
        };
        let prev_hash: [u8; 32] = prev.tx_hash().unpack();
        let prev_index: u32 = prev.index().unpack();
        let Some(prev_tx) = load_cached_tx(cache, &prev_hash)? else {
            continue;
        };
        let Some(prev_out) = creating_output(cache, &prev_hash, prev_index as usize)? else {
            continue;
        };
        if !spends_state && prev_out.type_hash.as_ref() == Some(process_type_hash) {
            spends_state = true;
        }
        if parent.is_none() {
            let (Some(out), Some(data)) = (prev_out.output.as_ref(), prev_out.data.as_ref()) else {
                continue;
            };
            if let Ok(parent_cid) = CidArgs::decode(&out.lock().args().raw_data()) {
                if parent_cid.process_type_hash == child_cid.process_type_hash
                    && parent_cid.entry.user_lock == child_cid.entry.user_lock
                {
                    if let Ok(parent_payload) =
                        simple_orderbook_policy::decode_payload_v0(&parent_cid.entry.payload.data)
                    {
                        let seq_ok = parent_payload
                            .residual_seq
                            .checked_add(1)
                            .map(|s| s == child_payload.residual_seq)
                            .unwrap_or(false);
                        let terms_ok = parent_payload.target == child_payload.target
                            && parent_payload.price == child_payload.price
                            && parent_payload.slippage_bps == child_payload.slippage_bps;
                        if seq_ok && terms_ok {
                            let out = out.clone();
                            if child_asset_hash(&out) == child_asset {
                                let expected_time = if parent_payload.order_time != 0 {
                                    Some(parent_payload.order_time)
                                } else if parent_payload.residual_seq == 0 {
                                    Some(prev_tx.block_number)
                                } else {
                                    None
                                };
                                if expected_time == Some(child_payload.order_time) {
                                    parent = Some(ParentHit {
                                        output: out,
                                        data: data.clone(),
                                        out_point: prev.clone(),
                                        cid: parent_cid,
                                        payload: parent_payload,
                                        confirm_height: prev_tx.block_number,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        if spends_state && parent.is_some() {
            break;
        }
    }
    Ok(Some((spends_state, parent)))
}

/// One live Intention resolved for this round.
struct LiveOrder {
    out_point: OutPoint,
    open: simple_orderbook_policy::OpenOrder,
    /// Packed Intention lock identity (code_hash / hash_type) for the residual.
    lock_code_hash: [u8; 32],
    lock_hash_type: u8,
    type_script: Option<Script>,
}

/// SSRI handler for `Process.assemble`.
///
/// Context from argv[1] (argv-only; missing slot returns `ReadFailed`).
/// Stdout: empty = none (skip this round); otherwise a complete molecule
/// `Transaction` (`inputs`, `outputs`, `outputs_data`, `cell_deps`,
/// `header_deps`, `witnesses`).
///
/// The returned transaction is the canonical settlement for the fed Intentions
/// and is sized so that the state cell pays exactly the miner fee its own
/// length requires. The host may merge `cell_deps` and then top the state
/// recreate up to the final fee; on-chain Verify re-plans with the fee the
/// transaction actually pays.
pub fn assemble_handler(
    _src: &SsriSource,
    args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let raw = read_assemble_context(args)?;
    let ctx = decode_context(&raw)?;
    if ctx.selected.is_empty() {
        return Ok(Vec::new());
    }

    // One Process per round.
    let mut process_type_hash: Option<[u8; 32]> = None;
    for cell in &ctx.selected {
        let output = CellOutput::from_slice(&cell.output).map_err(|_| ProcessError::ReadFailed)?;
        let cid = CidArgs::decode(&output.lock().args().raw_data())
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        match process_type_hash {
            Some(expected) if cid.process_type_hash != expected => {
                return Err(ProcessError::IncompatibleBatch)
            }
            None => process_type_hash = Some(cid.process_type_hash),
            _ => {}
        }
    }
    let process_type_hash = process_type_hash.ok_or(ProcessError::IncompatibleBatch)?;
    let (process_op, process_cell) = find_process_state(process_type_hash)?;

    let expected_cid = ProcessLockArgs::decode(&process_cell.output.lock().args().raw_data())
        .map_err(|_| ProcessError::ProcessLockArgsInvalid)?;
    let process_lock_code: [u8; 32] = process_cell.output.lock().code_hash().unpack();
    let state = simple_orderbook_policy::decode_state(&process_cell.data)
        .map_err(|_| ProcessError::ReadFailed)?;

    let live = load_live_orders(
        &ctx.selected,
        &process_type_hash,
        &expected_cid,
        &process_lock_code,
    )?;
    if live.len() < 2 {
        return Ok(Vec::new());
    }

    let process_cap: u64 = process_cell.output.capacity().unpack();
    let process_occupied = cell_occupied(&process_cell.output, process_cell.data.len())
        .ok_or(ProcessError::ReadFailed)?;
    let orders: Vec<_> = live.iter().map(|l| l.open.clone()).collect();

    // Miner fee depends on the transaction length, which depends on the plan.
    // The plan's shape never reads the fee (it is decided against
    // `MINER_FEE_RESERVE`) and capacities are fixed-width, so the second pass
    // already builds the final transaction: this converges in at most two
    // passes, and the round is skipped only when no plan exists at all.
    let mut miner_fee = fee_from_tx_molecule_len(INITIAL_TX_LEN);
    for _ in 0..MAX_FEE_PASSES {
        let input = SettleInput {
            state: state.clone(),
            orders: orders.clone(),
            process_capacity: process_cap,
            process_occupied,
            miner_fee,
        };
        let Some(plan) = plan_settlement(&input) else {
            return Ok(Vec::new());
        };
        let tx = build_tx(&process_op, &live, &plan, &process_cell, &state)?;
        let fee = fee_from_tx_molecule_len(tx.as_slice().len() as u64);
        if fee == miner_fee {
            return Ok(tx.as_slice().to_vec());
        }
        miner_fee = fee;
    }
    Ok(Vec::new())
}

/// Occupied capacity of a cell, or `None` when its type script is malformed.
fn cell_occupied(output: &CellOutput, data_len: usize) -> Option<u64> {
    let type_args = match output.type_().to_opt() {
        Some(t) => Some(packed_script_args_len(t.as_slice())?),
        None => None,
    };
    Some(occupied_capacity_shannons(
        output.lock().args().raw_data().len(),
        type_args,
        data_len,
    ))
}

/// Resolve the fed Intentions against live cells. Anything that is no longer a
/// valid orderbook Intention of this Process is dropped and stays live
/// (grill 8.3).
fn load_live_orders(
    selected: &[IntentionCell],
    process_type_hash: &[u8; 32],
    expected_cid: &ProcessLockArgs,
    process_lock_code: &[u8; 32],
) -> core::result::Result<Vec<LiveOrder>, ProcessError> {
    let mut live = Vec::with_capacity(selected.len());
    let mut cache = TxCache::default();
    for (feed_seq, cell) in selected.iter().enumerate() {
        let Ok(op) = OutPoint::from_slice(&cell.out_point) else {
            continue;
        };
        let Ok(item) = host::get_cell_by_out_point(&op) else {
            continue; // spent or unknown since the scan: leave it live
        };
        // Context must agree with the live cell we actually match on.
        if cell.output.as_slice() != item.output.as_slice()
            || cell.data.as_slice() != item.data.as_slice()
        {
            continue;
        }
        let lock = item.output.lock();
        let Ok(cid) = CidArgs::decode(&lock.args().raw_data()) else {
            continue;
        };
        if &cid.process_type_hash != process_type_hash {
            continue;
        }
        let code_hash: [u8; 32] = lock.code_hash().unpack();
        let hash_type: u8 = lock.hash_type().into();
        if !expected_cid.matches_intention_lock(&code_hash, hash_type) {
            continue;
        }
        let capacity: u64 = item.output.capacity().unpack();
        let type_script = item.output.type_().to_opt();
        let reason = classify_live_intention_excluding(
            &lock,
            capacity,
            type_script.as_ref(),
            &item.data,
            Some(process_lock_code),
        );
        if reason != FILTER_ACCEPTED {
            continue;
        }
        let Ok(payload) = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data)
        else {
            continue;
        };
        if !residual_provenance(&item.output, &item.data, &op, &mut cache)? {
            continue; // unverified residual: stays live, never matched
        }
        let Some(occupied) = cell_occupied(&item.output, item.data.len()) else {
            continue;
        };
        let (current_asset, amount_min) = match &type_script {
            Some(t) => {
                let hash: [u8; 32] = t.calc_script_hash().unpack();
                let amount = simple_orderbook_policy::parse_xudt_amount(&item.data).unwrap_or(0);
                (hash, amount)
            }
            None => (CKB_TYPE_HASH, u128::from(capacity.saturating_sub(occupied))),
        };
        if amount_min == 0 {
            continue;
        }
        live.push(LiveOrder {
            out_point: op,
            open: simple_orderbook_policy::OpenOrder {
                index: feed_seq,
                payload,
                current_asset,
                amount_min,
                confirmation_block_number: cell.confirmation_block_number,
                feed_seq: feed_seq as u32,
                lock_args: lock.args().raw_data().to_vec(),
                user_lock: cid.entry.user_lock.clone(),
                capacity,
                type_script: type_script.as_ref().map(|t| t.as_slice().to_vec()),
                occupied_capacity: occupied,
            },
            lock_code_hash: code_hash,
            lock_hash_type: hash_type,
            type_script,
        });
    }
    Ok(live)
}

/// Build the settlement transaction in plan order: state recreate first, then
/// payments, residuals and fee cells, one empty witness per input.
fn build_tx(
    process_op: &OutPoint,
    live: &[LiveOrder],
    plan: &SettlementPlan,
    process_cell: &HostCell,
    state: &simple_orderbook_policy::OrderbookState,
) -> core::result::Result<Transaction, ProcessError> {
    let mut inputs = Vec::with_capacity(plan.spend_indices.len() + 1);
    inputs.push(
        CellInput::new_builder()
            .previous_output(process_op.clone())
            .build(),
    );
    for &idx in &plan.spend_indices {
        inputs.push(
            CellInput::new_builder()
                .previous_output(live[idx].out_point.clone())
                .build(),
        );
    }
    let (outputs, outputs_data) = build_settlement_outputs(live, plan, process_cell, state)?;
    let witnesses: Vec<Bytes> = (0..inputs.len()).map(|_| Bytes::default()).collect();
    Ok(Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(inputs.pack())
                .outputs(outputs.pack())
                .outputs_data(outputs_data.into_iter().map(Bytes::from).pack())
                .build(),
        )
        .witnesses(witnesses.pack())
        .build())
}

fn output_data(asset: [u8; 32], amount_min: u128) -> Vec<u8> {
    if asset == CKB_TYPE_HASH {
        Vec::new()
    } else {
        simple_orderbook_policy::encode_xudt_amount(amount_min)
    }
}

fn build_settlement_outputs(
    live: &[LiveOrder],
    plan: &SettlementPlan,
    process_cell: &HostCell,
    state: &simple_orderbook_policy::OrderbookState,
) -> core::result::Result<(Vec<CellOutput>, Vec<Vec<u8>>), ProcessError> {
    let mut outputs = Vec::with_capacity(plan.outputs.len());
    let mut outputs_data = Vec::with_capacity(plan.outputs.len());

    for out in &plan.outputs {
        match out {
            SettlementOutput::ProcessRecreate { capacity } => {
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(process_cell.output.lock());
                if let Some(t) = process_cell.output.type_().to_opt() {
                    builder = builder.type_(Some(t).pack());
                }
                outputs.push(builder.build());
                outputs_data.push(process_cell.data.clone());
            }
            SettlementOutput::Payment {
                user_lock,
                asset,
                amount_min,
                capacity,
                type_script,
                ..
            } => {
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(packed_user_lock(user_lock)?);
                if let Some(ts) = type_script {
                    let typ = Script::from_slice(ts).map_err(|_| ProcessError::ReadFailed)?;
                    builder = builder.type_(Some(typ).pack());
                }
                outputs.push(builder.build());
                outputs_data.push(output_data(*asset, *amount_min));
            }
            SettlementOutput::Residual {
                from_index,
                lock_args,
                amount_min,
                asset,
                capacity,
                ..
            } => {
                let src = &live[*from_index];
                let lock = Script::new_builder()
                    .code_hash(
                        Byte32::from_slice(&src.lock_code_hash)
                            .map_err(|_| ProcessError::ReadFailed)?,
                    )
                    .hash_type(src.lock_hash_type)
                    .args(Bytes::from(lock_args.clone()))
                    .build();
                let mut builder = CellOutput::new_builder().capacity(*capacity).lock(lock);
                if *asset != CKB_TYPE_HASH {
                    if let Some(t) = &src.type_script {
                        builder = builder.type_(Some(t.clone()).pack());
                    }
                }
                outputs.push(builder.build());
                outputs_data.push(output_data(*asset, *amount_min));
            }
            SettlementOutput::XudtFee {
                amount_min,
                asset,
                capacity,
                type_script,
            } => {
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(packed_user_lock(&state.xudt_fee_lock)?);
                if let Some(ts) = type_script {
                    let typ = Script::from_slice(ts).map_err(|_| ProcessError::ReadFailed)?;
                    builder = builder.type_(Some(typ).pack());
                }
                outputs.push(builder.build());
                outputs_data.push(output_data(*asset, *amount_min));
            }
        }
    }
    Ok((outputs, outputs_data))
}

fn packed_user_lock(script: &cid_protocol::Script) -> core::result::Result<Script, ProcessError> {
    if !simple_orderbook_policy::is_supported_script_hash_type(script.hash_type) {
        return Err(ProcessError::BeneficiaryMissing);
    }
    Ok(Script::new_builder()
        .code_hash(Byte32::from_slice(&script.code_hash).map_err(|_| ProcessError::ReadFailed)?)
        .hash_type(script.hash_type)
        .args(Bytes::from(script.args.clone()))
        .build())
}

fn read_assemble_context(args: SsriArgs) -> core::result::Result<Vec<u8>, ProcessError> {
    let args = args.with_offset(1);
    if args.len() >= 1 {
        return args
            .as_bytes(0)
            .map(|b| b.to_vec())
            .map_err(|_| ProcessError::ReadFailed);
    }
    Err(ProcessError::ReadFailed)
}

/// Locate the live Process state cell whose TYPE_ID script hash equals
/// `process_type_hash`. Matches indexer page metadata before loading live data.
fn find_process_state(
    process_type_hash: [u8; 32],
) -> core::result::Result<(OutPoint, HostCell), ProcessError> {
    let search_key = SearchKey {
        script: IndexerScript {
            code_hash: TYPE_ID_CODE_HASH,
            hash_type: 1, // ScriptHashType::Type
            args: Vec::new(),
        },
        script_type: ScriptType::Type,
        script_search_mode: None, // prefix default
        filter: None,
        with_data: Some(false),
        group_by_transaction: None,
    };
    let mut cursor: Vec<u8> = Vec::new();
    loop {
        let page = host::get_cells_by_search_key(&search_key, IndexerOrder::Asc, 16, &cursor)?;
        if page.objects.is_empty() {
            break;
        }
        for cell in &page.objects {
            let Some(ref typ) = cell.output.type_ else {
                continue;
            };
            let hash = indexer_script_hash(typ)?;
            if hash != process_type_hash {
                continue;
            }
            let op = OutPoint::new_builder()
                .tx_hash(
                    Byte32::from_slice(&cell.out_point.tx_hash)
                        .map_err(|_| ProcessError::HostQueryFailed)?,
                )
                .index(cell.out_point.index)
                .build();
            let live = host::get_cell_by_out_point(&op)?;
            return Ok((op, live));
        }
        if page.last_cursor.is_empty() || page.last_cursor == cursor {
            break;
        }
        cursor = page.last_cursor;
    }
    Err(ProcessError::ReadFailed)
}

fn indexer_script_hash(script: &IndexerScript) -> core::result::Result<[u8; 32], ProcessError> {
    let code_hash =
        Byte32::from_slice(&script.code_hash).map_err(|_| ProcessError::HostQueryFailed)?;
    let packed = Script::new_builder()
        .code_hash(code_hash)
        .hash_type(script.hash_type)
        .args(Bytes::from(script.args.clone()))
        .build();
    Ok(packed.calc_script_hash().unpack())
}

fn read_handle_args(
    args: SsriArgs,
) -> core::result::Result<(Vec<u8>, Vec<IntentionCell>), ProcessError> {
    let args = args.with_offset(1);
    if args.len() >= 2 {
        let context = args
            .as_bytes(0)
            .map_err(|_| ProcessError::ReadFailed)?
            .to_vec();
        let intentions_raw = args
            .as_bytes(1)
            .map_err(|_| ProcessError::ReadFailed)?
            .to_vec();
        let intentions =
            decode_intention_list(&intentions_raw).map_err(|_| ProcessError::ReadFailed)?;
        return Ok((context, intentions));
    }
    Err(ProcessError::ReadFailed)
}

fn read_stdin() -> core::result::Result<Vec<u8>, ProcessError> {
    read_stdin_capped(HANDLE_STDIN_MAX)
}

fn read_stdin_capped(max: usize) -> core::result::Result<Vec<u8>, ProcessError> {
    // Accept exactly `max` bytes; reject only payloads larger than `max`.
    read_capped_from(max, |dst| {
        ckb_std::syscalls::read(0, dst).map_err(|_| cid_intention_filter::CappedReadError::Read)
    })
    .map_err(|_| ProcessError::ReadFailed)
}
