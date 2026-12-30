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
    Order as IndexerOrder, Script as IndexerScript, ScriptType, SearchKey, SearchKeyFilter,
};
use ckb_std::ckb_types::packed::{
    Byte32, Bytes, CellInput, CellOutput, OutPoint, RawTransaction, Script, Transaction,
    TransactionReader,
};
use ckb_std::ckb_types::prelude::*;
use serde::{Deserialize, Serialize};
use simple_orderbook_policy::{
    effective_order_time, fee_from_tx_molecule_len, find_pair, occupied_capacity_shannons,
    packed_script_args_len, plan_settlement, MatchSide, OrderbookState, ProcessLockArgs,
    SettleInput, SettlementOutput, SettlementPlan, TradingPair, CKB_TYPE_HASH,
    FEE_RATE_DEFAULT_PERMILLE, SETTLE_MAX_ORDERS,
};

/// Scan cap for one tick. Handle streams the full live set; this is not a
/// per-call selected-order limit. Settlement still spends at most
/// [`SETTLE_MAX_ORDERS`] Intentions.
const MAX_INTENTIONS: u32 = u32::MAX;
/// Upper bound on Intentions per `Process.handle` call (grill 9.24: a maximum,
/// not a fixed count).
const HANDLE_SIZE: u32 = 4;
/// First-pass transaction size guess for the miner-fee fixed point.
const INITIAL_TX_LEN: u64 = 2048;
/// Passes allowed before giving up on a self-consistent miner fee.
const MAX_FEE_PASSES: usize = 4;
/// `HandleResult.assemble`: keep scanning. Orderbook cannot prove later
/// Intentions cannot improve the match, so this is the default.
const ASSEMBLE_CONTINUE: u8 = 0;

/// One Intention retained as the current best bid or ask on a market.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct KeptIntention {
    pub feed_seq: u32,
    pub cell: IntentionCell,
}

/// Best bid and best ask kept for one trading pair. Each side holds at most
/// one Intention so context size stays bounded.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MarketBook {
    pub base: [u8; 32],
    pub quote: [u8; 32],
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub bid: Vec<KeptIntention>,
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub ask: Vec<KeptIntention>,
}

/// Process-internal round context (opaque to the sequencer; serde_molecule table).
/// Size stays bounded by the State pair list: at most one bid and one ask per
/// market, plus the next feed sequence.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RoundContext {
    pub next_feed_seq: u32,
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub books: Vec<MarketBook>,
}

/// `Process.handle` stdout (serde_molecule table, `is_struct = false`).
/// `context` is molecule `Bytes`, not a dynvec of `u8`.
#[derive(Clone, Debug)]
pub struct HandleResult {
    pub context: Vec<u8>,
    /// `0` = continue scanning; `1` = enter Assemble early.
    pub assemble: u8,
}

fn encode_bytes_field(bytes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + bytes.len());
    out.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
    out.extend_from_slice(bytes);
    out
}

fn encode_handle_result_table(result: &HandleResult) -> Vec<u8> {
    let parts = [encode_bytes_field(&result.context), alloc::vec![result.assemble]];
    let header_len = parts.len() + 1;
    let mut header = alloc::vec![0u32; header_len];
    let mut offset = (header_len * 4) as u32;
    for i in 1..header_len {
        header[i] = offset;
        offset = offset.saturating_add(parts[i - 1].len() as u32);
    }
    header[0] = offset;
    let mut out = Vec::with_capacity(offset as usize);
    for item in header {
        out.extend_from_slice(&item.to_le_bytes());
    }
    for part in parts {
        out.extend_from_slice(&part);
    }
    out
}

