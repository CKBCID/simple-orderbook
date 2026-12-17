extern crate alloc;

use crate::classify::{
    classify_live_intention_excluding, classify_packed_intention,
};
use crate::host::{self, HostCell};
use crate::ProcessError;
use alloc::vec::Vec;
use cid_intention_filter::{read_capped_from, FILTER_ACCEPTED, HANDLE_STDIN_MAX};
use simple_orderbook_policy::{fee_from_tx_molecule_len, ProcessLockArgs};
use cid_protocol::{CidArgs, TYPE_ID_CODE_HASH};
use ckb_cinnabar_verifier::ssri::{SsriArgs, SsriSource};
use ckb_ssri_std::indexer::{
    Order as IndexerOrder, Script as IndexerScript, ScriptType, SearchKey,
};
use ckb_std::ckb_types::packed::{
    Byte32, Bytes, CellInput, CellOutput, OutPoint, RawTransaction, Script, Transaction,
};
use ckb_std::ckb_types::prelude::*;
use serde::{Deserialize, Serialize};

/// Max Intentions the sequencer may feed this round (scaffold default).
const MAX_INTENTIONS: u32 = 4;
/// Intentions per `Process.handle` call (scaffold default).
const HANDLE_SIZE: u32 = 4;

const SHANNONS_PER_BYTE: u64 = 100_000_000;


/// Indexer scan order for `Process.batch` (molecule union: Asc = 0, Desc = 1).
#[derive(Clone, Copy, Debug, Serialize, Deserialize)]
pub enum Order {
    Asc,
    Desc,
}

/// `Process.batch` stdout — serde_molecule table.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct BatchPlan {
    pub max_intentions: u32,
    pub order: Order,
    pub handle_size: u32,
}

/// One Intention cell as fed to `Process.handle` (packed OutPoint / CellOutput + data).
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IntentionCell {
    pub out_point: Vec<u8>,
    pub output: Vec<u8>,
    pub data: Vec<u8>,
    pub confirmation_block_number: u64,
}

/// `Process.handle` stdin — serde_molecule table.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct HandleRequest {
    pub context: Vec<u8>,
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub intentions: Vec<IntentionCell>,
}

/// Process-internal round context (opaque to the sequencer; serde_molecule table).
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct RoundContext {
    #[serde(with = "serde_molecule::dynvec_serde")]
    pub selected: Vec<IntentionCell>,
}

fn encode_context(ctx: &RoundContext) -> Result<Vec<u8>, ProcessError> {
    serde_molecule::to_vec(ctx, false).map_err(|_| ProcessError::ReadFailed)
}

fn decode_context(bytes: &[u8]) -> Result<RoundContext, ProcessError> {
    if bytes.is_empty() {
        return Ok(RoundContext::default());
    }
    serde_molecule::from_slice(bytes, false).map_err(|_| ProcessError::ReadFailed)
}

/// SSRI handler for `Process.init_state`.
///
/// Stdin: `instance_salt` bytes (may be empty).
/// Stdout: **only** the initial Process state cell data.
///
/// Default returns empty data so Process authors can fill in an encoding later.
/// The salt is accepted (and ignored) so a later implementation can key off it
/// without changing the SSRI calling convention.
pub fn init_state_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let _instance_salt = read_stdin().unwrap_or_default();
    // Default: ~5 min timeout (25 blocks), empty fee lock, no pairs, 3‰ fee.
    // Deploy tooling should replace pairs / fee lock before going live.
    let state = simple_orderbook_policy::OrderbookState {
        timeout_blocks: 25,
        xudt_fee_lock: cid_protocol::Script {
            code_hash: [0u8; 32],
            hash_type: 1,
            args: Vec::new(),
        },
        pairs: Vec::new(),
        fee_rate_permille: simple_orderbook_policy::FEE_RATE_DEFAULT_PERMILLE,
    };
    simple_orderbook_policy::encode_state(&state).map_err(|_| ProcessError::ReadFailed)
}

/// SSRI handler for `Process.new_context`.
///
/// Stdin: empty.
/// Stdout: initial round context as raw bytes (Process-internal serde).
/// Does not use host queries (executor MockHost).
pub fn new_context_handler(
    _src: &SsriSource,
    _args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    encode_context(&RoundContext::default())
}

