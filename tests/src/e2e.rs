//! `Process.assemble` in the guest → host finalization → on-chain Verify with
//! the same guest as the Process **lock**.
//!
//! The guest returns a complete molecule transaction sized so that the state
//! cell pays exactly the miner fee its own length requires. A host then merges
//! the cell deps / header deps the guest cannot know about, which makes the
//! transaction longer; `AGENTS.md` allows reducing the recreated Process cell
//! by **only** that shortfall. Verify re-plans with the fee the transaction
//! actually pays, so the round trip only closes if assemble, the host rule and
//! `check_settlement` agree.

use cid_intention_filter::{encode_intention_list, IntentionCell};
use cid_process_executor::{AssembledTx, ProcessExecutor};
use cid_protocol::CidArgs;
use ckb_cinnabar_calculator::{
    instruction::Instruction,
    operation::{basic::AddHeaderDepByInputIndex, Operation},
    re_exports::ckb_types::{
        packed::{CellOutput, Transaction},
        prelude::{Builder, Entity, Pack, Unpack},
    },
    simulation::{
        AddFakeAlwaysSuccessCelldep, AddFakeContractCelldep, FakeRpcClient, TransactionSimulator,
    },
    skeleton::TransactionSkeleton,
    CalculatorError, TransactionCalculator,
};
use simple_orderbook_policy::{decode_state, fee_from_tx_molecule_len, parse_xudt_amount};

use crate::fixture::{Scenario, BID_AMOUNT, CKB, GUEST_CONTRACT, XUDT_CONTRACT};

/// Cycle budget for one simulated transaction.
const MAX_CYCLES: u64 = 100_000_000;

/// `ProcessError` codes from `contracts/simple_orderbook/src/main.rs`.
const ERROR_READ_FAILED: i8 = 20;
const ERROR_PROCESS_PAIR_INVALID: i8 = 30;
const ERROR_BENEFICIARY_AMOUNT_MISMATCH: i8 = 33;
const ERROR_CAPACITY_INSUFFICIENT: i8 = 37;

/// Drive `Process.new_context` → `Process.handle` → `Process.assemble` in the
/// offline SSRI executor. `None` means the guest skipped the round.
fn assemble(scenario: &Scenario, feed: &[IntentionCell]) -> Option<AssembledTx> {
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let plan = executor.get_batch_plan().expect("Process.batch");
    assert!(
        feed.len() as u32 <= plan.max_intentions,
        "feed exceeds Process max_intentions"
    );
    let mut context = executor.new_context().expect("Process.new_context");
    for chunk in feed.chunks(plan.handle_size as usize) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = executor
            .handle_argv(&context, &encoded)
            .expect("Process.handle");
    }
    executor
        .assemble(&context, scenario.mock_host())
        .expect("Process.assemble")
}

/// Rebuild a skeleton from the assembled transaction, resolving every input
/// against the fixture cells (the guest only returns out points).
fn skeleton_from(scenario: &Scenario, assembled: &AssembledTx) -> TransactionSkeleton {
    let tx = Transaction::from_slice(assembled.as_molecule_bytes()).expect("parse assembled tx");
    let mut skeleton = TransactionSkeleton::from_packed_transaction(&tx);
    for input in skeleton.inputs.iter_mut() {
        let out_point = input.input.previous_output();
        let cell = scenario
            .cell_by_out_point(&out_point)
            .unwrap_or_else(|| panic!("assembled input is not a fixture cell: {out_point:?}"));
        input.output = cell.clone();
        input.with_data = true;
    }
    skeleton
}

/// Host side: merge the cell deps the guest cannot know about (Process code,
/// always-success, xUDT) plus the header deps that carry confirmation heights.
fn attach_deps(scenario: &Scenario, rpc: &FakeRpcClient, skeleton: &mut TransactionSkeleton) {
    let mut operations: Vec<Box<dyn Operation<FakeRpcClient>>> = vec![
        Box::new(AddFakeContractCelldep {
            name: GUEST_CONTRACT.to_string(),
            contract_data: scenario.guest.clone(),
            type_id_args: None,
        }),
        Box::new(AddFakeAlwaysSuccessCelldep {}),
        Box::new(AddFakeContractCelldep {
            name: XUDT_CONTRACT.to_string(),
            contract_data: scenario.xudt.clone(),
            type_id_args: None,
        }),
    ];
    let intention_inputs: Vec<usize> = skeleton
        .inputs
        .iter()
        .enumerate()
        .filter(|(_, input)| scenario.is_intention(&input.input.previous_output()))
        .map(|(index, _)| index)
        .collect();
    assert_eq!(
        intention_inputs.len(),
        2,
        "settlement spends both Intentions"
    );
    operations.extend(intention_inputs.into_iter().map(|input_index| {
        Box::new(AddHeaderDepByInputIndex { input_index }) as Box<dyn Operation<FakeRpcClient>>
    }));
    TransactionCalculator::default()
        .instruction(Instruction::new(operations))
        .apply_skeleton(rpc, skeleton)
        .expect("attach cell deps and header deps");
}