fn decode_handle_result_table(bytes: &[u8]) -> Option<HandleResult> {
    if bytes.len() < 12 {
        return None;
    }
    let full = u32::from_le_bytes(bytes[0..4].try_into().ok()?) as usize;
    if full != bytes.len() {
        return None;
    }
    let off0 = u32::from_le_bytes(bytes[4..8].try_into().ok()?) as usize;
    let off1 = u32::from_le_bytes(bytes[8..12].try_into().ok()?) as usize;
    if off0 != 12 || off1 <= off0 || off1 >= full {
        return None;
    }
    // `assemble` is a single `u8`. A `RoundContext` dynvec field is at least 4 bytes.
    if full - off1 != 1 {
        return None;
    }
    let field0 = &bytes[off0..off1];
    if field0.len() < 4 {
        return None;
    }
    let len = u32::from_le_bytes(field0[0..4].try_into().ok()?) as usize;
    if field0.len() != 4 + len {
        return None;
    }
    Some(HandleResult {
        context: field0[4..].to_vec(),
        assemble: bytes[off1],
    })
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

fn encode_handle_result(ctx: &RoundContext) -> core::result::Result<Vec<u8>, ProcessError> {
    let result = HandleResult {
        context: encode_context(ctx)?,
        assemble: ASSEMBLE_CONTINUE,
    };
    Ok(encode_handle_result_table(&result))
}

/// Accept `new_context` bytes, a previous `HandleResult`, or a raw
/// `RoundContext`. The pinned executor forwards handle stdout unchanged.
fn decode_round_context(bytes: &[u8]) -> core::result::Result<RoundContext, ProcessError> {
    if bytes.is_empty() {
        return Ok(RoundContext::default());
    }
    if let Some(result) = decode_handle_result_table(bytes) {
        if result.assemble <= 1 {
            if let Ok(ctx) = decode_context(&result.context) {
                return Ok(ctx);
            }
        }
    }
    decode_context(bytes)
}

fn context_is_empty(ctx: &RoundContext) -> bool {
    ctx.books
        .iter()
        .all(|book| book.bid.is_empty() && book.ask.is_empty())
}

fn kept_cells(ctx: &RoundContext) -> Vec<KeptIntention> {
    let mut kept = Vec::new();
    for book in &ctx.books {
        if let Some(bid) = book.bid.first() {
            kept.push(bid.clone());
        }
        if let Some(ask) = book.ask.first() {
            kept.push(ask.clone());
        }
    }
    kept.sort_by_key(|item| item.feed_seq);
    kept
}

/// SSRI handler for `Process.init_state`.
///
/// A canonical [`OrderbookState`] is accepted only when it round-trips
/// byte-for-byte. Other input (including empty stdin and a bare instance
/// salt) selects the generic default: 25-block timeout, no trading pairs,
/// empty fee lock, and a 3‰ fee. Testnet markets must be supplied as
/// canonical state bytes.
/// Stdout: **only** the initial Process state cell data.
pub fn init_state_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let stdin = read_stdin()?;
    if let Ok(state) = simple_orderbook_policy::decode_state(&stdin) {
        let encoded =
            simple_orderbook_policy::encode_state(&state).map_err(|_| ProcessError::ReadFailed)?;
        if encoded == stdin {
            return Ok(encoded);
        }
    }
    simple_orderbook_policy::encode_state(&default_state()?).map_err(|_| ProcessError::ReadFailed)
}

fn default_state() -> Result<OrderbookState, ProcessError> {
    Ok(OrderbookState {
        timeout_blocks: 25,
        xudt_fee_lock: cid_protocol::Script {
            code_hash: [0u8; 32],
            hash_type: 0,
            args: Vec::new(),
        },
        pairs: Vec::new(),
        fee_rate_permille: FEE_RATE_DEFAULT_PERMILLE,
    })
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
/// Stdout: serde_molecule `HandleResult { context, assemble }`.
///
/// Handle streams every fed chunk. Context keeps, per market, the best bid
/// and best ask so a later crossing order can still meet an earlier resting
/// order. `assemble` stays 0: a later Intention can always be a better match,
/// so the backend scans the full set and then assembles.
///
/// Residuals are provenance-checked via host `get_transaction` (lineage back
/// to a first order). Unverified or unreadable residuals are skipped;
/// transient host errors abort the round. Requires a real host
/// (`handle_with_host`) to load Process state and residual history.
///
/// Invalid / non-orderbook Intentions are not kept and stay live (grill 2.6 /
/// 2.11 / 2.17).
pub fn handle_handler(
    _src: &SsriSource,
    args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let (context_bytes, intentions) = read_handle_args(args)?;
    let mut ctx = decode_round_context(&context_bytes)?;
    let mut cache = TxCache::default();
    let mut loaded: Option<([u8; 32], OrderbookState)> = None;
    for cell in &intentions {
        let feed_seq = ctx.next_feed_seq;
        ctx.next_feed_seq = ctx.next_feed_seq.saturating_add(1);
        if !is_selectable(cell) {
            continue; // stays live
        }
        if !residual_provenance_cell(cell, &mut cache)? {
            continue; // unverified residual: stays live, never matched
        }
        let Some((process_type_hash, current_asset, payload)) = intention_market_fields(cell)
        else {
            continue;
        };
        if loaded.is_none() {
            let (_, process_cell) = find_process_state(process_type_hash)?;
            let state = simple_orderbook_policy::decode_state(&process_cell.data)
                .map_err(|_| ProcessError::ReadFailed)?;
            loaded = Some((process_type_hash, state));
        }
        let Some((expected_hash, state)) = loaded.as_ref() else {
            continue;
        };
        if process_type_hash != *expected_hash {
            continue;
        }
        consider_intention(&mut ctx, cell, feed_seq, current_asset, &payload, state);
    }
    encode_handle_result(&ctx)
}

fn intention_market_fields(
    cell: &IntentionCell,
) -> Option<([u8; 32], [u8; 32], simple_orderbook_policy::PayloadV0)> {
    let output = CellOutput::from_slice(&cell.output).ok()?;
    let cid = CidArgs::decode(&output.lock().args().raw_data()).ok()?;
    let payload = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).ok()?;
    let current = match output.type_().to_opt() {
        Some(t) => t.calc_script_hash().unpack(),
        None => CKB_TYPE_HASH,
    };
    Some((cid.process_type_hash, current, payload))
}