/// SSRI handler for `Process.batch`.
///
/// Stdin: empty.
/// Stdout: serde_molecule `BatchPlan` table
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
    serde_molecule::to_vec(&plan, false).map_err(|_| ProcessError::ReadFailed)
}


/// SSRI handler for `Process.handle`.
///
/// Grill: argv[1] = context bytes (hex), argv[2] = Intention list (hex).
/// Falls back to legacy stdin `HandleRequest` when argv slots are absent.
/// Stdout: updated opaque context bytes.
///
/// Selected order = actual feed order for this round. Invalid / non-orderbook
/// Intentions are not selected and stay live.
pub fn handle_handler(
    _src: &SsriSource,
    args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let (context_bytes, intentions) = read_handle_args(args)?;
    let mut ctx = decode_context(&context_bytes)?;
    for cell in &intentions {
        // Asset / cell shape gate first.
        if classify_packed_intention(&cell.output, &cell.data) != FILTER_ACCEPTED {
            continue; // stay live
        }
        // Orderbook payload gate: malformed → stay live.
        let Ok(output) = CellOutput::from_slice(&cell.output) else {
            continue;
        };
        let Ok(cid) = CidArgs::decode(&output.lock().args().raw_data()) else {
            continue;
        };
        if simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).is_err() {
            continue;
        }
        if (ctx.selected.len() as u32) >= MAX_INTENTIONS {
            break;
        }
        ctx.selected.push(cell.clone());
    }
    encode_context(&ctx)
}

struct LiveOrder {
    view: IntentionView,
    open: simple_orderbook_policy::OpenOrder,
    confirmation_block_number: u64,
    /// Packed Intention lock script (code_hash/hash_type/args) for residual.
    lock_code_hash: [u8; 32],
    lock_hash_type: u8,
}

struct IntentionView {
    capacity: u64,
    lock_args: Vec<u8>,
    data: Vec<u8>,
    type_script: Option<Script>,
    out_point: OutPoint,
}