/// Host side: top the recreated Process cell up to the miner fee the
/// **final** transaction size requires, by exactly the shortfall against what
/// the guest already charged. Capacity is fixed-width, so the transaction
/// length does not change and repeating this is a no-op.
///
/// Returns the shortfall that was applied.
fn top_up_state_fee(skeleton: &mut TransactionSkeleton) -> u64 {
    let tx = skeleton.clone().into_transaction_view().data();
    let required = fee_from_tx_molecule_len(tx.as_slice().len() as u64);
    let total_in = total_capacity(skeleton.inputs.iter().map(|input| &input.output.output));
    let total_out = total_capacity(skeleton.outputs.iter().map(|output| &output.output));
    let paid = total_in
        .checked_sub(total_out)
        .expect("outputs must not exceed inputs");
    let shortfall = required.saturating_sub(paid);
    if shortfall > 0 {
        let state_out = capacity(&skeleton.outputs[0].output);
        skeleton.outputs[0].output = skeleton.outputs[0]
            .output
            .clone()
            .as_builder()
            .capacity(
                state_out
                    .checked_sub(shortfall)
                    .expect("state recreate stays funded"),
            )
            .build();
    }
    shortfall
}

fn verify(rpc: &FakeRpcClient, skeleton: TransactionSkeleton) -> Result<u64, CalculatorError> {
    TransactionSimulator::default()
        .skeleton(skeleton)
        .link_cell_to_header(rpc.get_outpoint_to_headers())
        .verify(rpc, vec![], MAX_CYCLES)
}

fn exit(err: CalculatorError) -> i8 {
    err.script_exit_code()
        .unwrap_or_else(|| panic!("expected a script exit code, got {err:?}"))
}

fn capacity(output: &CellOutput) -> u64 {
    output.capacity().unpack()
}

fn total_capacity<'a>(outputs: impl Iterator<Item = &'a CellOutput>) -> u64 {
    outputs.map(capacity).sum()
}

fn xudt_total<'a>(
    cells: impl Iterator<Item = (&'a CellOutput, &'a Vec<u8>)>,
    xudt_type: &ckb_cinnabar_calculator::re_exports::ckb_types::packed::Script,
) -> u128 {
    cells
        .filter(|(output, _)| {
            output
                .type_()
                .to_opt()
                .is_some_and(|typ| typ.as_slice() == xudt_type.as_slice())
        })
        .map(|(_, data)| parse_xudt_amount(data).expect("xUDT amount"))
        .sum()
}

/// Assemble in the guest, then apply the host finalization the contract
/// documents: merge deps and top the state recreate up to the final fee.
fn finalized(scenario: &Scenario) -> (FakeRpcClient, TransactionSkeleton) {
    let rpc = scenario.seed_rpc();
    let assembled = assemble(scenario, &scenario.feed()).expect("assemble must settle");
    let mut skeleton = skeleton_from(scenario, &assembled);
    attach_deps(scenario, &rpc, &mut skeleton);
    top_up_state_fee(&mut skeleton);
    (rpc, skeleton)
}