fn consider_intention(
    ctx: &mut RoundContext,
    cell: &IntentionCell,
    feed_seq: u32,
    current_asset: [u8; 32],
    payload: &simple_orderbook_policy::PayloadV0,
    state: &OrderbookState,
) {
    let target = simple_orderbook_policy::type_hash_of_target(&payload.target);
    let Some(pair) = find_pair(state, &current_asset, &target) else {
        return;
    };
    let side = if current_asset == pair.base && target == pair.quote {
        MatchSide::SellBase
    } else if current_asset == pair.quote && target == pair.base {
        MatchSide::BuyBase
    } else {
        return;
    };
    let book = market_book_mut(ctx, pair);
    let kept = KeptIntention {
        feed_seq,
        cell: cell.clone(),
    };
    match side {
        MatchSide::BuyBase => {
            if book
                .bid
                .first()
                .map(|current| bid_kept_better(&kept, current))
                .unwrap_or(true)
            {
                book.bid.clear();
                book.bid.push(kept);
            }
        }
        MatchSide::SellBase => {
            if book
                .ask
                .first()
                .map(|current| ask_kept_better(&kept, current))
                .unwrap_or(true)
            {
                book.ask.clear();
                book.ask.push(kept);
            }
        }
    }
}

fn market_book_mut<'a>(ctx: &'a mut RoundContext, pair: &TradingPair) -> &'a mut MarketBook {
    if let Some(index) = ctx
        .books
        .iter()
        .position(|book| book.base == pair.base && book.quote == pair.quote)
    {
        return &mut ctx.books[index];
    }
    ctx.books.push(MarketBook {
        base: pair.base,
        quote: pair.quote,
        bid: Vec::new(),
        ask: Vec::new(),
    });
    let last = ctx.books.len() - 1;
    &mut ctx.books[last]
}

fn kept_price_time(kept: &KeptIntention) -> Option<(u128, u64)> {
    let output = CellOutput::from_slice(&kept.cell.output).ok()?;
    let cid = CidArgs::decode(&output.lock().args().raw_data()).ok()?;
    let payload = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).ok()?;
    Some((
        payload.price,
        effective_order_time(payload.order_time, kept.cell.confirmation_block_number),
    ))
}

fn bid_kept_better(candidate: &KeptIntention, current: &KeptIntention) -> bool {
    let Some((price, time)) = kept_price_time(candidate) else {
        return false;
    };
    let Some((cur_price, cur_time)) = kept_price_time(current) else {
        return true;
    };
    price > cur_price
        || (price == cur_price && time < cur_time)
        || (price == cur_price && time == cur_time && candidate.feed_seq < current.feed_seq)
}

fn ask_kept_better(candidate: &KeptIntention, current: &KeptIntention) -> bool {
    let Some((price, time)) = kept_price_time(candidate) else {
        return false;
    };
    let Some((cur_price, cur_time)) = kept_price_time(current) else {
        return true;
    };
    price < cur_price
        || (price == cur_price && time < cur_time)
        || (price == cur_price && time == cur_time && candidate.feed_seq < current.feed_seq)
}

fn prices_cross(bid: &KeptIntention, ask: &KeptIntention) -> bool {
    match (kept_price_time(bid), kept_price_time(ask)) {
        (Some((bid_price, _)), Some((ask_price, _))) => bid_price >= ask_price,
        _ => false,
    }
}