/// SSRI handler for `Process.assemble`.
///
/// Context from argv[1] (hex); stdin fallback only if argv absent.
/// Stdout: empty = none; otherwise packed molecule `Transaction`.
///
/// Builds a matched settlement via `plan_settlement` / `match_window`.
pub fn assemble_handler(
    _src: &SsriSource,
    args: SsriArgs,
) -> core::result::Result<Vec<u8>, ProcessError> {
    let raw = read_assemble_context(args)?;
    let ctx = decode_context(&raw)?;
    if ctx.selected.is_empty() {
        return Ok(Vec::new());
    }

    let _ = host::block_hash(0);

    let count = ctx.selected.len() as u32;
    if !(1..=MAX_INTENTIONS).contains(&count) {
        return Err(ProcessError::IncompatibleBatch);
    }

    let mut process_type_hash: Option<[u8; 32]> = None;
    for cell in &ctx.selected {
        let output = CellOutput::from_slice(&cell.output).map_err(|_| ProcessError::ReadFailed)?;
        let cid = CidArgs::decode(&output.lock().args().raw_data())
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        if let Some(expected) = process_type_hash {
            if cid.process_type_hash != expected {
                return Err(ProcessError::IncompatibleBatch);
            }
        } else {
            process_type_hash = Some(cid.process_type_hash);
        }
    }
    let process_type_hash = process_type_hash.ok_or(ProcessError::IncompatibleBatch)?;
    let (process_op, process_cell) = find_process_state(process_type_hash)?;

    let expected_cid = ProcessLockArgs::decode(&process_cell.output.lock().args().raw_data())
        .map_err(|_| ProcessError::ProcessLockArgsInvalid)?;
    let process_lock_code: [u8; 32] = process_cell.output.lock().code_hash().unpack();

    let state = simple_orderbook_policy::decode_state(&process_cell.data)
        .map_err(|_| ProcessError::ReadFailed)?;

    let mut live: Vec<LiveOrder> = Vec::with_capacity(ctx.selected.len());
    for (feed_seq, cell) in ctx.selected.iter().enumerate() {
        let op = OutPoint::from_slice(&cell.out_point).map_err(|_| ProcessError::ReadFailed)?;
        let item = host::get_cell_by_out_point(&op)?;
        let lock = item.output.lock();
        let live_cid = CidArgs::decode(&lock.args().raw_data())
            .map_err(|_| ProcessError::IncompatibleBatch)?;
        if live_cid.process_type_hash != process_type_hash {
            return Err(ProcessError::IncompatibleBatch);
        }
        let code_hash: [u8; 32] = lock.code_hash().unpack();
        let hash_type: u8 = lock.hash_type().into();
        if !expected_cid.matches_intention_lock(&code_hash, hash_type) {
            return Err(ProcessError::CidLockMismatch);
        }
        let capacity: u64 = item.output.capacity().unpack();
        let type_script = item.output.type_().to_opt();
        let reason = classify_live_intention_excluding(
            &lock,
            capacity,
            type_script.as_ref(),
            &item.data,
            Some(&process_lock_code),
        );
        if reason != FILTER_ACCEPTED {
            // Invalid at assemble time — leave live by omitting from window.
            continue;
        }
        let payload = match simple_orderbook_policy::decode_payload_v0(&live_cid.entry.payload.data)
        {
            Ok(p) => p,
            Err(()) => continue,
        };

        let (current_asset, amount_min, occupied) = if let Some(ref typ) = type_script {
            let th: [u8; 32] = typ.calc_script_hash().unpack();
            let amt = simple_orderbook_policy::parse_xudt_amount(&item.data).unwrap_or(0);
            let occ = occupied_capacity_shannons(&item.output, item.data.len());
            (th, amt, occ)
        } else {
            let occ = occupied_capacity_shannons(&item.output, item.data.len());
            let free = capacity.saturating_sub(occ) as u128;
            (simple_orderbook_policy::CKB_TYPE_HASH, free, occ)
        };
        if amount_min == 0 {
            continue;
        }

        let type_script_bytes = type_script.as_ref().map(|t| t.as_slice().to_vec());
        let open = simple_orderbook_policy::OpenOrder {
            index: feed_seq,
            payload,
            current_asset,
            amount_min,
            confirmation_block_number: cell.confirmation_block_number,
            feed_seq: feed_seq as u32,
            lock_args: lock.args().raw_data().to_vec(),
            user_lock: live_cid.entry.user_lock.clone(),
            capacity,
            type_script: type_script_bytes,
            occupied_capacity: occupied,
        };
        live.push(LiveOrder {
            view: IntentionView {
                capacity,
                lock_args: lock.args().raw_data().to_vec(),
                data: item.data.clone(),
                type_script,
                out_point: op,
            },
            open,
            confirmation_block_number: cell.confirmation_block_number,
            lock_code_hash: code_hash,
            lock_hash_type: hash_type,
        });
    }

    if live.len() < 2 {
        return Ok(Vec::new());
    }

    let process_cap: u64 = process_cell.output.capacity().unpack();
    let process_occupied =
        occupied_capacity_shannons(&process_cell.output, process_cell.data.len());
    // Provisional miner fee; refined after sizing.
    let provisional_fee = fee_from_tx_molecule_len(2048);

    let orders: Vec<_> = live.iter().map(|l| l.open.clone()).collect();
    let settle_input = simple_orderbook_policy::SettleInput {
        state: state.clone(),
        orders,
        process_capacity: process_cap,
        process_occupied,
        miner_fee: provisional_fee,
    };
    let Some(mut plan) = simple_orderbook_policy::plan_settlement(&settle_input) else {
        return Ok(Vec::new());
    };

    // Build TX from plan.
    let mut inputs = Vec::new();
    inputs.push(
        CellInput::new_builder()
            .previous_output(process_op)
            .build(),
    );
    for &idx in &plan.spend_indices {
        inputs.push(
            CellInput::new_builder()
                .previous_output(live[idx].view.out_point.clone())
                .build(),
        );
    }
    let input_count = inputs.len();
    let empty_witnesses = || -> Vec<Bytes> { (0..input_count).map(|_| Bytes::default()).collect() };

    let (mut outputs, mut outputs_data) =
        build_settlement_outputs(&live, &plan, &process_cell, &state)?;

    // Header deps for first-order confirmation heights so on-chain Verify can
    // load_header(input, Source::Input) and match residual.order_time.
    let mut header_deps: Vec<Byte32> = Vec::new();
    for &idx in &plan.spend_indices {
        let o = &live[idx].open;
        if o.payload.order_time == 0 && o.confirmation_block_number > 0 {
            if let Ok(h) = host::block_hash(o.confirmation_block_number) {
                if !header_deps.iter().any(|x| x.as_slice() == h.as_slice()) {
                    header_deps.push(h);
                }
            }
        }
    }

    // Size then adjust process capacity for actual fee if shortfall remains.
    let sized = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(inputs.clone().pack())
                .outputs(outputs.clone().pack())
                .outputs_data(outputs_data.clone().into_iter().map(Bytes::from).pack())
                .header_deps(header_deps.clone().pack())
                .build(),
        )
        .witnesses(empty_witnesses().pack())
        .build();
    let fee = fee_from_tx_molecule_len(sized.as_slice().len() as u64);
    if fee > provisional_fee {
        // Rebuild process recreate with extra fee debit.
        if let Some(simple_orderbook_policy::SettlementOutput::ProcessRecreate { capacity }) =
            plan.outputs.get_mut(0)
        {
            let extra = fee - provisional_fee;
            *capacity = capacity.saturating_sub(extra);
        }
        let rebuilt = build_settlement_outputs(&live, &plan, &process_cell, &state)?;
        outputs = rebuilt.0;
        outputs_data = rebuilt.1;
    }

    let tx = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(inputs.pack())
                .outputs(outputs.pack())
                .outputs_data(outputs_data.into_iter().map(Bytes::from).pack())
                .header_deps(header_deps.pack())
                .build(),
        )
        .witnesses(empty_witnesses().pack())
        .build();
    Ok(tx.as_slice().to_vec())
}