#[test]
fn assembled_settlement_verifies_on_chain() {
    let scenario = Scenario::build();
    let assembled = assemble(&scenario, &scenario.feed()).expect("assemble must settle");

    // State cell + both Intentions in; recreate + xUDT payment + CKB payment +
    // xUDT fee cell out. One empty witness per input, no cell deps.
    assert_eq!(assembled.inputs.len(), 3);
    assert_eq!(assembled.outputs.len(), 4);
    assert_eq!(assembled.outputs_data.len(), 4);
    assert_eq!(assembled.witnesses.len(), 3);
    assert!(
        assembled.cell_deps.is_empty(),
        "guest leaves deps to the host"
    );

    let rpc = scenario.seed_rpc();
    let mut skeleton = skeleton_from(&scenario, &assembled);

    // State cell first, then the fed Intentions in feed order.
    assert_eq!(
        skeleton.inputs[0].input.previous_output().as_slice(),
        scenario.state_out_point.as_slice(),
        "state cell is spent first"
    );

    // Feed order is the transaction input order (grill 3.7 / 3.8), and every
    // spent Intention carries this Process's CID identity.
    assert_eq!(
        skeleton.inputs[1].input.previous_output().as_slice(),
        scenario.ask.out_point.as_slice()
    );
    assert_eq!(
        skeleton.inputs[2].input.previous_output().as_slice(),
        scenario.bid.out_point.as_slice()
    );
    for (input, expected_args) in [
        (&skeleton.inputs[1], &scenario.ask.lock_args),
        (&skeleton.inputs[2], &scenario.bid.lock_args),
    ] {
        let args = input.output.output.lock().args().raw_data();
        assert_eq!(args.as_ref(), expected_args.as_slice());
        let cid = CidArgs::decode(&args).expect("intention cid args");
        assert_eq!(cid.process_type_hash, scenario.process_type_hash);
    }

    // Recreate keeps lock, TYPE_ID and state data byte-for-byte.
    let recreate = &skeleton.outputs[0];
    assert_eq!(
        recreate.output.lock().as_slice(),
        scenario.process_lock.as_slice()
    );
    assert_eq!(
        recreate
            .output
            .type_()
            .to_opt()
            .expect("recreate keeps TYPE_ID")
            .as_slice(),
        scenario.process_type.as_slice()
    );
    assert_eq!(recreate.data, scenario.state_cell.data);
    let state = decode_state(&recreate.data).expect("decode state cell data");
    assert_eq!(
        state.pairs.first().map(|pair| pair.quote),
        Some(scenario.xudt_type_hash),
        "the configured pair quotes the live xUDT type script"
    );

    // The real xUDT type script checks amount conservation on chain.
    let xudt_in = xudt_total(
        skeleton
            .inputs
            .iter()
            .map(|input| (&input.output.output, &input.output.data)),
        &scenario.xudt_type,
    );
    let xudt_out = xudt_total(
        skeleton
            .outputs
            .iter()
            .map(|output| (&output.output, &output.data)),
        &scenario.xudt_type,
    );
    assert_eq!(xudt_in, BID_AMOUNT);
    assert_eq!(xudt_out, xudt_in, "settlement conserves xUDT");

    // The guest reached its own miner-fee fixed point.
    let paid = total_capacity(skeleton.inputs.iter().map(|input| &input.output.output))
        - total_capacity(skeleton.outputs.iter().map(|output| &output.output));
    assert_eq!(
        paid,
        fee_from_tx_molecule_len(assembled.as_molecule_bytes().len() as u64),
        "assemble must charge exactly the fee its own transaction length requires"
    );

    attach_deps(&scenario, &rpc, &mut skeleton);
    let shortfall = top_up_state_fee(&mut skeleton);
    assert!(shortfall > 0, "merged deps must raise the required fee");

    let cycles = verify(&rpc, skeleton).expect("canonical settlement must verify");
    println!("[e2e] verify consumed {cycles} cycles");
}

#[test]
fn host_fee_top_up_is_idempotent() {
    let scenario = Scenario::build();
    let rpc = scenario.seed_rpc();
    let assembled = assemble(&scenario, &scenario.feed()).expect("assemble must settle");
    let mut skeleton = skeleton_from(&scenario, &assembled);
    attach_deps(&scenario, &rpc, &mut skeleton);

    let first = top_up_state_fee(&mut skeleton);
    assert!(first > 0);
    let after_first = capacity(&skeleton.outputs[0].output);

    let second = top_up_state_fee(&mut skeleton);
    assert_eq!(
        second, 0,
        "repeating the check must not touch capacity again"
    );
    assert_eq!(capacity(&skeleton.outputs[0].output), after_first);

    verify(&rpc, skeleton).expect("topped-up settlement must verify");
}

#[test]
fn verify_rejects_merged_deps_without_fee_top_up() {
    // The guest sizes the state recreate for the transaction it returns. A host
    // that merges cell deps / header deps and submits without topping the fee
    // up sends an underpaid transaction — this is what makes the host rule in
    // `AGENTS.md` load-bearing rather than cosmetic.
    let scenario = Scenario::build();
    let rpc = scenario.seed_rpc();
    let assembled = assemble(&scenario, &scenario.feed()).expect("assemble must settle");
    let mut skeleton = skeleton_from(&scenario, &assembled);
    attach_deps(&scenario, &rpc, &mut skeleton);

    let err = verify(&rpc, skeleton).expect_err("merged deps must be paid for");
    assert_eq!(exit(err), ERROR_CAPACITY_INSUFFICIENT);
}