/// Settlement spends at most [`SETTLE_MAX_ORDERS`] Intentions. Prefer markets
/// whose kept bid and ask already cross, then fill remaining slots.
fn settlement_window(ctx: &RoundContext) -> Vec<IntentionCell> {
    let kept = kept_cells(ctx);
    if kept.len() <= SETTLE_MAX_ORDERS {
        return kept.into_iter().map(|item| item.cell).collect();
    }
    let mut chosen: Vec<KeptIntention> = Vec::new();
    for book in &ctx.books {
        if chosen.len() >= SETTLE_MAX_ORDERS {
            break;
        }
        let (Some(bid), Some(ask)) = (book.bid.first(), book.ask.first()) else {
            continue;
        };
        if !prices_cross(bid, ask) {
            continue;
        }
        if chosen.len() + 2 > SETTLE_MAX_ORDERS {
            break;
        }
        chosen.push(bid.clone());
        chosen.push(ask.clone());
    }
    if chosen.len() < 2 {
        chosen = kept.into_iter().take(SETTLE_MAX_ORDERS).collect();
    } else {
        chosen.sort_by_key(|item| item.feed_seq);
    }
    chosen.into_iter().map(|item| item.cell).collect()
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

/// Input lists longer than this are walked in batches by re-fetching, so a
/// large out-point vector is never retained beside the next payload.
const MAX_RETAINED_INPUTS: usize = 32;
/// Out-points copied from one re-fetch when the input list was not retained.
const INPUT_SCAN_BATCH: usize = 32;
/// Output / data blobs larger than this are decoded from the raw payload and
/// are never copied into the round cache or into `ParentHit`.
const MAX_CACHED_CELL_BYTES: usize = 2048;
/// Per-output metadata is retained only up to this count. A longer output list
/// is re-read from the host for the specific index under check.
const MAX_CACHED_OUTPUTS: usize = 64;
/// Distinct creating transactions retained for one handle/assemble round.
/// Further histories are still hash-checked, but their facts are not stored.
const MAX_CACHED_TXS: usize = 48;
/// Cap on retained cache metadata, input out-points, and small cell copies.
const MAX_CACHE_BYTES: usize = 64 * 1024;
/// Header charged for every retained `CachedTx`, matching `retained_bytes`.
const CACHE_TX_HEADER_BYTES: usize = 64;
/// Bytes charged for one retained previous out-point.
const CACHE_INPUT_BYTES: usize = 36;
/// Bytes charged for one retained output metadata record.
const CACHE_OUTPUT_META_BYTES: usize = 48;

/// Lineage facts for one output. Bytes are kept only when both the output and
/// its data are small enough to retain.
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
/// and dropped before the next fetch. Entry count and metadata bytes are
/// capped so a high-fan-out history cannot fill the heap.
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
        if self.entries.len() >= MAX_CACHED_TXS || self.cached(&tx_hash).is_some() {
            return;
        }
        let extra = hit.as_ref().map(CachedTx::retained_bytes).unwrap_or(0);
        if self.retained_bytes.saturating_add(extra) > MAX_CACHE_BYTES {
            return;
        }
        self.retained_bytes = self.retained_bytes.saturating_add(extra);
        self.entries.push((tx_hash, hit));
    }

    fn can_retain(&self, extra: usize) -> bool {
        self.entries.len() < MAX_CACHED_TXS
            && self.retained_bytes.saturating_add(extra) <= MAX_CACHE_BYTES
    }
}