fn build_settlement_outputs(
    live: &[LiveOrder],
    plan: &simple_orderbook_policy::SettlementPlan,
    process_cell: &HostCell,
    state: &simple_orderbook_policy::OrderbookState,
) -> Result<(Vec<CellOutput>, Vec<Vec<u8>>), ProcessError> {
    let mut outputs = Vec::new();
    let mut outputs_data = Vec::new();

    for out in &plan.outputs {
        match out {
            simple_orderbook_policy::SettlementOutput::ProcessRecreate { capacity } => {
                let recreate = process_cell
                    .output
                    .clone()
                    .as_builder()
                    .capacity(*capacity)
                    .build();
                outputs.push(recreate);
                outputs_data.push(process_cell.data.clone());
            }
            simple_orderbook_policy::SettlementOutput::Payment {
                user_lock,
                amount_min,
                capacity,
                type_script,
                asset,
                ..
            } => {
                let lock = packed_user_lock(user_lock)?;
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(lock);
                let data = if *asset == simple_orderbook_policy::CKB_TYPE_HASH {
                    Vec::new()
                } else {
                    if let Some(ref ts) = type_script {
                        let typ = Script::from_slice(ts).map_err(|_| ProcessError::ReadFailed)?;
                        builder = builder.type_(Some(typ).pack());
                    }
                    simple_orderbook_policy::encode_xudt_amount(*amount_min)
                };
                outputs.push(builder.build());
                outputs_data.push(data);
            }
            simple_orderbook_policy::SettlementOutput::Residual {
                payload,
                capacity,
                amount_min,
                asset,
                from_index,
                ..
            } => {
                let src = &live[*from_index];
                let mut cid = CidArgs::decode(&src.view.lock_args)
                    .map_err(|_| ProcessError::IncompatibleBatch)?;
                cid.entry.payload = cid_protocol::Payload {
                    data: payload.clone(),
                };
                let new_args = cid.encode().map_err(|_| ProcessError::ReadFailed)?;
                let lock = Script::new_builder()
                    .code_hash(
                        Byte32::from_slice(&src.lock_code_hash)
                            .map_err(|_| ProcessError::ReadFailed)?,
                    )
                    .hash_type(src.lock_hash_type)
                    .args(Bytes::from(new_args))
                    .build();
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(lock);
                let data = if *asset == simple_orderbook_policy::CKB_TYPE_HASH {
                    Vec::new()
                } else {
                    if let Some(ref typ) = src.view.type_script {
                        builder = builder.type_(Some(typ.clone()).pack());
                    }
                    simple_orderbook_policy::encode_xudt_amount(*amount_min)
                };
                outputs.push(builder.build());
                outputs_data.push(data);
            }
            simple_orderbook_policy::SettlementOutput::XudtFee {
                amount_min,
                capacity,
                type_script,
                ..
            } => {
                let lock = packed_user_lock(&state.xudt_fee_lock)?;
                let mut builder = CellOutput::new_builder()
                    .capacity(*capacity)
                    .lock(lock);
                if let Some(ref ts) = type_script {
                    let typ = Script::from_slice(ts).map_err(|_| ProcessError::ReadFailed)?;
                    builder = builder.type_(Some(typ).pack());
                }
                outputs.push(builder.build());
                outputs_data.push(simple_orderbook_policy::encode_xudt_amount(*amount_min));
            }
        }
    }
    Ok((outputs, outputs_data))
}