#[test]
fn verify_rejects_rewritten_state_data() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    skeleton.outputs[0].data[0] ^= 0x01;
    let err = verify(&rpc, skeleton).expect_err("state data must not change on recreate");
    assert_eq!(exit(err), ERROR_PROCESS_PAIR_INVALID);
}

#[test]
fn verify_rejects_swapped_payment_lock() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    // First output after the recreate without a type script is the CKB payment.
    let payment = (1..skeleton.outputs.len())
        .find(|&index| skeleton.outputs[index].output.type_().to_opt().is_none())
        .expect("a CKB payment output");
    let output = &skeleton.outputs[payment];
    let lock = output
        .output
        .lock()
        .as_builder()
        .args([0xEEu8].to_vec().pack())
        .build();
    skeleton.outputs[payment].output = output.output.clone().as_builder().lock(lock).build();

    let err = verify(&rpc, skeleton).expect_err("payment destination must match the plan");
    assert_eq!(exit(err), ERROR_BENEFICIARY_AMOUNT_MISMATCH);
}

#[test]
fn verify_rejects_state_recreate_above_plan() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    // Keeping one extra shannon in the state cell underpays the miner fee the
    // final transaction size requires.
    let state_out = capacity(&skeleton.outputs[0].output);
    skeleton.outputs[0].output = skeleton.outputs[0]
        .output
        .clone()
        .as_builder()
        .capacity(state_out + 1)
        .build();

    let err = verify(&rpc, skeleton).expect_err("state recreate must not exceed the plan");
    assert_eq!(exit(err), ERROR_CAPACITY_INSUFFICIENT);
}

#[test]
fn verify_rejects_state_capacity_traded_against_another_output() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    // Shaving one shannon off the state recreate and one off the xUDT fee cell
    // keeps the paid fee valid, but the recreate no longer matches the plan.
    let fee_index = skeleton.outputs.len() - 1;
    assert!(
        skeleton.outputs[fee_index]
            .output
            .type_()
            .to_opt()
            .is_some_and(|typ| typ.as_slice() == scenario.xudt_type.as_slice()),
        "last output is the xUDT fee cell"
    );
    let state_out = capacity(&skeleton.outputs[0].output);
    skeleton.outputs[0].output = skeleton.outputs[0]
        .output
        .clone()
        .as_builder()
        .capacity(state_out - 1)
        .build();
    let fee_out = capacity(&skeleton.outputs[fee_index].output);
    skeleton.outputs[fee_index].output = skeleton.outputs[fee_index]
        .output
        .clone()
        .as_builder()
        .capacity(fee_out - 1)
        .build();

    let err = verify(&rpc, skeleton).expect_err("state recreate must match the canonical plan");
    assert_eq!(exit(err), ERROR_CAPACITY_INSUFFICIENT);
}

#[test]
fn verify_requires_confirmation_height_header() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    skeleton.headerdeps.clear();

    let err = verify(&rpc, skeleton).expect_err("first orders need their confirming header");
    assert_eq!(exit(err), ERROR_READ_FAILED);
}

/// O3 regression: a state cell whose free headroom sits between the miner fee
/// of the settlement **without** the xUDT fee cell and the fee **with** it used
/// to flip between the two shapes on every fixed-point pass. `Process.assemble`
/// then ran out of passes and returned an empty transaction, so the same two
/// Intentions were skipped on every round — permanently stuck, because nothing
/// about the inputs ever changes.
#[test]
fn assemble_settles_when_headroom_sits_between_the_two_shape_fees() {
    // Shape A: the state cell cannot fund an xUDT fee cell.
    let lean = Scenario::build().with_state_headroom(CKB);
    let lean_tx = assemble(&lean, &lean.feed()).expect("a lean state cell still settles");
    let fee_without_fee_cell = fee_from_tx_molecule_len(lean_tx.as_molecule_bytes().len() as u64);

    // Shape B: the state cell funds the xUDT fee cell.
    let roomy = Scenario::build();
    let roomy_tx = assemble(&roomy, &roomy.feed()).expect("a roomy state cell settles");
    let fee_with_fee_cell = fee_from_tx_molecule_len(roomy_tx.as_molecule_bytes().len() as u64);
    assert!(
        fee_with_fee_cell > fee_without_fee_cell,
        "the xUDT fee cell must lengthen the transaction"
    );

    // Exactly the flipping window: the fee cell fits at the smaller fee and
    // does not fit at the larger one.
    let narrow = Scenario::build()
        .with_state_headroom(roomy.xudt_fee_cell_occupied() + fee_without_fee_cell);
    println!("[e2e] fee-cell window: {fee_without_fee_cell} .. {fee_with_fee_cell} shannons");
    let assembled = assemble(&narrow, &narrow.feed())
        .expect("a state cell inside the fee-cell window must still settle");

    // ... and the round must survive host finalization and verify on chain.
    let rpc = narrow.seed_rpc();
    let mut skeleton = skeleton_from(&narrow, &assembled);
    attach_deps(&narrow, &rpc, &mut skeleton);
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).expect("window settlement must verify");
}