impl CachedTx {
    fn retained_bytes(&self) -> usize {
        let mut total = CACHE_TX_HEADER_BYTES
            .saturating_add(self.inputs.len().saturating_mul(CACHE_INPUT_BYTES));
        for output in &self.outputs {
            total = total.saturating_add(CACHE_OUTPUT_META_BYTES);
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

    /// Lengths only. Used when the round cache cannot store this history.
    fn lengths_only(&self) -> Self {
        Self {
            block_number: self.block_number,
            inputs: Vec::new(),
            outputs: Vec::new(),
            inputs_complete: false,
            outputs_complete: false,
            input_len: self.input_len,
            output_len: self.output_len,
        }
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
    let lengths_only = CachedTx {
        block_number,
        inputs: Vec::new(),
        outputs: Vec::new(),
        inputs_complete: false,
        outputs_complete: false,
        input_len,
        output_len,
    };
    // Reserve the same header `retained_bytes` charges. If even that does not
    // fit, keep only lengths so a refused store cannot leave a large CachedTx.
    let mut retained = CACHE_TX_HEADER_BYTES;
    if !cache.can_retain(retained) {
        return lengths_only;
    }
    let input_bytes = input_len.saturating_mul(CACHE_INPUT_BYTES);
    let inputs_complete =
        input_len <= MAX_RETAINED_INPUTS && cache.can_retain(retained.saturating_add(input_bytes));
    let mut inputs = Vec::new();
    if inputs_complete {
        inputs.reserve(input_len);
        for input in raw.inputs().iter() {
            inputs.push(input.previous_output().to_entity());
        }
        retained = retained.saturating_add(input_bytes);
    }
    let output_meta_bytes = output_len.saturating_mul(CACHE_OUTPUT_META_BYTES);
    let outputs_complete = output_len <= MAX_CACHED_OUTPUTS
        && output_len == raw.outputs_data().len()
        && cache.can_retain(retained.saturating_add(output_meta_bytes));
    let mut outputs = Vec::new();
    if outputs_complete {
        retained = retained.saturating_add(output_meta_bytes);
        for (i, output) in raw.outputs().iter().enumerate() {
            let data = raw.outputs_data().get(i).expect("bounded");
            let cell_len = output.as_slice().len();
            let data_len = data.raw_data().len();
            let keep = cell_len <= MAX_CACHED_CELL_BYTES
                && data_len <= MAX_CACHED_CELL_BYTES
                && cache.can_retain(retained.saturating_add(cell_len).saturating_add(data_len));
            if keep {
                retained = retained.saturating_add(cell_len).saturating_add(data_len);
            }
            outputs.push(CachedOutput {
                output_len: cell_len,
                data_len,
                type_hash: output_type_hash(&output),
                output: keep.then(|| output.to_entity()),
                data: keep.then(|| data.raw_data().to_vec()),
            });
        }
    }
    let facts = CachedTx {
        block_number,
        inputs,
        outputs,
        inputs_complete,
        outputs_complete,
        input_len,
        output_len,
    };
    debug_assert_eq!(facts.retained_bytes(), retained);
    facts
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
    if cache.cached(tx_hash).is_some() {
        Ok(Some(facts))
    } else {
        // The history was hash-checked, but the round cache is full. Return
        // only lengths so callers never hold an uncached ~64 KiB CachedTx.
        Ok(Some(facts.lengths_only()))
    }
}

fn cell_fits_cache(output_len: usize, data_len: usize) -> bool {
    output_len <= MAX_CACHED_CELL_BYTES && data_len <= MAX_CACHED_CELL_BYTES
}

/// Copy one batch of previous out-points. A retained input list is served from
/// the cache. A longer list is re-fetched once per batch and dropped before the
/// caller inspects the spent cells, so the creating payload is never held
/// beside the next `get_transaction` allocation.
fn creating_input_batch(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    start: usize,
    input_len: usize,
) -> core::result::Result<Option<Vec<OutPoint>>, ProcessError> {
    if start >= input_len {
        return Ok(Some(Vec::new()));
    }
    let end = start.saturating_add(INPUT_SCAN_BATCH).min(input_len);
    let Some(facts) = load_cached_tx(cache, tx_hash)? else {
        return Ok(None);
    };
    if facts.input_len != input_len || end > facts.input_len {
        return Ok(None);
    }
    if facts.inputs_complete {
        return Ok(Some(facts.inputs[start..end].to_vec()));
    }
    with_verified_tx(tx_hash, |_, reader| {
        let inputs = reader.raw().inputs();
        let mut batch = Vec::with_capacity(end - start);
        for index in start..end {
            let input = inputs.get(index)?;
            batch.push(input.previous_output().to_entity());
        }
        Some(batch)
    })
    .map(|hit| hit.flatten())
}

/// Byte-for-byte match of a live cell against its creating output.
///
/// A cache miss hash-checks the creating transaction once and compares from
/// that payload. Large blobs are never retained.
fn creating_output_matches(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    index: usize,
    output: &CellOutput,
    data: &[u8],
) -> core::result::Result<bool, ProcessError> {
    if let Some(facts) = cache.cached(tx_hash) {
        let Some(facts) = facts else {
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
                    return Ok(cached_output.as_slice() == output.as_slice()
                        && cached_data.as_slice() == data);
                }
            }
        }
        let matched = with_verified_tx(tx_hash, |_, reader| {
            output_bytes_match(reader, index, output, data)
        })?;
        return Ok(matched.unwrap_or(false));
    }
    let compared = with_verified_tx(tx_hash, |block_number, reader| {
        let facts = extract_cached_tx(cache, block_number, reader);
        let matched = index < facts.output_len && output_bytes_match(reader, index, output, data);
        (facts, matched)
    })?;
    let Some((facts, matched)) = compared else {
        cache.remember(*tx_hash, None);
        return Ok(false);
    };
    cache.remember(*tx_hash, Some(facts));
    Ok(matched)
}

fn output_bytes_match(
    reader: TransactionReader<'_>,
    index: usize,
    output: &CellOutput,
    data: &[u8],
) -> bool {
    let raw = reader.raw();
    let Some(created) = raw.outputs().get(index) else {
        return false;
    };
    let Some(created_data) = raw.outputs_data().get(index) else {
        return false;
    };
    created.as_slice() == output.as_slice() && created_data.raw_data().as_ref() == data
}

struct SpentInspect {
    type_hash: Option<[u8; 32]>,
    parent: Option<ParentHit>,
}

/// Inspect one spent output for the state-cell check and, when requested, the
/// parent match. Small cells are matched from cached copies. A large cell is
/// decoded from one hash-checked fetch; its bytes are dropped before return.
fn inspect_spent_output(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
    index: usize,
    out_point: &OutPoint,
    child_asset: [u8; 32],
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    want_parent: bool,
) -> core::result::Result<Option<SpentInspect>, ProcessError> {
    if let Some(facts) = cache.cached(tx_hash) {
        let Some(facts) = facts else {
            return Ok(None);
        };
        if index >= facts.output_len {
            return Ok(None);
        }
        if facts.outputs_complete {
            let Some(cached) = facts.outputs.get(index) else {
                return Ok(None);
            };
            if let (Some(output), Some(_data)) = (&cached.output, &cached.data) {
                let parent = if want_parent {
                    match_parent_cell(
                        &output.lock().args().raw_data(),
                        cached.type_hash.unwrap_or(CKB_TYPE_HASH),
                        child_asset,
                        child_cid,
                        child_payload,
                        facts.block_number,
                    )
                    .map(|(cid, payload)| ParentHit {
                        output: Some(output.clone()),
                        data: cached.data.clone(),
                        out_point: out_point.clone(),
                        cid: Some(cid.clone()),
                        payload,
                        confirm_height: facts.block_number,
                        asset_hash: child_asset,
                        process_type_hash: cid.process_type_hash,
                    })
                } else {
                    None
                };
                return Ok(Some(SpentInspect {
                    type_hash: cached.type_hash,
                    parent,
                }));
            }
            if !want_parent {
                return Ok(Some(SpentInspect {
                    type_hash: cached.type_hash,
                    parent: None,
                }));
            }
        }
        return inspect_spent_from_host(
            tx_hash,
            index,
            out_point,
            child_asset,
            child_cid,
            child_payload,
            want_parent,
        );
    }
    let inspected = with_verified_tx(tx_hash, |block_number, reader| {
        let facts = extract_cached_tx(cache, block_number, reader);
        let spent = read_spent_inspect(
            reader,
            block_number,
            index,
            out_point,
            child_asset,
            child_cid,
            child_payload,
            want_parent,
        );
        (facts, spent)
    })?;
    let Some((facts, spent)) = inspected else {
        cache.remember(*tx_hash, None);
        return Ok(None);
    };
    cache.remember(*tx_hash, Some(facts));
    Ok(spent)
}

fn inspect_spent_from_host(
    tx_hash: &[u8; 32],
    index: usize,
    out_point: &OutPoint,
    child_asset: [u8; 32],
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    want_parent: bool,
) -> core::result::Result<Option<SpentInspect>, ProcessError> {
    with_verified_tx(tx_hash, |block_number, reader| {
        read_spent_inspect(
            reader,
            block_number,
            index,
            out_point,
            child_asset,
            child_cid,
            child_payload,
            want_parent,
        )
    })
    .map(|hit| hit.flatten())
}

fn read_spent_inspect(
    reader: TransactionReader<'_>,
    block_number: u64,
    index: usize,
    out_point: &OutPoint,
    child_asset: [u8; 32],
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    want_parent: bool,
) -> Option<SpentInspect> {
    let raw = reader.raw();
    let output = raw.outputs().get(index)?;
    raw.outputs_data().get(index)?;
    let type_hash = output_type_hash(&output);
    let parent = if want_parent {
        let asset = type_hash.unwrap_or(CKB_TYPE_HASH);
        match_parent_cell(
            &output.lock().args().raw_data(),
            asset,
            child_asset,
            child_cid,
            child_payload,
            block_number,
        )
        .map(|(cid, payload)| {
            let output_len = output.as_slice().len();
            let data_len = raw
                .outputs_data()
                .get(index)
                .map(|data| data.raw_data().len())
                .unwrap_or(0);
            let keep = cell_fits_cache(output_len, data_len);
            ParentHit {
                output: keep.then(|| output.to_entity()),
                data: keep.then(|| {
                    raw.outputs_data()
                        .get(index)
                        .map(|data| data.raw_data().to_vec())
                        .unwrap_or_default()
                }),
                out_point: out_point.clone(),
                cid: keep.then_some(cid.clone()),
                payload,
                confirm_height: block_number,
                asset_hash: asset,
                process_type_hash: cid.process_type_hash,
            }
        })
    } else {
        None
    };
    Some(SpentInspect { type_hash, parent })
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
    verify_residual_lineage(output, data, out_point, &cid, &payload, cache)
}

/// Walk residual lineage iteratively. Each generation keeps only the current
/// cell fields; creating-tx facts are reduced to an input count and dropped
/// before the parent step.
fn verify_residual_lineage(
    output: &CellOutput,
    data: &[u8],
    out_point: &OutPoint,
    cid: &CidArgs,
    payload: &simple_orderbook_policy::PayloadV0,
    cache: &mut TxCache,
) -> core::result::Result<bool, ProcessError> {
    // Generation 0 borrows the caller's cell. Later parents are copied only
    // when both output and data fit in the 2 KiB cache bound.
    let mut owned_output: Option<CellOutput> = None;
    let mut owned_data: Option<Vec<u8>> = None;
    let mut owned_op: Option<OutPoint> = None;
    let mut owned_cid: Option<CidArgs> = None;
    let mut owned_payload: Option<simple_orderbook_policy::PayloadV0> = None;
    let mut owned_asset = child_asset_hash(output);
    let mut depth = 0u64;
    // Large parent bytes are decoded from the creating transaction and dropped
    // before the input scan. The next step therefore skips the live-cell match.
    let mut bytes_from_creating_tx = false;

    loop {
        if depth > MAX_RESIDUAL_SEQ {
            return Ok(false);
        }
        let current_op = owned_op.as_ref().unwrap_or(out_point);
        let current_cid = owned_cid.as_ref().unwrap_or(cid);
        let current_payload = owned_payload.as_ref().unwrap_or(payload);
        let current_output = if depth == 0 {
            Some(output)
        } else {
            owned_output.as_ref()
        };
        let current_data = if depth == 0 {
            Some(data)
        } else {
            owned_data.as_deref()
        };
        let tx_hash: [u8; 32] = current_op.tx_hash().unpack();
        let index: u32 = current_op.index().unpack();
        if !bytes_from_creating_tx {
            let (Some(current_output), Some(current_data)) = (current_output, current_data) else {
                return Ok(false);
            };
            if !creating_output_matches(
                cache,
                &tx_hash,
                index as usize,
                current_output,
                current_data,
            )? {
                return Ok(false);
            }
        }
        let Some(input_len) = creating_tx_input_len(cache, &tx_hash)? else {
            return Ok(false);
        };
        if let Some(current_output) = current_output {
            let Ok(created_cid) = CidArgs::decode(&current_output.lock().args().raw_data()) else {
                return Ok(false);
            };
            if created_cid.process_type_hash != current_cid.process_type_hash {
                return Ok(false);
            }
        }
        let Some((spends_state, parent)) = scan_creating_inputs(
            &tx_hash,
            input_len,
            &current_cid.process_type_hash,
            owned_asset,
            current_cid,
            current_payload,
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
            return Ok(parent.payload.order_time == 0
                && current_payload.order_time == parent.confirm_height);
        }
        depth = depth.saturating_add(1);
        owned_op = Some(parent.out_point.clone());
        owned_payload = Some(parent.payload.clone());
        owned_asset = parent.asset_hash;
        if let (Some(next_output), Some(next_data), Some(next_cid)) = (
            parent.output.clone(),
            parent.data.clone(),
            parent.cid.clone(),
        ) {
            owned_output = Some(next_output);
            owned_data = Some(next_data);
            owned_cid = Some(next_cid);
            bytes_from_creating_tx = false;
        } else {
            let Some(next_cid) = decode_large_parent_fields(&parent)? else {
                return Ok(false);
            };
            owned_output = None;
            owned_data = None;
            owned_cid = Some(next_cid);
            bytes_from_creating_tx = true;
        }
    }
}

/// Input count of a hash-checked creating transaction. The `CachedTx` is
/// dropped before this returns.
fn creating_tx_input_len(
    cache: &mut TxCache,
    tx_hash: &[u8; 32],
) -> core::result::Result<Option<usize>, ProcessError> {
    Ok(load_cached_tx(cache, tx_hash)?.map(|facts| facts.input_len))
}

/// Decode a large parent from its creating transaction and keep only the CID
/// args. Output and data bytes are dropped before this returns.
fn decode_large_parent_fields(
    parent: &ParentHit,
) -> core::result::Result<Option<CidArgs>, ProcessError> {
    let tx_hash: [u8; 32] = parent.out_point.tx_hash().unpack();
    let index: u32 = parent.out_point.index().unpack();
    let decoded = with_verified_tx(&tx_hash, |_, reader| {
        let raw = reader.raw();
        let output = raw.outputs().get(index as usize)?;
        raw.outputs_data().get(index as usize)?;
        let cid = CidArgs::decode(&output.lock().args().raw_data()).ok()?;
        let payload = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).ok()?;
        let asset = match output.type_().to_opt() {
            Some(t) => t.calc_script_hash().unpack(),
            None => CKB_TYPE_HASH,
        };
        Some((cid, payload, asset))
    })?;
    let Some((cid, payload, asset_hash)) = decoded.flatten() else {
        return Ok(None);
    };
    if payload.residual_seq != parent.payload.residual_seq
        || payload.order_time != parent.payload.order_time
        || asset_hash != parent.asset_hash
        || cid.process_type_hash != parent.process_type_hash
    {
        return Ok(None);
    }
    Ok(Some(cid))
}