fn packed_user_lock(script: &cid_protocol::Script) -> Result<Script, ProcessError> {
    if !simple_orderbook_policy::is_supported_script_hash_type(script.hash_type) {
        return Err(ProcessError::BeneficiaryMissing);
    }
    Ok(Script::new_builder()
        .code_hash(
            Byte32::from_slice(&script.code_hash).map_err(|_| ProcessError::ReadFailed)?,
        )
        .hash_type(script.hash_type)
        .args(Bytes::from(script.args.clone()))
        .build())
}

fn read_assemble_context(args: SsriArgs) -> Result<Vec<u8>, ProcessError> {
    let args = args.with_offset(1);
    if args.len() >= 1 {
        return args
            .as_bytes(0)
            .map(|b| b.to_vec())
            .map_err(|_| ProcessError::ReadFailed);
    }
    read_stdin()
}

/// Locate the live Process state cell whose TYPE_ID script hash equals
/// `process_type_hash`. Matches indexer page metadata before loading live data.
fn find_process_state(process_type_hash: [u8; 32]) -> Result<(OutPoint, HostCell), ProcessError> {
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

fn indexer_script_hash(script: &IndexerScript) -> Result<[u8; 32], ProcessError> {
    let code_hash =
        Byte32::from_slice(&script.code_hash).map_err(|_| ProcessError::HostQueryFailed)?;
    let packed = Script::new_builder()
        .code_hash(code_hash)
        .hash_type(script.hash_type)
        .args(Bytes::from(script.args.clone()))
        .build();
    Ok(packed.calc_script_hash().unpack())
}


fn occupied_capacity_shannons(output: &CellOutput, data_len: usize) -> u64 {
    let lock = output.lock();
    let mut bytes = 8 + 32 + 1 + lock.args().raw_data().len() + data_len;
    if let Some(type_script) = output.type_().to_opt() {
        bytes += 32 + 1 + type_script.args().raw_data().len();
    }
    bytes as u64 * SHANNONS_PER_BYTE
}

fn read_handle_args(args: SsriArgs) -> Result<(Vec<u8>, Vec<IntentionCell>), ProcessError> {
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
        #[derive(Deserialize)]
        struct IntentionList {
            #[serde(with = "serde_molecule::dynvec_serde")]
            intentions: Vec<IntentionCell>,
        }
        let list: IntentionList = serde_molecule::from_slice(&intentions_raw, false)
            .map_err(|_| ProcessError::ReadFailed)?;
        return Ok((context, list.intentions));
    }
    // Legacy stdin HandleRequest
    let raw = read_stdin_capped(HANDLE_STDIN_MAX)?;
    let req: HandleRequest =
        serde_molecule::from_slice(&raw, false).map_err(|_| ProcessError::ReadFailed)?;
    Ok((req.context, req.intentions))
}

fn read_stdin() -> Result<Vec<u8>, ProcessError> {
    read_stdin_capped(HANDLE_STDIN_MAX)
}

fn read_stdin_capped(max: usize) -> Result<Vec<u8>, ProcessError> {
    // Accept exactly `max` bytes; reject only payloads larger than `max`.
    read_capped_from(max, |dst| {
        ckb_std::syscalls::read(0, dst).map_err(|_| cid_intention_filter::CappedReadError::Read)
    })
    .map_err(|_| ProcessError::ReadFailed)
}