#[test]
fn assemble_skips_round_without_counterparty() {
    let scenario = Scenario::build();
    let feed = vec![scenario.ask.wire()];
    assert!(
        assemble(&scenario, &feed).is_none(),
        "a single Intention has nothing to settle against"
    );
}

#[test]
fn verify_rejects_inflated_miner_fee_draining_state_cell() {
    let scenario = Scenario::build();
    let (rpc, mut skeleton) = finalized(&scenario);
    let state_occupied = scenario.state_occupied();
    let state_out = capacity(&skeleton.outputs[0].output);
    assert!(state_out > state_occupied + 10 * CKB);
    // Attacker sets state recreate down to occupied, turning all free CKB into miner fee.
    skeleton.outputs[0].output = skeleton.outputs[0]
        .output
        .clone()
        .as_builder()
        .capacity(state_occupied)
        .build();

    let err = verify(&rpc, skeleton).expect_err("inflated miner fee must be rejected");
    assert_eq!(exit(err), ERROR_CAPACITY_INSUFFICIENT);
}

#[test]
fn assembled_large_xudt_settlement_above_u64_max_verifies_on_chain() {
    // 25 xUDT (18 decimals) exceeds u64::MAX (~18.4467 * 10^18).
    let large_xudt: u128 = 25 * 1_000_000_000_000_000_000u128;
    let scenario = Scenario::build().with_amounts(25 * CKB as u128, large_xudt);
    let (rpc, skeleton) = finalized(&scenario);
    verify(&rpc, skeleton).expect("25 xUDT settlement must verify on chain");
}