struct ParentHit {
    output: Option<CellOutput>,
    data: Option<Vec<u8>>,
    out_point: OutPoint,
    cid: Option<CidArgs>,
    payload: simple_orderbook_policy::PayloadV0,
    confirm_height: u64,
    asset_hash: [u8; 32],
    process_type_hash: [u8; 32],
}

fn child_asset_hash(output: &CellOutput) -> [u8; 32] {
    match output.type_().to_opt() {
        Some(t) => t.calc_script_hash().unpack(),
        None => CKB_TYPE_HASH,
    }
}

fn parent_terms_match(
    parent_payload: &simple_orderbook_policy::PayloadV0,
    child_payload: &simple_orderbook_policy::PayloadV0,
    confirm_height: u64,
) -> bool {
    let seq_ok = parent_payload
        .residual_seq
        .checked_add(1)
        .map(|s| s == child_payload.residual_seq)
        .unwrap_or(false);
    let terms_ok = parent_payload.target == child_payload.target
        && parent_payload.price == child_payload.price
        && parent_payload.slippage_bps == child_payload.slippage_bps;
    if !seq_ok || !terms_ok {
        return false;
    }
    let expected_time = if parent_payload.order_time != 0 {
        Some(parent_payload.order_time)
    } else if parent_payload.residual_seq == 0 {
        Some(confirm_height)
    } else {
        None
    };
    expected_time == Some(child_payload.order_time)
}