#[test]
fn assemble_with_unmatched_xudt_order_still_verifies_when_state_fits_one_fee_cell() {
    use ckb_cinnabar_calculator::re_exports::ckb_types::{
        packed::{OutPoint, Script},
        prelude::{Builder, Entity, Pack, Unpack},
    };
    use ckb_cinnabar_calculator::simulation::always_success_script;
    use simple_orderbook_policy::{
        decode_state, encode_payload_v0, encode_state, encode_xudt_amount,
        occupied_capacity_shannons, packed_script_args_len, PayloadV0, TargetAsset, TradingPair,
        CKB_TYPE_HASH, MINER_FEE_RESERVE, PRICE_SCALE, XUDT_DATA_LEN,
    };

    // Build a scenario whose state configures two pairs: CKB/xUDT_1 and CKB/xUDT_2,
    // with headroom for only ONE xUDT fee cell + MINER_FEE_RESERVE.
    let mut scenario = Scenario::build();
    let xudt_1_type: Script = scenario
        .xudt_type
        .clone()
        .as_builder()
        .args([0x99u8; 32])
        .build();
    let xudt_1_hash: [u8; 32] = xudt_1_type.calc_script_hash().unpack();

    let mut state = decode_state(&scenario.state_cell.data).expect("state");
    state.pairs.insert(
        0,
        TradingPair {
            base: CKB_TYPE_HASH,
            quote: xudt_1_hash,
        },
    );
    let new_state_data = encode_state(&state).expect("encode state");
    scenario.state_cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        scenario.state_cell.output.clone(),
        new_state_data,
    );
    // Headroom fits 1 xUDT fee cell + MINER_FEE_RESERVE, NOT 2 fee cells.
    let one_fee_cell = scenario.xudt_fee_cell_occupied();
    scenario = scenario.with_state_headroom(MINER_FEE_RESERVE + one_fee_cell + 10 * CKB);

    // Unmatched xUDT_1 bid placed BEFORE the matching CKB/xUDT_2 pair in feed order.
    let always_success = always_success_script(Vec::new());
    let cid_code_hash: [u8; 32] = always_success.code_hash().unpack();
    let cid_hash_type: u8 = always_success.hash_type().into();
    let user_lock = cid_protocol::Script {
        code_hash: cid_code_hash,
        hash_type: cid_hash_type,
        args: vec![0xE1; 20],
    };
    let payload_bytes = encode_payload_v0(&PayloadV0 {
        version: 0,
        target: TargetAsset::Ckb,
        price: PRICE_SCALE,
        slippage_bps: 10_000,
        residual_seq: 0,
        order_time: 0,
    })
    .expect("payload");
    let lock_args = cid_protocol::CidArgs::new(
        scenario.process_type_hash,
        user_lock,
        cid_protocol::Payload {
            data: payload_bytes,
        },
    )
    .encode()
    .expect("cid args");
    let unmatched_lock = Script::new_builder()
        .code_hash(cid_code_hash.pack())
        .hash_type(cid_hash_type)
        .args(lock_args.pack())
        .build();
    let type_args = packed_script_args_len(xudt_1_type.as_slice()).expect("type args");
    let unmatched_cap = occupied_capacity_shannons(
        unmatched_lock.args().raw_data().len(),
        Some(type_args),
        XUDT_DATA_LEN,
    ) + 10 * CKB;
    let unmatched_output =
        ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellOutput::new_builder()
            .capacity(unmatched_cap)
            .lock(unmatched_lock)
            .type_(Some(xudt_1_type).pack())
            .build();
    let unmatched_data = encode_xudt_amount(1_000_000_000_000_000_000u128);
    let unmatched_op = OutPoint::new_builder()
        .tx_hash([0x04u8; 32].pack())
        .index(0u32)
        .build();

    let host = scenario.mock_host();
    host.insert_cell_bytes(
        unmatched_op.as_slice(),
        unmatched_output.as_slice(),
        unmatched_data.clone(),
    )
    .expect("insert unmatched cell");

    let feed = vec![
        cid_intention_filter::IntentionCell {
            out_point: unmatched_op.as_slice().to_vec(),
            output: unmatched_output.as_slice().to_vec(),
            data: unmatched_data,
            confirmation_block_number: 999,
        },
        scenario.ask.wire(),
        scenario.bid.wire(),
    ];

    let exec = cid_process_executor::ProcessExecutor::new(scenario.guest.clone());
    let ctx = exec.new_context().expect("new_context");
    let ctx = exec
        .handle(&cid_intention_filter::HandleRequest {
            context: ctx,
            intentions: feed,
        })
        .expect("handle");
    let assembled = exec
        .assemble(&ctx, host)
        .expect("assemble")
        .expect("must settle the matching CKB/xUDT_2 pair");

    // Only state + ask + bid are spent (unmatched xUDT_1 stays live), and the
    // finalized tx must verify on chain with the xUDT_2 fee cell collected.
    assert_eq!(assembled.inputs.len(), 3);
    let rpc = scenario.seed_rpc();
    let mut skeleton = skeleton_from(&scenario, &assembled);
    attach_deps(&scenario, &rpc, &mut skeleton);
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).expect("unmatched xUDT_1 must not break Verify on CKB/xUDT_2");
}

// ---------------------------------------------------------------------------
// Residual provenance (audit P1): SSRI only lets a residual (residual_seq > 0)
// inherit its order_time when its creating transaction output this Process's
// TYPE_ID state cell.
// ---------------------------------------------------------------------------

use cid_process_executor::MockHost;
use ckb_cinnabar_calculator::re_exports::ckb_types::packed::{
    Bytes as PackedBytes, CellOutputVec, OutPoint as PackedOutPoint, RawTransaction,
};
use simple_orderbook_policy::encode_payload_v0;

/// Height that confirmed the competing newer first-order ask.
const NEWER_ASK_HEIGHT: u64 = 2_000;
/// Original order time inherited by the genuine residual (earlier than the ask).
const RESIDUAL_ORDER_TIME: u64 = 500;

/// Copy of the scenario ask with a different payload, user tag and out point.
fn ask_variant(
    scenario: &Scenario,
    tx_hash: [u8; 32],
    user_tag: u8,
    residual_seq: u64,
    order_time: u64,
    confirmation_block_number: u64,
) -> crate::fixture::Intention {
    let mut cid = CidArgs::decode(&scenario.ask.lock_args).expect("ask cid args");
    let mut payload =
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).expect("ask payload");
    payload.residual_seq = residual_seq;
    payload.order_time = order_time;
    cid.entry.payload.data = encode_payload_v0(&payload).expect("encode payload");
    cid.entry.user_lock.args = vec![user_tag];
    let lock_args = cid.encode().expect("encode cid args");
    assert_eq!(
        lock_args.len(),
        scenario.ask.lock_args.len(),
        "variant keeps the ask lock args length, so capacity stays valid"
    );
    let output = scenario
        .ask
        .cell
        .output
        .clone()
        .as_builder()
        .lock(
            scenario
                .ask
                .cell
                .output
                .lock()
                .as_builder()
                .args(lock_args.clone().pack())
                .build(),
        )
        .build();
    crate::fixture::Intention {
        out_point: PackedOutPoint::new_builder()
            .tx_hash(tx_hash.pack())
            .index(0u32)
            .build(),
        cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(output, Vec::new()),
        confirmation_block_number,
        lock_args,
    }
}

/// A transaction that created a cell. with_state adds this Process's TYPE_ID
/// state cell output, as every real Process settlement does.
fn creating_tx(scenario: &Scenario, with_state: bool, salt: u8) -> Transaction {
    let mut outputs = vec![scenario
        .ask
        .cell
        .output
        .clone()
        .as_builder()
        .capacity((200 + u64::from(salt)) * CKB)
        .build()];
    let mut data = vec![PackedBytes::default()];
    if with_state {
        outputs.push(scenario.state_cell.output.clone());
        data.push(scenario.state_cell.data.clone().pack());
    }
    Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .outputs(CellOutputVec::new_builder().set(outputs).build())
                .outputs_data(data)
                .build(),
        )
        .witnesses(vec![PackedBytes::default()])
        .build()
}

fn tx_hash32(tx: &Transaction) -> [u8; 32] {
    tx.calc_tx_hash().unpack()
}

fn host_with(
    scenario: &Scenario,
    extra: &[&crate::fixture::Intention],
    txs: &[Transaction],
) -> MockHost {
    let host = scenario.mock_host();
    for intention in extra {
        host.insert_cell_bytes(
            intention.out_point.as_slice(),
            intention.cell.output.as_slice(),
            intention.cell.data.clone(),
        )
        .expect("insert extra intention");
    }
    for tx in txs {
        host.insert_transaction_bytes(tx_hash32(tx), tx.as_slice().to_vec());
    }
    host
}

/// new_context -> handle (served by host) -> assemble (served by host).
fn assemble_with_host(
    scenario: &Scenario,
    feed: &[IntentionCell],
    host: MockHost,
) -> Option<AssembledTx> {
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let mut context = executor.new_context().expect("Process.new_context");
    for chunk in feed.chunks(4) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = executor
            .handle_argv_with_host(&context, &encoded, host.clone())
            .expect("Process.handle");
    }
    executor.assemble(&context, host).expect("Process.assemble")
}

fn spent(assembled: &AssembledTx, intention: &crate::fixture::Intention) -> bool {
    let tx = Transaction::from_slice(assembled.as_molecule_bytes()).expect("parse assembled tx");
    tx.raw()
        .inputs()
        .into_iter()
        .any(|input| input.previous_output().as_slice() == intention.out_point.as_slice())
}

fn rpc_with(scenario: &Scenario, extra: &[(&crate::fixture::Intention, u64)]) -> FakeRpcClient {
    let mut rpc = scenario.seed_rpc();
    for (intention, height) in extra {
        rpc.insert_fake_cell(
            intention.out_point.clone(),
            intention.cell.clone(),
            Some(ckb_cinnabar_calculator::simulation::fake_header_view(
                *height, *height, *height,
            )),
        );
    }
    rpc
}

fn skeleton_with(
    scenario: &Scenario,
    assembled: &AssembledTx,
    extra: &[&crate::fixture::Intention],
) -> TransactionSkeleton {
    let tx = Transaction::from_slice(assembled.as_molecule_bytes()).expect("parse assembled tx");
    let mut skeleton = TransactionSkeleton::from_packed_transaction(&tx);
    for input in skeleton.inputs.iter_mut() {
        let out_point = input.input.previous_output();
        let cell = scenario
            .cell_by_out_point(&out_point)
            .cloned()
            .or_else(|| {
                extra
                    .iter()
                    .find(|i| i.out_point.as_slice() == out_point.as_slice())
                    .map(|i| i.cell.clone())
            })
            .unwrap_or_else(|| panic!("assembled input is not a fixture cell: {out_point:?}"));
        input.output = cell;
        input.with_data = true;
    }
    skeleton
}