fn match_parent_cell(
    output_lock_args: &[u8],
    asset_hash: [u8; 32],
    child_asset: [u8; 32],
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    confirm_height: u64,
) -> Option<(CidArgs, simple_orderbook_policy::PayloadV0)> {
    let parent_cid = CidArgs::decode(output_lock_args).ok()?;
    if parent_cid.process_type_hash != child_cid.process_type_hash
        || parent_cid.entry.user_lock != child_cid.entry.user_lock
        || asset_hash != child_asset
    {
        return None;
    }
    let parent_payload =
        simple_orderbook_policy::decode_payload_v0(&parent_cid.entry.payload.data).ok()?;
    if !parent_terms_match(&parent_payload, child_payload, confirm_height) {
        return None;
    }
    Some((parent_cid, parent_payload))
}

fn scan_creating_inputs(
    tx_hash: &[u8; 32],
    input_len: usize,
    process_type_hash: &[u8; 32],
    child_asset: [u8; 32],
    child_cid: &CidArgs,
    child_payload: &simple_orderbook_policy::PayloadV0,
    cache: &mut TxCache,
) -> core::result::Result<Option<(bool, Option<ParentHit>)>, ProcessError> {
    let mut spends_state = false;
    let mut parent = None;
    let mut index = 0usize;
    while index < input_len {
        let Some(batch) = creating_input_batch(cache, tx_hash, index, input_len)? else {
            return Ok(None);
        };
        if batch.is_empty() {
            return Ok(None);
        }
        for prev in batch {
            let prev_hash: [u8; 32] = prev.tx_hash().unpack();
            let prev_index: u32 = prev.index().unpack();
            let Some(spent) = inspect_spent_output(
                cache,
                &prev_hash,
                prev_index as usize,
                &prev,
                child_asset,
                child_cid,
                child_payload,
                parent.is_none(),
            )?
            else {
                index = index.saturating_add(1);
                continue;
            };
            if !spends_state && spent.type_hash.as_ref() == Some(process_type_hash) {
                spends_state = true;
            }
            if parent.is_none() {
                parent = spent.parent;
            }
            index = index.saturating_add(1);
            if spends_state && parent.is_some() {
                return Ok(Some((spends_state, parent)));
            }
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
    let ctx = decode_round_context(&raw)?;
    if context_is_empty(&ctx) {
        return Ok(Vec::new());
    }
    let kept = kept_cells(&ctx);
    let selected: Vec<IntentionCell> = kept.iter().map(|item| item.cell.clone()).collect();

    // One Process per round.
    let mut process_type_hash: Option<[u8; 32]> = None;
    for cell in &selected {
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

    let window = settlement_window(&ctx);
    let live = load_live_orders(
        &window,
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

// Use the deployment's code identity only to narrow the indexer search.
// All instance salts share this prefix. Only the State type hash selects one.
const PROCESS_CODE_HASH: [u8; 32] = *include_bytes!(concat!(env!("OUT_DIR"), "/process_code_hash"));

/// Locate the live Process state cell whose TYPE_ID script hash equals
/// `process_type_hash`. Matches indexer page metadata before loading live data.
fn find_process_state(
    process_type_hash: [u8; 32],
) -> core::result::Result<(OutPoint, HostCell), ProcessError> {
    let search_key = SearchKey {
        script: IndexerScript {
            code_hash: PROCESS_CODE_HASH,
            hash_type: cid_protocol::SCRIPT_HASH_TYPE_TYPE,
            args: Vec::new(),
        },
        script_type: ScriptType::Lock,
        script_search_mode: None, // prefix default
        filter: Some(SearchKeyFilter {
            script: Some(IndexerScript {
                code_hash: TYPE_ID_CODE_HASH,
                hash_type: cid_protocol::SCRIPT_HASH_TYPE_TYPE,
                args: Vec::new(),
            }),
            ..Default::default()
        }),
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