#[test]
fn verified_real_residual_keeps_original_time_priority() {
    let scenario = Scenario::build();
    let created_by = creating_tx(&scenario, true, 1);
    // Genuine residual of an ask first confirmed at height 500.
    let residual = ask_variant(
        &scenario,
        tx_hash32(&created_by),
        0xA2,
        1,
        RESIDUAL_ORDER_TIME,
        1_500,
    );
    // Newer competing ask at the same price, confirmed at 2000.
    let newer = ask_variant(&scenario, [0x05; 32], 0xA3, 0, 0, NEWER_ASK_HEIGHT);
    // The residual is fed last, so feed order alone would not favour it.
    let feed = vec![newer.wire(), scenario.bid.wire(), residual.wire()];
    let host = host_with(&scenario, &[&newer, &residual], &[created_by]);
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("residual and bid must settle");

    assert!(
        spent(&assembled, &residual),
        "verified residual inherits order_time 500 and wins priority"
    );
    assert!(
        !spent(&assembled, &newer),
        "newer ask at the same price must stay live"
    );

    let rpc = rpc_with(&scenario, &[(&residual, 1_500), (&newer, NEWER_ASK_HEIGHT)]);
    let mut skeleton = skeleton_with(&scenario, &assembled, &[&residual, &newer]);
    attach_deps_for(&scenario, &rpc, &mut skeleton, &[&residual, &newer]);
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).expect("settlement with the real residual must verify");
}

fn forged_residual_case(creating: Option<Transaction>) {
    let scenario = Scenario::build();
    let forged_hash = creating.as_ref().map(tx_hash32).unwrap_or([0x06; 32]);
    // Forged residual claiming the earliest possible time.
    let forged = ask_variant(&scenario, forged_hash, 0xA4, 1, 1, 3_000);
    // Legitimate first-order ask confirmed at 1000.
    let feed = vec![forged.wire(), scenario.ask.wire(), scenario.bid.wire()];
    let txs: Vec<Transaction> = creating.into_iter().collect();
    let host = host_with(&scenario, &[&forged], &txs);
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("legitimate ask and bid must settle");

    assert!(
        !spent(&assembled, &forged),
        "forged residual must be skipped by SSRI"
    );
    assert!(
        spent(&assembled, &scenario.ask),
        "legitimate ask must fill instead of the forged residual"
    );
    assert!(spent(&assembled, &scenario.bid));

    let rpc = rpc_with(&scenario, &[(&forged, 3_000)]);
    let mut skeleton = skeleton_with(&scenario, &assembled, &[&forged]);
    attach_deps(&scenario, &rpc, &mut skeleton);
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).expect("settlement of the legitimate orders must verify");
}

#[test]
fn forged_residual_with_unknown_creating_tx_is_skipped() {
    forged_residual_case(None);
}

#[test]
fn forged_residual_created_without_process_state_is_skipped() {
    let scenario = Scenario::build();
    forged_residual_case(Some(creating_tx(&scenario, false, 2)));
}

#[test]
fn residual_with_zero_order_time_is_skipped() {
    let scenario = Scenario::build();
    let created_by = creating_tx(&scenario, true, 3);
    let bad = ask_variant(&scenario, tx_hash32(&created_by), 0xA5, 1, 0, 10);
    let feed = vec![bad.wire(), scenario.bid.wire()];
    let host = host_with(&scenario, &[&bad], &[created_by]);
    assert!(
        assemble_with_host(&scenario, &feed, host).is_none(),
        "residual_seq > 0 with order_time 0 is not a valid residual"
    );
}

/// attach_deps for settlements that may spend Intentions outside the scenario's
/// ask / bid.
fn attach_deps_for(
    scenario: &Scenario,
    rpc: &FakeRpcClient,
    skeleton: &mut TransactionSkeleton,
    extra: &[&crate::fixture::Intention],
) {
    let mut operations: Vec<Box<dyn Operation<FakeRpcClient>>> = vec![
        Box::new(AddFakeContractCelldep {
            name: GUEST_CONTRACT.to_string(),
            contract_data: scenario.guest.clone(),
            type_id_args: None,
        }),
        Box::new(AddFakeAlwaysSuccessCelldep {}),
        Box::new(AddFakeContractCelldep {
            name: XUDT_CONTRACT.to_string(),
            contract_data: scenario.xudt.clone(),
            type_id_args: None,
        }),
    ];
    let intention_inputs: Vec<usize> = skeleton
        .inputs
        .iter()
        .enumerate()
        .filter(|(_, input)| {
            let op = input.input.previous_output();
            scenario.is_intention(&op)
                || extra
                    .iter()
                    .any(|i| i.out_point.as_slice() == op.as_slice())
        })
        .map(|(index, _)| index)
        .collect();
    assert_eq!(
        intention_inputs.len(),
        2,
        "settlement spends both Intentions"
    );
    operations.extend(intention_inputs.into_iter().map(|input_index| {
        Box::new(AddHeaderDepByInputIndex { input_index }) as Box<dyn Operation<FakeRpcClient>>
    }));
    TransactionCalculator::default()
        .instruction(Instruction::new(operations))
        .apply_skeleton(rpc, skeleton)
        .expect("attach cell deps and header deps");
}
