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
use cid_process_executor::{vm::call_ssri_method, AssembledTx, ExecutorError, ProcessExecutor};
use cid_protocol::CidArgs;
use ckb_cinnabar_calculator::{
    instruction::Instruction,
    operation::{basic::AddHeaderDepByInputIndex, Operation},
    re_exports::ckb_types::{
        core::ScriptHashType,
        packed::{Byte32, CellOutput, Script, Transaction},
        prelude::{Builder, Entity, Pack, Unpack},
        H256,
    },
    simulation::{
        AddFakeAlwaysSuccessCelldep, AddFakeContractCelldep, FakeRpcClient, TransactionSimulator,
    },
    skeleton::TransactionSkeleton,
    CalculatorError, TransactionCalculator,
};
use executor_types::prelude::Entity as ExecutorEntity;
use simple_orderbook_policy::{
    decode_state, encode_state, fee_from_tx_molecule_len, occupied_capacity_shannons,
    parse_xudt_amount, OrderbookState, PayloadV0, ProcessLockArgs, TargetAsset, TradingPair,
    CKB_TYPE_HASH, FEE_RATE_DEFAULT_PERMILLE, PRICE_SCALE,
};

use crate::fixture::{
    guest_binary, Scenario, BID_AMOUNT, CKB, GUEST_CONTRACT, PROCESS_CODE_ID, XUDT_CONTRACT,
};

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
    let host = scenario.mock_host();
    for chunk in feed.chunks(plan.handle_size as usize) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = executor
            .handle_argv_with_host(&context, &encoded, host.clone())
            .expect("Process.handle");
    }
    executor.assemble(&context, host).expect("Process.assemble")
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
            type_id_args: Some(PROCESS_CODE_ID.parse().unwrap()),
        }),
        Box::new(AddFakeAlwaysSuccessCelldep {}),
        Box::new(AddFakeContractCelldep {
            name: XUDT_CONTRACT.to_string(),
            contract_data: scenario.xudt.clone(),
            type_id_args: Some(
                "44ec8b96663e06cc94c8c468a4d46d7d9af69eaf418f6390c9f11bb763dda0ae"
                    .parse()
                    .unwrap(),
            ),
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

// Independent Explorer vectors: xUDT args and the resulting full script hash.
const TESTNET_TOKENS: [(&str, &str); 4] = [
    // DOSOPEOPLE
    (
        "bf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc",
        "0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4",
    ),
    // STT
    (
        "a64698de85da2d94cad8853f32e085a53f6bb8e30d1da91ffb9f6d052f132585",
        "0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f",
    ),
    // BTTT
    (
        "7f4417b26f803ed049dc1d8cff0d244bad45852fc20ce9282317461f7adcf68d",
        "0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c",
    ),
    // ABC
    (
        "c8dad273c2551fcabe9a9a2840daa7a2d858b7b591f1a666596a8e2571da0d7a",
        "0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a",
    ),
];

fn testnet_xudt(args: &str) -> Script {
    let code = "25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb"
        .parse::<H256>()
        .unwrap();
    Script::new_builder()
        .code_hash(code.pack())
        .hash_type(ScriptHashType::Type)
        .args(args.parse::<H256>().unwrap().as_bytes().pack())
        .build()
}

fn pack_fee_lock(lock: &cid_protocol::Script) -> Script {
    Script::new_builder()
        .code_hash(lock.code_hash.pack())
        .hash_type(lock.hash_type)
        .args(lock.args.pack())
        .build()
}

fn four_market_state() -> Vec<u8> {
    let fee_lock = cid_protocol::Script {
        code_hash: [
            0x9b, 0xd7, 0xe0, 0x6f, 0x3e, 0xcf, 0x4b, 0xe0, 0xf2, 0xfc, 0xd2, 0x18, 0x8b, 0x23,
            0xf1, 0xb9, 0xfc, 0xc8, 0x8e, 0x5d, 0x4b, 0x65, 0xa8, 0x63, 0x7b, 0x17, 0x72, 0x3b,
            0xbd, 0xa3, 0xcc, 0xe8,
        ],
        hash_type: cid_protocol::SCRIPT_HASH_TYPE_TYPE,
        args: vec![
            0x94, 0x0f, 0x04, 0xac, 0xe4, 0xba, 0x9f, 0x2e, 0x59, 0xef, 0x1a, 0x1a, 0xf6, 0xf9,
            0x9d, 0x9e, 0xea, 0x25, 0xca, 0x8d,
        ],
    };
    encode_state(&OrderbookState {
        timeout_blocks: 25,
        xudt_fee_lock: fee_lock,
        pairs: TESTNET_TOKENS
            .iter()
            .map(|(args, _)| TradingPair {
                base: CKB_TYPE_HASH,
                quote: testnet_xudt(args).calc_script_hash().unpack(),
            })
            .collect(),
        fee_rate_permille: FEE_RATE_DEFAULT_PERMILLE,
    })
    .expect("encode four-market state")
}

#[test]
fn init_state_empty_and_cli_salt_select_the_same_generic_default() {
    let guest = guest_binary();
    // 16-byte instance salt from the original testnet State Cell.
    let salt = [
        0xc2, 0x9f, 0x38, 0x7c, 0xbf, 0x08, 0xcd, 0x8b, 0xcc, 0x70, 0x9b, 0x0c, 0x71, 0x24, 0xf1,
        0x0e,
    ];
    let data = call_ssri_method(&guest, "Process.init_state", &salt).unwrap();
    assert_eq!(
        data,
        call_ssri_method(&guest, "Process.init_state", &[]).unwrap()
    );
    let state = decode_state(&data).unwrap();
    assert_eq!(state.timeout_blocks, 25);
    assert_eq!(state.fee_rate_permille, 3);
    assert!(state.pairs.is_empty());
    assert_eq!(state.xudt_fee_lock.code_hash, [0u8; 32]);
    assert!(state.xudt_fee_lock.args.is_empty());
}

#[test]
fn init_state_canonical_four_market_stdin_round_trips() {
    let guest = guest_binary();
    let data = four_market_state();
    assert_eq!(
        call_ssri_method(&guest, "Process.init_state", &data).unwrap(),
        data
    );
    let state = decode_state(&data).unwrap();
    assert_eq!(state.pairs.len(), TESTNET_TOKENS.len());
    for (pair, (args, quote)) in state.pairs.iter().zip(TESTNET_TOKENS) {
        assert_eq!(pair.base, CKB_TYPE_HASH);
        assert_eq!(format!("{:#x}", Byte32::from(pair.quote)), quote);
        assert_eq!(testnet_xudt(args).calc_script_hash().as_slice(), pair.quote);
        assert_eq!(simple_orderbook_policy::decimals_of(&pair.quote), Some(8));
    }
    let fee_lock = pack_fee_lock(&state.xudt_fee_lock);
    assert_eq!(
        format!("{:#x}", fee_lock.calc_script_hash()),
        "0xc97b60038e61afcba164ec5a1c49d4b2e573b2c2166ff03522bd8c6dbf2c7737"
    );
}

fn testnet_scenario(args: &str) -> Scenario {
    let mut scenario = Scenario::build();
    let data = four_market_state();
    scenario.state_cell.data =
        call_ssri_method(&scenario.guest, "Process.init_state", &data).unwrap();
    scenario.xudt_type = testnet_xudt(args);
    scenario.xudt_type_hash = scenario.xudt_type.calc_script_hash().unpack();
    scenario.with_amounts(crate::fixture::ASK_AMOUNT, 100_000_000)
}

#[test]
fn init_state_four_eight_decimal_markets_settle_and_verify() {
    for (args, _) in TESTNET_TOKENS {
        let scenario = testnet_scenario(args);
        let state = decode_state(&scenario.state_cell.data).unwrap();
        let fee_lock = pack_fee_lock(&state.xudt_fee_lock);
        // CLI 0.1.9 supplies 10 spare CKB. No separate token fee fits.
        let lean = scenario.with_state_headroom(10 * CKB);
        let (rpc, tx) = finalized(&lean);
        assert_eq!(tx.outputs[0].data, lean.state_cell.data);
        assert_eq!(tx.outputs.len(), 3);
        assert_eq!(parse_xudt_amount(&tx.outputs[1].data), Some(100_000_000));
        verify(&rpc, tx).expect("default market must settle with CLI funding");

        let funded = lean.with_state_headroom(200 * CKB);
        let (rpc, tx) = finalized(&funded);
        assert_eq!(tx.outputs.len(), 4);
        assert_eq!(tx.outputs[3].output.lock(), fee_lock);
        assert_eq!(tx.outputs[3].type_script(), Some(funded.xudt_type.clone()));
        assert_eq!(parse_xudt_amount(&tx.outputs[1].data), Some(99_700_000));
        assert_eq!(parse_xudt_amount(&tx.outputs[3].data), Some(300_000));
        verify(&rpc, tx).expect("the fee output must pass Verify and the xUDT type script");
    }
}

// The testnet CID code TYPE_ID used in the CCC output vectors. The State
// TYPE_ID and lock (including instance salt) are read from the first Cell.
const CID_CODE_ID: &str = "dfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25";

fn ccc_scenarios() -> Vec<Scenario> {
    use ckb_cinnabar_calculator::skeleton::CellOutputEx;

    fn bytes(hex: &str) -> Vec<u8> {
        let s = hex.strip_prefix("0x").unwrap();
        assert_eq!(s.len() % 2, 0);
        (0..s.len())
            .step_by(2)
            .map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap())
            .collect()
    }

    // wallet.test.ts constructs the bid and ask via the application's
    // preview and submission paths. Preserve the entire output and data.
    let mut cells = include_str!("../fixtures/ccc-testnet.txt")
        .lines()
        .map(|line| {
            let (output, data) = line.split_once(' ').unwrap();
            CellOutputEx::new(CellOutput::from_slice(&bytes(output)).unwrap(), bytes(data))
        });
    let state = cells.next().unwrap();
    let mut scenarios = Vec::new();
    for (args, _) in TESTNET_TOKENS {
        let mut scenario = testnet_scenario(args);
        assert_eq!(scenario.state_cell.data, state.data);
        scenario.state_cell = state.clone();
        scenario.process_lock = state.output.lock();
        scenario.process_type = state.output.type_().to_opt().unwrap();
        scenario.process_type_hash = scenario.process_type.calc_script_hash().unpack();
        for intent in [&mut scenario.ask, &mut scenario.bid] {
            intent.cell = cells.next().unwrap();
            intent.lock_args = intent.cell.output.lock().args().raw_data().to_vec();
        }
        assert_eq!(
            scenario.bid.cell.type_script(),
            Some(scenario.xudt_type.clone())
        );
        scenarios.push(scenario);
    }
    assert!(cells.next().is_none());
    scenarios
}

#[test]
fn assemble_finds_state_after_unrelated_type_ids_and_other_instances() {
    let scenario = ccc_scenarios().remove(0);
    let feed = scenario.feed();
    let expected = assemble(&scenario, &feed).expect("baseline settlement");
    let host = scenario.mock_host();

    // MockHost sorts by the primary script. Zero-prefixed TYPE_ID args
    // precede the real State, as do the smaller instance salts on its lock.
    const UNRELATED: u32 = 1024;
    let mut lock_args = ProcessLockArgs::decode(&scenario.process_lock.args().raw_data()).unwrap();
    for i in 0..UNRELATED + 16 {
        let mut args = [0; 32];
        args[28..].copy_from_slice(&i.to_be_bytes());
        let typ = scenario
            .process_type
            .clone()
            .as_builder()
            .args(args)
            .build();
        let lock = if i < UNRELATED {
            scenario.ask.cell.output.lock()
        } else {
            lock_args.instance_salt = (i - UNRELATED).to_be_bytes().to_vec();
            scenario
                .process_lock
                .clone()
                .as_builder()
                .args(lock_args.encode().unwrap().pack())
                .build()
        };
        let output = scenario
            .state_cell
            .output
            .clone()
            .as_builder()
            .lock(lock)
            .type_(Some(typ).pack())
            .build();
        let op = PackedOutPoint::new_builder()
            .tx_hash([0x42; 32].pack())
            .index(i)
            .build();
        host.insert_cell_bytes(
            op.as_slice(),
            output.as_slice(),
            scenario.state_cell.data.clone(),
        )
        .unwrap();
    }

    let actual = assemble_with_host(&scenario, &feed, host.clone()).expect("settlement");
    assert_eq!(actual.as_molecule_bytes(), expected.as_molecule_bytes());
    assert!(assemble_with_host(&scenario, &feed[..1], host).is_none());
}

#[test]
fn assemble_distinguishes_missing_state_from_spent_counterparty() {
    let scenario = Scenario::build();
    let context =
        handle_with_host_result(&scenario, &scenario.feed()[..1], scenario.mock_host()).unwrap();
    let host = MockHost::new();
    host.insert_cell_bytes(
        scenario.ask.out_point.as_slice(),
        scenario.ask.cell.output.as_slice(),
        scenario.ask.cell.data.clone(),
    )
    .unwrap();
    let executor = ProcessExecutor::new(scenario.guest.clone());
    assert!(matches!(
        executor.assemble(&context, host.clone()),
        Err(ExecutorError::Incompatible(ERROR_READ_FAILED))
    ));

    // Both were selected, but the bid has since been spent.
    host.insert_cell_bytes(
        scenario.state_out_point.as_slice(),
        scenario.state_cell.output.as_slice(),
        scenario.state_cell.data.clone(),
    )
    .unwrap();
    assert!(assemble_with_host(&scenario, &scenario.feed(), host).is_none());
}

#[test]
fn ccc_orders_match_the_deployed_state() {
    for scenario in ccc_scenarios() {
        let (_, tx) = finalized(&scenario);
        assert_eq!(tx.outputs[0].data, scenario.state_cell.data);
        assert_eq!(tx.outputs[0].output.lock(), scenario.process_lock);
        assert_eq!(tx.outputs[0].type_script(), Some(scenario.process_type));
        assert_eq!(tx.outputs.len(), 3);
        assert_eq!(parse_xudt_amount(&tx.outputs[1].data), Some(100_000_000));
    }
}

// Exercise the independently built dispatcher without depending on a
// developer's checkout layout or checking a second binary into this tree.
#[test]
#[ignore = "set CID_LOCK_BINARY to the rebuilt RISC-V dispatcher and run with --ignored"]
fn testnet_markets_with_real_cid() {
    let binary = std::fs::read(std::env::var("CID_LOCK_BINARY").expect("CID_LOCK_BINARY")).unwrap();
    for scenario in ccc_scenarios() {
        let (rpc, mut tx) = finalized(&scenario);
        TransactionCalculator::default()
            .instruction(Instruction::new(vec![Box::new(AddFakeContractCelldep {
                name: "cid".into(),
                contract_data: binary.clone(),
                type_id_args: Some(CID_CODE_ID.parse().unwrap()),
            })]))
            .apply_skeleton(&rpc, &mut tx)
            .unwrap();
        top_up_state_fee(&mut tx);
        verify(&rpc, tx).expect("CID, Process and xUDT must agree on the same settlement");
    }
}

#[test]
fn handle_rejects_an_unregistered_token_on_the_same_testnet_deployment() {
    let scenario = testnet_scenario(&"12".repeat(32));
    let selected = handle_selected(&scenario, &[scenario.bid.wire()], scenario.mock_host());
    assert!(selected.is_empty());
}

#[test]
fn init_state_does_not_cross_distinct_eight_decimal_tokens() {
    let first = testnet_scenario(TESTNET_TOKENS[0].0);
    let second = testnet_scenario(TESTNET_TOKENS[1].0);
    let mixed = Scenario {
        bid: second.bid,
        ..first
    };
    assert!(assemble(&mixed, &mixed.feed()).is_none());
}

#[test]
fn init_state_preserves_a_canonical_custom_market_byte_for_byte() {
    let scenario = Scenario::build();
    let mut state = decode_state(&scenario.state_cell.data).unwrap();
    state.timeout_blocks = 42;
    state.fee_rate_permille = 7;
    let data = simple_orderbook_policy::encode_state(&state).unwrap();
    assert_eq!(
        call_ssri_method(&scenario.guest, "Process.init_state", &data).unwrap(),
        data
    );
}

#[test]
fn init_state_does_not_create_a_default_market_on_stdin_overflow() {
    let input = vec![0x55; cid_intention_filter::HANDLE_STDIN_MAX + 1];
    assert!(matches!(
        call_ssri_method(&guest_binary(), "Process.init_state", &input),
        Err(ExecutorError::Incompatible(ERROR_READ_FAILED))
    ));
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
        .handle_with_host(
            &cid_intention_filter::HandleRequest {
                context: ctx,
                intentions: feed,
            },
            host.clone(),
        )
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
// Residual provenance (audit P1): SSRI only lets a residual inherit order_time
// when its full lineage back to a first order is verified off-chain.

use cid_process_executor::{HostQuery, HostQueryError, MockHost};
use ckb_cinnabar_calculator::re_exports::ckb_types::packed::{
    CellOutputVec, OutPoint as PackedOutPoint, RawTransaction,
};
use simple_orderbook_policy::{encode_payload_v0, encode_xudt_amount};

/// CKB `MAX_BLOCK_BYTES` plus the 24-byte `TransactionQueryResult` wrapper.
const MAX_TX_QUERY_BYTES: usize = 597_000 + 24;
/// Old guest cap that sat below a chain-legal creating transaction.
const OLD_TX_QUERY_CAP: usize = 512 * 1024;

const ROOT_HEIGHT: u64 = 500;
const COMPETING_HEIGHT: u64 = 1_000;
const SETTLEMENT_HEIGHT: u64 = 1_500;

fn cell_creating_tx(output: &CellOutput, data: &[u8], salt: u8) -> Transaction {
    Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .outputs(
                    CellOutputVec::new_builder()
                        .set(vec![output.clone()])
                        .build(),
                )
                .outputs_data(vec![data.to_vec().pack()])
                .build(),
        )
        .witnesses(vec![[salt].pack()])
        .build()
}

fn tx_hash32(tx: &Transaction) -> [u8; 32] {
    tx.calc_tx_hash().unpack()
}

fn rebind_intention(
    intention: &crate::fixture::Intention,
    tx_hash: [u8; 32],
    confirmation_block_number: u64,
) -> crate::fixture::Intention {
    let mut out = intention.clone();
    out.out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash.pack())
        .index(0u32)
        .build();
    out.confirmation_block_number = confirmation_block_number;
    out
}

fn ask_variant(
    base: &crate::fixture::Intention,
    tx_hash: [u8; 32],
    user_tag: u8,
    residual_seq: u64,
    order_time: u64,
    confirmation_block_number: u64,
) -> crate::fixture::Intention {
    let mut cid = CidArgs::decode(&base.lock_args).expect("cid args");
    let mut payload =
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).expect("payload");
    payload.residual_seq = residual_seq;
    payload.order_time = order_time;
    cid.entry.payload.data = encode_payload_v0(&payload).expect("encode payload");
    cid.entry.user_lock.args = vec![user_tag];
    let lock_args = cid.encode().expect("encode");
    assert_eq!(lock_args.len(), base.lock_args.len());
    let output = base
        .cell
        .output
        .clone()
        .as_builder()
        .lock(
            base.cell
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
        cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(output, base.cell.data.clone()),
        confirmation_block_number,
        lock_args,
    }
}

fn host_with_txs(
    scenario: &Scenario,
    extras: &[&crate::fixture::Intention],
    txs: &[(&Transaction, u64)],
) -> MockHost {
    let host = scenario.mock_host();
    for intention in extras {
        host.insert_cell_bytes(
            intention.out_point.as_slice(),
            intention.cell.output.as_slice(),
            intention.cell.data.clone(),
        )
        .expect("insert intention");
    }
    for (tx, height) in txs {
        host.insert_transaction_bytes_with_block(tx_hash32(tx), tx.as_slice().to_vec(), *height);
    }
    host
}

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

fn decode_handle_result(stdout: &[u8]) -> (Vec<u8>, u8) {
    assert!(stdout.len() >= 12, "HandleResult table");
    let full = u32::from_le_bytes(stdout[0..4].try_into().unwrap()) as usize;
    assert_eq!(full, stdout.len());
    let off0 = u32::from_le_bytes(stdout[4..8].try_into().unwrap()) as usize;
    let off1 = u32::from_le_bytes(stdout[8..12].try_into().unwrap()) as usize;
    let field0 = &stdout[off0..off1];
    let len = u32::from_le_bytes(field0[0..4].try_into().unwrap()) as usize;
    assert_eq!(field0.len(), 4 + len);
    (field0[4..].to_vec(), stdout[off1])
}

#[derive(serde::Serialize, serde::Deserialize)]
struct Scan {
    process: [u8; 32],
    count: u32,
    digest: [u8; 32],
    orders: Vec<u8>,
}

#[derive(serde::Serialize, serde::Deserialize)]
struct HandleContext {
    #[serde(with = "serde_molecule::dynvec_serde")]
    scans: Vec<Scan>,
}

fn decode_handle_stdout(stdout: &[u8]) -> HandleContext {
    let (context, assemble) = decode_handle_result(stdout);
    assert_eq!(assemble, 0, "Orderbook keeps scanning until the feed ends");
    serde_molecule::from_slice(&context, false).expect("decode handle context")
}

/// Run `Process.handle` only and return the selected out points.
fn handle_selected(scenario: &Scenario, feed: &[IntentionCell], host: MockHost) -> Vec<Vec<u8>> {
    handle_selected_with_cycles(scenario, feed, host, None)
}

/// Test-only SSRI budget for histories whose size-optimized hash checks exceed
/// the offline executor default of 70_000_000 cycles.
const LARGE_HISTORY_SSRI_CYCLES: u64 = 120_000_000;

fn handle_selected_with_cycles(
    scenario: &Scenario,
    feed: &[IntentionCell],
    host: MockHost,
    max_cycles: Option<u64>,
) -> Vec<Vec<u8>> {
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let mut context = executor.new_context().expect("Process.new_context");
    for chunk in feed.chunks(4) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = match max_cycles {
            Some(budget) => cid_process_executor::vm::call_ssri_method_with_argv_cycles(
                &scenario.guest,
                "Process.handle",
                &[context.as_slice(), encoded.as_slice()],
                host.clone(),
                budget,
            )
            .expect("Process.handle"),
            None => executor
                .handle_argv_with_host(&context, &encoded, host.clone())
                .expect("Process.handle"),
        };
    }
    if context.is_empty() {
        return Vec::new();
    }
    let ctx = decode_handle_stdout(&context);
    ctx.scans
        .iter()
        .flat_map(|s| s.orders.as_chunks::<76>().0)
        .map(|r| r[..36].to_vec())
        .collect()
}

fn assemble_with_host_cycles(
    scenario: &Scenario,
    feed: &[IntentionCell],
    host: MockHost,
    max_cycles: u64,
) -> Option<AssembledTx> {
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let mut context = executor.new_context().expect("Process.new_context");
    for chunk in feed.chunks(4) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = cid_process_executor::vm::call_ssri_method_with_argv_cycles(
            &scenario.guest,
            "Process.handle",
            &[context.as_slice(), encoded.as_slice()],
            host.clone(),
            max_cycles,
        )
        .expect("Process.handle");
    }
    let response = cid_process_executor::vm::call_ssri_method_with_argv_cycles(
        &scenario.guest,
        "Process.assemble",
        &[context.as_slice()],
        host,
        max_cycles,
    )
    .expect("Process.assemble");
    if response.is_empty() {
        None
    } else {
        Some(AssembledTx::from_bytes(&response).expect("assembled tx"))
    }
}

fn selected_contains(selected: &[Vec<u8>], intention: &crate::fixture::Intention) -> bool {
    selected
        .iter()
        .any(|op| op.as_slice() == intention.out_point.as_slice())
}

fn pad_tx_witness(tx: &Transaction, pad_len: usize) -> Transaction {
    let mut witnesses: Vec<_> = tx.witnesses().into_iter().collect();
    witnesses.push(vec![0u8; pad_len].pack());
    Transaction::new_builder()
        .raw(tx.raw())
        .witnesses(witnesses)
        .build()
}

fn intention_with_user_lock(
    intention: &crate::fixture::Intention,
    user_lock: cid_protocol::Script,
) -> crate::fixture::Intention {
    let mut cid = CidArgs::decode(&intention.lock_args).expect("cid args");
    cid.entry.user_lock = user_lock;
    let lock_args = cid.encode().expect("encode cid args");
    let output = intention.cell.output.clone();
    let type_args_len = output.type_().to_opt().map(|t| t.args().raw_data().len());
    let data_len = intention.cell.data.len();
    let old_occ = occupied_capacity_shannons(
        output.lock().args().raw_data().len(),
        type_args_len,
        data_len,
    );
    let new_occ = occupied_capacity_shannons(lock_args.len(), type_args_len, data_len);
    let capacity: u64 = output.capacity().unpack();
    let free = capacity.saturating_sub(old_occ);
    let new_output = output
        .clone()
        .as_builder()
        .capacity(new_occ + free)
        .lock(
            output
                .lock()
                .as_builder()
                .args(lock_args.clone().pack())
                .build(),
        )
        .build();
    crate::fixture::Intention {
        out_point: intention.out_point.clone(),
        cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
            new_output,
            intention.cell.data.clone(),
        ),
        confirmation_block_number: intention.confirmation_block_number,
        lock_args,
    }
}

fn extract_output_locked_to(
    settlement: &Transaction,
    lock: &Script,
    confirmation_block_number: u64,
) -> crate::fixture::Intention {
    for (i, output) in settlement.raw().outputs().into_iter().enumerate() {
        if output.lock().as_slice() != lock.as_slice() {
            continue;
        }
        let data = settlement
            .raw()
            .outputs_data()
            .get(i)
            .expect("data")
            .raw_data()
            .to_vec();
        return crate::fixture::Intention {
            out_point: PackedOutPoint::new_builder()
                .tx_hash(tx_hash32(settlement).pack())
                .index(i as u32)
                .build(),
            cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(output, data),
            confirmation_block_number,
            lock_args: lock.args().raw_data().to_vec(),
        };
    }
    panic!("settlement must emit a payment locked to the disguise CID lock");
}

fn spent(assembled: &AssembledTx, intention: &crate::fixture::Intention) -> bool {
    let tx = Transaction::from_slice(assembled.as_molecule_bytes()).expect("parse");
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
    let tx = Transaction::from_slice(assembled.as_molecule_bytes()).expect("parse");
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

fn extract_residual(scenario: &Scenario, settlement: &Transaction) -> crate::fixture::Intention {
    for (i, output) in settlement.raw().outputs().into_iter().enumerate() {
        let data = settlement
            .raw()
            .outputs_data()
            .get(i)
            .expect("data")
            .raw_data()
            .to_vec();
        let Ok(cid) = CidArgs::decode(&output.lock().args().raw_data()) else {
            continue;
        };
        if cid.process_type_hash != scenario.process_type_hash {
            continue;
        }
        let Ok(payload) = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data)
        else {
            continue;
        };
        if payload.residual_seq == 0 {
            continue;
        }
        let lock_args = output.lock().args().raw_data().to_vec();
        return crate::fixture::Intention {
            out_point: PackedOutPoint::new_builder()
                .tx_hash(tx_hash32(settlement).pack())
                .index(i as u32)
                .build(),
            cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(output, data),
            confirmation_block_number: SETTLEMENT_HEIGHT,
            lock_args,
        };
    }
    panic!("partial fill must emit a residual");
}

/// Prepare a scenario whose ask/bid/state out_points match real creating txs.
fn rebound_partial_scenario() -> (Scenario, Transaction, Transaction, Transaction) {
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let ask_creating = cell_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x11);
    let bid_creating = cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x22);
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    scenario.ask = rebind_intention(&scenario.ask, tx_hash32(&ask_creating), ROOT_HEIGHT);
    scenario.bid = rebind_intention(&scenario.bid, tx_hash32(&bid_creating), ROOT_HEIGHT + 1);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();
    (scenario, ask_creating, bid_creating, state_creating)
}

#[test]
fn verified_real_residual_two_round_keeps_original_time_priority() {
    let (scenario, ask_creating, bid_creating, state_creating) = rebound_partial_scenario();
    let host = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let feed = vec![scenario.ask.wire(), scenario.bid.wire()];
    let assembled_r1 =
        assemble_with_host(&scenario, &feed, host).expect("partial fill must settle");
    let settlement = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let residual = extract_residual(&scenario, &settlement);
    let residual_payload = {
        let cid = CidArgs::decode(&residual.lock_args).unwrap();
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).unwrap()
    };
    assert_eq!(residual_payload.residual_seq, 1);
    assert_eq!(residual_payload.order_time, ROOT_HEIGHT);
    // Sanity: settlement must spend the rebound state + ask.
    assert!(
        settlement
            .raw()
            .inputs()
            .into_iter()
            .any(|i| i.previous_output().as_slice() == scenario.state_out_point.as_slice()),
        "settlement must spend state"
    );
    assert!(
        settlement
            .raw()
            .inputs()
            .into_iter()
            .any(|i| i.previous_output().as_slice() == scenario.ask.out_point.as_slice()),
        "settlement must spend ask"
    );
    let residual_out = settlement
        .raw()
        .outputs()
        .get({
            let i: u32 = residual.out_point.index().unpack();
            i as usize
        })
        .expect("residual output");
    assert_eq!(
        residual_out.as_slice(),
        residual.cell.output.as_slice(),
        "extracted residual output bytes must match settlement"
    );

    // Competing first order confirmed at 1000.
    let mut competing = ask_variant(&scenario.ask, [0u8; 32], 0xC1, 0, 0, COMPETING_HEIGHT);
    let competing_creating = cell_creating_tx(&competing.cell.output, &competing.cell.data, 0x44);
    competing = rebind_intention(&competing, tx_hash32(&competing_creating), COMPETING_HEIGHT);

    let mut new_bid = scenario.bid.clone();
    let new_bid_creating = cell_creating_tx(&new_bid.cell.output, &new_bid.cell.data, 0x55);
    new_bid = rebind_intention(&new_bid, tx_hash32(&new_bid_creating), COMPETING_HEIGHT + 1);

    let feed2 = vec![competing.wire(), new_bid.wire(), residual.wire()];
    let host2 = host_with_txs(
        &scenario,
        &[&competing, &new_bid, &residual],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&competing_creating, COMPETING_HEIGHT),
            (&new_bid_creating, COMPETING_HEIGHT + 1),
        ],
    );
    let assembled =
        assemble_with_host(&scenario, &feed2, host2).expect("residual and bid must settle");
    assert!(
        spent(&assembled, &residual),
        "verified residual inherits order_time 500 and wins priority"
    );
    assert!(
        !spent(&assembled, &competing),
        "competing first order at height 1000 must stay live"
    );

    let rpc = rpc_with(
        &scenario,
        &[
            (&residual, SETTLEMENT_HEIGHT),
            (&competing, COMPETING_HEIGHT),
            (&new_bid, COMPETING_HEIGHT + 1),
        ],
    );
    let mut skeleton = skeleton_with(&scenario, &assembled, &[&residual, &competing, &new_bid]);
    attach_deps_for(
        &scenario,
        &rpc,
        &mut skeleton,
        &[&residual, &competing, &new_bid],
    );
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).expect("two-round residual settlement must verify");
}

#[test]
fn assemble_skips_forged_residual_missing_creating_tx() {
    let scenario = Scenario::build();
    let forged = ask_variant(&scenario.ask, [0x06; 32], 0xA4, 1, 1, 3_000);
    let feed = vec![forged.wire(), scenario.ask.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&forged], &[]);
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("legitimate ask and bid must settle");
    assert!(!spent(&assembled, &forged));
    assert!(spent(&assembled, &scenario.ask));
}

#[test]
fn assemble_skips_residual_whose_creating_tx_has_no_state_input() {
    let scenario = Scenario::build();
    // Creating tx outputs a state-looking cell but does not spend a state input
    // lineage (no inputs at all) — spends-state check fails.
    let bogus = cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x66);
    let forged = ask_variant(&scenario.ask, tx_hash32(&bogus), 0xA5, 1, 1, 3_000);
    // Make forged output match an output of bogus? Lineage also checks output equality.
    // Use a creating tx that outputs the forged cell but has no state input.
    let creating = cell_creating_tx(&forged.cell.output, &forged.cell.data, 0x67);
    let forged = rebind_intention(&forged, tx_hash32(&creating), 3_000);
    let feed = vec![forged.wire(), scenario.ask.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&forged], &[(&creating, 3_000)]);
    let assembled = assemble_with_host(&scenario, &feed, host).expect("legitimate orders settle");
    assert!(!spent(&assembled, &forged));
    assert!(spent(&assembled, &scenario.ask));
    let _ = bogus;
}

#[test]
fn assemble_skips_residual_with_zero_order_time() {
    let scenario = Scenario::build();
    let creating = cell_creating_tx(&scenario.ask.cell.output, &[], 0x68);
    let bad = ask_variant(&scenario.ask, tx_hash32(&creating), 0xA6, 1, 0, 10);
    let creating = cell_creating_tx(&bad.cell.output, &bad.cell.data, 0x68);
    let bad = rebind_intention(&bad, tx_hash32(&creating), 10);
    let feed = vec![bad.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&bad], &[(&creating, 10)]);
    assert!(
        assemble_with_host(&scenario, &feed, host).is_none(),
        "residual_seq > 0 with order_time 0 is not a valid residual"
    );
}

#[test]
fn assemble_skips_payment_output_disguised_as_residual() {
    // Real partial fill: the ask's user_lock is a CID lock whose payload looks
    // like a residual bid (seq=1). The settlement Payment is therefore a live
    // xUDT cell locked to that CID lock. Feeding it back must fail lineage
    // because the Payment's inner user_lock is not the spent ask's user_lock.
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let cid_code_hash: [u8; 32] = scenario.ask.cell.output.lock().code_hash().unpack();
    let cid_hash_type: u8 = scenario.ask.cell.output.lock().hash_type().into();
    let disguise_user = cid_protocol::Script {
        code_hash: cid_code_hash,
        hash_type: cid_hash_type,
        args: vec![0xD1],
    };
    let disguise_payload = encode_payload_v0(&PayloadV0 {
        version: 0,
        target: TargetAsset::Ckb,
        price: PRICE_SCALE,
        slippage_bps: 10_000,
        residual_seq: 1,
        order_time: ROOT_HEIGHT,
    })
    .expect("disguise payload");
    let disguise_lock_args = CidArgs::new(
        scenario.process_type_hash,
        disguise_user,
        cid_protocol::Payload {
            data: disguise_payload,
        },
    )
    .encode()
    .expect("disguise cid args");
    let disguise_lock = Script::new_builder()
        .code_hash(cid_code_hash.pack())
        .hash_type(ScriptHashType::Data1)
        .args(disguise_lock_args.clone().pack())
        .build();

    scenario.ask = intention_with_user_lock(
        &scenario.ask,
        cid_protocol::Script {
            code_hash: cid_code_hash,
            hash_type: cid_hash_type,
            args: disguise_lock_args,
        },
    );

    let ask_creating = cell_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x81);
    let bid_creating = cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x82);
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x83);
    scenario.ask = rebind_intention(&scenario.ask, tx_hash32(&ask_creating), ROOT_HEIGHT);
    scenario.bid = rebind_intention(&scenario.bid, tx_hash32(&bid_creating), ROOT_HEIGHT + 1);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("partial fill must settle");
    let settlement = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let payment = extract_output_locked_to(&settlement, &disguise_lock, SETTLEMENT_HEIGHT);
    let payment_cid = CidArgs::decode(&payment.lock_args).expect("payment is CID-locked");
    let payment_payload =
        simple_orderbook_policy::decode_payload_v0(&payment_cid.entry.payload.data)
            .expect("payment payload");
    assert_eq!(payment_payload.residual_seq, 1);
    assert_eq!(payment_payload.order_time, ROOT_HEIGHT);

    // `ask_variant` rewrites `user_lock.args` to a 1-byte tag, so it must start
    // from a default ask rather than the disguise-locked scenario ask.
    let default_ask = Scenario::build().ask;
    let mut match_ask = ask_variant(&default_ask, [0u8; 32], 0xC3, 0, 0, COMPETING_HEIGHT);
    let match_ask_creating = cell_creating_tx(&match_ask.cell.output, &match_ask.cell.data, 0x84);
    match_ask = rebind_intention(&match_ask, tx_hash32(&match_ask_creating), COMPETING_HEIGHT);

    let feed = vec![payment.wire(), match_ask.wire()];
    let host2 = host_with_txs(
        &scenario,
        &[&payment, &match_ask],
        &[
            (&state_creating, ROOT_HEIGHT),
            (&ask_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&match_ask_creating, COMPETING_HEIGHT),
        ],
    );
    let selected = handle_selected(&scenario, &feed, host2.clone());
    assert!(
        !selected_contains(&selected, &payment),
        "handle must not select a real Payment disguised as a residual"
    );
    assert!(
        selected_contains(&selected, &match_ask),
        "handle must still select the honest first-order ask"
    );
    assert!(
        assemble_with_host(&scenario, &feed, host2).is_none(),
        "Payment disguised as residual must not match"
    );
}

#[test]
fn handle_path_skips_forged_residual() {
    let scenario = Scenario::build();
    let forged = ask_variant(&scenario.ask, [0x06; 32], 0xA4, 1, 1, 3_000);
    let feed = vec![forged.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&forged], &[]);
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(
        !selected_contains(&selected, &forged),
        "handle must not select a forged residual"
    );
    assert!(
        selected_contains(&selected, &scenario.bid),
        "handle must still select the honest bid"
    );
    // handle + assemble with only forged+bid must skip forged and produce no settlement.
    assert!(assemble_with_host(&scenario, &feed, host).is_none());
}

#[test]
fn transaction_query_result_wrapper_overhead_is_24_bytes() {
    for n in [0usize, 1, 4096, OLD_TX_QUERY_CAP, 597_000] {
        let tx = vec![0u8; n];
        let enc = cid_process_executor::encode_transaction_query_result(500, &tx)
            .expect("encode TransactionQueryResult");
        assert_eq!(enc.len(), n + 24, "wrapper overhead must stay 24 bytes");
    }
}

#[test]
fn residual_lineage_reads_creating_tx_above_old_512kib_cap() {
    // Parent first-order creating tx is padded past the old 512 KiB guest cap
    // but stays inside the chain-legal bound. Lineage must still verify.
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let ask_creating = pad_tx_witness(
        &cell_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x11),
        530_000,
    );
    assert!(
        ask_creating.as_slice().len() > OLD_TX_QUERY_CAP,
        "padded creating tx must exceed the old 512 KiB cap"
    );
    assert!(
        ask_creating.as_slice().len() + 24 <= MAX_TX_QUERY_BYTES,
        "padded creating tx must stay within the chain-legal query bound"
    );
    let bid_creating = cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x22);
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    scenario.ask = rebind_intention(&scenario.ask, tx_hash32(&ask_creating), ROOT_HEIGHT);
    scenario.bid = rebind_intention(&scenario.bid, tx_hash32(&bid_creating), ROOT_HEIGHT + 1);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("round 1 partial fill");
    let settlement = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let residual = extract_residual(&scenario, &settlement);

    let mut competing = ask_variant(&scenario.ask, [0u8; 32], 0xC1, 0, 0, COMPETING_HEIGHT);
    let competing_creating = cell_creating_tx(&competing.cell.output, &competing.cell.data, 0x44);
    competing = rebind_intention(&competing, tx_hash32(&competing_creating), COMPETING_HEIGHT);

    let mut new_bid = scenario.bid.clone();
    let new_bid_creating = cell_creating_tx(&new_bid.cell.output, &new_bid.cell.data, 0x55);
    new_bid = rebind_intention(&new_bid, tx_hash32(&new_bid_creating), COMPETING_HEIGHT + 1);

    let feed2 = vec![competing.wire(), new_bid.wire(), residual.wire()];
    let host2 = host_with_txs(
        &scenario,
        &[&competing, &new_bid, &residual],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&competing_creating, COMPETING_HEIGHT),
            (&new_bid_creating, COMPETING_HEIGHT + 1),
        ],
    );
    let selected = handle_selected(&scenario, &feed2, host2.clone());
    assert!(
        selected_contains(&selected, &residual),
        "handle must select a residual whose parent creating tx exceeds 512 KiB"
    );
    let assembled =
        assemble_with_host(&scenario, &feed2, host2).expect("residual and bid must settle");
    assert!(spent(&assembled, &residual));
    assert!(!spent(&assembled, &competing));
}

#[test]
fn oversized_creating_history_skips_residual_without_stalling_match() {
    let scenario = Scenario::build();
    let forged = ask_variant(&scenario.ask, [0x06; 32], 0xA4, 1, 1, 3_000);
    let feed = vec![forged.wire(), scenario.ask.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&forged], &[]);
    host.insert_transaction_bytes_with_block([0x06; 32], vec![0u8; MAX_TX_QUERY_BYTES + 1], 3_000);
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(!selected_contains(&selected, &forged));
    assert!(selected_contains(&selected, &scenario.ask));
    assert!(selected_contains(&selected, &scenario.bid));
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("honest ask and bid must still settle");
    assert!(!spent(&assembled, &forged));
    assert!(spent(&assembled, &scenario.ask));
}

#[derive(Clone)]
struct UnavailableTxHost {
    inner: MockHost,
}

impl HostQuery for UnavailableTxHost {
    fn find_cell_by_out_point(&self, out_point: &[u8]) -> Option<Vec<u8>> {
        self.inner.find_cell_by_out_point(out_point)
    }
    fn find_cell_data_by_out_point(&self, out_point: &[u8]) -> Option<Vec<u8>> {
        self.inner.find_cell_data_by_out_point(out_point)
    }
    fn get_live_cell(&self, out_point: &[u8], with_data: bool) -> Result<Vec<u8>, HostQueryError> {
        self.inner.get_live_cell(out_point, with_data)
    }
    fn get_header(&self, block_hash: &[u8]) -> Option<Vec<u8>> {
        self.inner.get_header(block_hash)
    }
    fn get_header_by_number(&self, number: u64) -> Option<Vec<u8>> {
        self.inner.get_header_by_number(number)
    }
    fn get_block_hash(&self, number: u64) -> Option<[u8; 32]> {
        self.inner.get_block_hash(number)
    }
    fn get_cells(
        &self,
        search_key: &[u8],
        order: u64,
        limit: u64,
        last_cursor: &[u8],
    ) -> Result<Vec<u8>, HostQueryError> {
        self.inner.get_cells(search_key, order, limit, last_cursor)
    }
    fn get_transaction(&self, _tx_hash: &[u8]) -> Result<Option<Vec<u8>>, HostQueryError> {
        Err(HostQueryError::Unavailable)
    }
}

fn handle_with_host_result(
    scenario: &Scenario,
    feed: &[IntentionCell],
    host: impl HostQuery + Send + Clone + 'static,
) -> Result<Vec<u8>, ExecutorError> {
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let mut context = executor.new_context().expect("Process.new_context");
    for chunk in feed.chunks(4) {
        let encoded = encode_intention_list(chunk).expect("encode intention list");
        context = executor.handle_argv_with_host(&context, &encoded, host.clone())?;
    }
    Ok(context)
}

fn large_creating_tx(output: &CellOutput, data: &[u8], salt: u8) -> Transaction {
    let tx = pad_tx_witness(&cell_creating_tx(output, data, salt), 530_000);
    assert!(tx.as_slice().len() > OLD_TX_QUERY_CAP);
    assert!(tx.as_slice().len() + 24 <= MAX_TX_QUERY_BYTES);
    tx
}

/// Make a creating tx large by appending an extra output whose data is ~530 KiB.
/// The original output stays at index 0.
fn pad_tx_outputs_data(tx: &Transaction, pad_len: usize) -> Transaction {
    let mut outputs: Vec<_> = tx.raw().outputs().into_iter().collect();
    let mut outputs_data: Vec<_> = tx.raw().outputs_data().into_iter().collect();
    outputs.push(outputs[0].clone());
    outputs_data.push(vec![0u8; pad_len].pack());
    let padded = Transaction::new_builder()
        .raw(
            tx.raw()
                .as_builder()
                .outputs(CellOutputVec::new_builder().set(outputs).build())
                .outputs_data(outputs_data)
                .build(),
        )
        .witnesses(tx.witnesses())
        .build();
    assert!(padded.as_slice().len() > OLD_TX_QUERY_CAP);
    assert!(padded.as_slice().len() + 24 <= MAX_TX_QUERY_BYTES);
    padded
}

fn large_outputs_data_creating_tx(output: &CellOutput, data: &[u8], salt: u8) -> Transaction {
    pad_tx_outputs_data(&cell_creating_tx(output, data, salt), 530_000)
}

#[test]
fn transient_get_transaction_failure_aborts_handle_and_assemble() {
    // Missing / unreadable history skips only that residual. errno 5 is a
    // transient host failure and must abort the whole round.
    let (scenario, ask_creating, bid_creating, state_creating) = rebound_partial_scenario();
    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("partial fill must settle");
    let settlement = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let residual = extract_residual(&scenario, &settlement);

    let mut bid2 = scenario.bid.clone();
    let bid2_creating = cell_creating_tx(&bid2.cell.output, &bid2.cell.data, 0x55);
    bid2 = rebind_intention(&bid2, tx_hash32(&bid2_creating), COMPETING_HEIGHT);
    let feed = vec![residual.wire(), bid2.wire()];
    let working = host_with_txs(
        &scenario,
        &[&residual, &bid2],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&bid2_creating, COMPETING_HEIGHT),
        ],
    );
    let unavailable = UnavailableTxHost {
        inner: working.clone(),
    };

    let handle_err = handle_with_host_result(&scenario, &feed, unavailable.clone())
        .expect_err("errno 5 must abort handle");
    assert!(
        matches!(handle_err, ExecutorError::Incompatible(36)),
        "handle must surface HostQueryFailed, got {handle_err:?}"
    );

    let selected = handle_with_host_result(&scenario, &feed, working)
        .expect("working host must select the verified residual");
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let assemble_err = executor
        .assemble(&selected, unavailable)
        .expect_err("errno 5 must abort assemble");
    assert!(
        matches!(assemble_err, ExecutorError::Incompatible(36)),
        "assemble must surface HostQueryFailed, got {assemble_err:?}"
    );
}

#[test]
fn two_forged_residuals_pointing_to_distinct_large_txs_do_not_oom() {
    let scenario = Scenario::build();
    let large_a = large_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0xA1);
    let large_b = large_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0xB1);
    let forged_a = ask_variant(
        &scenario.ask,
        tx_hash32(&large_a),
        0xA4,
        1,
        ROOT_HEIGHT,
        3_000,
    );
    let forged_b = ask_variant(
        &scenario.ask,
        tx_hash32(&large_b),
        0xA5,
        1,
        ROOT_HEIGHT,
        3_001,
    );
    let feed = vec![
        forged_a.wire(),
        forged_b.wire(),
        scenario.ask.wire(),
        scenario.bid.wire(),
    ];
    let host = host_with_txs(
        &scenario,
        &[&forged_a, &forged_b],
        &[(&large_a, 3_000), (&large_b, 3_001)],
    );
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(!selected_contains(&selected, &forged_a));
    assert!(!selected_contains(&selected, &forged_b));
    assert!(selected_contains(&selected, &scenario.ask));
    assert!(selected_contains(&selected, &scenario.bid));
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("honest ask and bid must still settle");
    assert!(!spent(&assembled, &forged_a));
    assert!(!spent(&assembled, &forged_b));
    assert!(spent(&assembled, &scenario.ask));
}

#[test]
fn two_live_residuals_with_large_parent_creating_txs_settle() {
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let ask_creating = large_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x11);
    let bid_creating = cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x22);
    let state_creating =
        large_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    scenario.ask = rebind_intention(&scenario.ask, tx_hash32(&ask_creating), ROOT_HEIGHT);
    scenario.bid = rebind_intention(&scenario.bid, tx_hash32(&bid_creating), ROOT_HEIGHT + 1);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("round 1 partial fill");
    let settlement1 = pad_tx_witness(
        &Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx"),
        530_000,
    );
    assert!(settlement1.as_slice().len() > OLD_TX_QUERY_CAP);
    let residual1 = extract_residual(&scenario, &settlement1);

    let mut ask2 = ask_variant(&scenario.ask, [0u8; 32], 0xA2, 0, 0, ROOT_HEIGHT + 2);
    let ask2_creating = large_creating_tx(&ask2.cell.output, &ask2.cell.data, 0x44);
    ask2 = rebind_intention(&ask2, tx_hash32(&ask2_creating), ROOT_HEIGHT + 2);
    let mut bid2 = scenario.bid.clone();
    let bid2_creating = cell_creating_tx(&bid2.cell.output, &bid2.cell.data, 0x55);
    bid2 = rebind_intention(&bid2, tx_hash32(&bid2_creating), ROOT_HEIGHT + 3);
    let host2 = host_with_txs(
        &scenario,
        &[&ask2, &bid2],
        &[
            (&ask2_creating, ROOT_HEIGHT + 2),
            (&bid2_creating, ROOT_HEIGHT + 3),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r2 =
        assemble_with_host(&scenario, &[ask2.wire(), bid2.wire()], host2).expect("second partial");
    let settlement2 = pad_tx_witness(
        &Transaction::from_slice(assembled_r2.as_molecule_bytes()).expect("tx"),
        530_000,
    );
    assert!(settlement2.as_slice().len() > OLD_TX_QUERY_CAP);
    let residual2 = extract_residual(&scenario, &settlement2);

    let mut bid3 = scenario.bid.clone();
    bid3.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        bid3.cell.output.clone(),
        encode_xudt_amount(BID_AMOUNT * 2),
    );
    let bid3_creating = cell_creating_tx(&bid3.cell.output, &bid3.cell.data, 0x66);
    bid3 = rebind_intention(&bid3, tx_hash32(&bid3_creating), COMPETING_HEIGHT);

    let feed = vec![residual1.wire(), residual2.wire(), bid3.wire()];
    let host3 = host_with_txs(
        &scenario,
        &[&residual1, &residual2, &bid3],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&ask2_creating, ROOT_HEIGHT + 2),
            (&state_creating, ROOT_HEIGHT),
            (&settlement1, SETTLEMENT_HEIGHT),
            (&settlement2, SETTLEMENT_HEIGHT + 1),
            (&bid3_creating, COMPETING_HEIGHT),
        ],
    );
    let selected = handle_selected(&scenario, &feed, host3.clone());
    assert!(selected_contains(&selected, &residual1));
    assert!(
        selected_contains(&selected, &residual2),
        "keep the alternative until Assemble checks fillability"
    );
    assert!(selected_contains(&selected, &bid3));
    let assembled = assemble_with_host(&scenario, &feed, host3)
        .expect("the better large-history residual still settles");
    assert!(spent(&assembled, &residual1));
    assert!(!spent(&assembled, &residual2));
    assert!(spent(&assembled, &bid3));
}

#[test]
fn two_forged_residuals_pointing_to_large_outputs_data_do_not_oom() {
    let scenario = Scenario::build();
    let large_a =
        large_outputs_data_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0xA1);
    let large_b =
        large_outputs_data_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0xB1);
    let forged_a = ask_variant(
        &scenario.ask,
        tx_hash32(&large_a),
        0xA4,
        1,
        ROOT_HEIGHT,
        3_000,
    );
    let forged_b = ask_variant(
        &scenario.ask,
        tx_hash32(&large_b),
        0xA5,
        1,
        ROOT_HEIGHT,
        3_001,
    );
    let feed = vec![
        forged_a.wire(),
        forged_b.wire(),
        scenario.ask.wire(),
        scenario.bid.wire(),
    ];
    let host = host_with_txs(
        &scenario,
        &[&forged_a, &forged_b],
        &[(&large_a, 3_000), (&large_b, 3_001)],
    );
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(!selected_contains(&selected, &forged_a));
    assert!(!selected_contains(&selected, &forged_b));
    assert!(selected_contains(&selected, &scenario.ask));
    assert!(selected_contains(&selected, &scenario.bid));
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("honest ask and bid must still settle");
    assert!(!spent(&assembled, &forged_a));
    assert!(!spent(&assembled, &forged_b));
    assert!(spent(&assembled, &scenario.ask));
}

#[test]
fn two_live_residuals_with_large_outputs_data_histories_settle() {
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let ask_creating =
        large_outputs_data_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x11);
    let bid_creating = cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x22);
    let state_creating = large_outputs_data_creating_tx(
        &scenario.state_cell.output,
        &scenario.state_cell.data,
        0x33,
    );
    scenario.ask = rebind_intention(&scenario.ask, tx_hash32(&ask_creating), ROOT_HEIGHT);
    scenario.bid = rebind_intention(&scenario.bid, tx_hash32(&bid_creating), ROOT_HEIGHT + 1);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("round 1 partial fill");
    let settlement1 = pad_tx_outputs_data(
        &Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx"),
        530_000,
    );
    let residual1 = extract_residual(&scenario, &settlement1);

    let mut ask2 = ask_variant(&scenario.ask, [0u8; 32], 0xA2, 0, 0, ROOT_HEIGHT + 2);
    let ask2_creating = large_outputs_data_creating_tx(&ask2.cell.output, &ask2.cell.data, 0x44);
    ask2 = rebind_intention(&ask2, tx_hash32(&ask2_creating), ROOT_HEIGHT + 2);
    let mut bid2 = scenario.bid.clone();
    let bid2_creating = cell_creating_tx(&bid2.cell.output, &bid2.cell.data, 0x55);
    bid2 = rebind_intention(&bid2, tx_hash32(&bid2_creating), ROOT_HEIGHT + 3);
    let host2 = host_with_txs(
        &scenario,
        &[&ask2, &bid2],
        &[
            (&ask2_creating, ROOT_HEIGHT + 2),
            (&bid2_creating, ROOT_HEIGHT + 3),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r2 =
        assemble_with_host(&scenario, &[ask2.wire(), bid2.wire()], host2).expect("second partial");
    let settlement2 = pad_tx_outputs_data(
        &Transaction::from_slice(assembled_r2.as_molecule_bytes()).expect("tx"),
        530_000,
    );
    let residual2 = extract_residual(&scenario, &settlement2);

    let mut bid3 = scenario.bid.clone();
    bid3.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        bid3.cell.output.clone(),
        encode_xudt_amount(BID_AMOUNT * 2),
    );
    let bid3_creating = cell_creating_tx(&bid3.cell.output, &bid3.cell.data, 0x66);
    bid3 = rebind_intention(&bid3, tx_hash32(&bid3_creating), COMPETING_HEIGHT);

    let feed = vec![residual1.wire(), residual2.wire(), bid3.wire()];
    let host3 = host_with_txs(
        &scenario,
        &[&residual1, &residual2, &bid3],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&ask2_creating, ROOT_HEIGHT + 2),
            (&state_creating, ROOT_HEIGHT),
            (&settlement1, SETTLEMENT_HEIGHT),
            (&settlement2, SETTLEMENT_HEIGHT + 1),
            (&bid3_creating, COMPETING_HEIGHT),
        ],
    );
    // Hashing five chain-legal outputs_data histories costs 86_077_613 cycles
    // at opt-level 's', above the offline executor default of 70_000_000.
    // The guest profile stays size-optimized; only this test raises the budget.
    let selected = handle_selected_with_cycles(
        &scenario,
        &feed,
        host3.clone(),
        Some(LARGE_HISTORY_SSRI_CYCLES),
    );
    assert!(selected_contains(&selected, &residual1));
    assert!(
        selected_contains(&selected, &residual2),
        "keep the alternative until Assemble checks fillability"
    );
    assert!(selected_contains(&selected, &bid3));
    let assembled = assemble_with_host_cycles(&scenario, &feed, host3, LARGE_HISTORY_SSRI_CYCLES)
        .expect("the better outputs_data-large residual still settles");
    assert!(spent(&assembled, &residual1));
    assert!(!spent(&assembled, &residual2));
    assert!(spent(&assembled, &bid3));
}

fn residual_from_parent(
    parent: &crate::fixture::Intention,
    residual_seq: u64,
    order_time: u64,
    confirmation_block_number: u64,
) -> crate::fixture::Intention {
    let mut cid = CidArgs::decode(&parent.lock_args).expect("cid args");
    let mut payload =
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).expect("payload");
    payload.residual_seq = residual_seq;
    payload.order_time = order_time;
    cid.entry.payload.data = encode_payload_v0(&payload).expect("encode payload");
    let lock_args = cid.encode().expect("encode");
    assert_eq!(lock_args.len(), parent.lock_args.len());
    let output = parent
        .cell
        .output
        .clone()
        .as_builder()
        .lock(
            parent
                .cell
                .output
                .lock()
                .as_builder()
                .args(lock_args.clone().pack())
                .build(),
        )
        .build();
    crate::fixture::Intention {
        out_point: parent.out_point.clone(),
        cell: ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
            output,
            parent.cell.data.clone(),
        ),
        confirmation_block_number,
        lock_args,
    }
}

#[test]
fn residual_whose_spent_parent_output_is_large_settles() {
    // The spent parent cell itself carries ~530 KiB of data. Lineage must
    // match it from the creating payload without retaining that blob, and the
    // live residual (normal xUDT data) must still settle.
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let mut parent_data = scenario.ask.cell.data.clone();
    parent_data.resize(530_000, 0);
    let type_args =
        scenario.ask.cell.output.type_().to_opt().map(|t| {
            simple_orderbook_policy::packed_script_args_len(t.as_slice()).expect("type args")
        });
    let occupied =
        occupied_capacity_shannons(scenario.ask.lock_args.len(), type_args, parent_data.len());
    let parent_output = scenario
        .ask
        .cell
        .output
        .clone()
        .as_builder()
        .capacity(occupied.saturating_add(CKB))
        .build();
    let parent_creating = cell_creating_tx(&parent_output, &parent_data, 0x11);
    assert!(
        parent_creating.as_slice().len() + 24 <= MAX_TX_QUERY_BYTES,
        "large parent creating tx must stay chain-legal"
    );
    let mut parent = scenario.ask.clone();
    parent.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(parent_output, parent_data);
    parent = rebind_intention(&parent, tx_hash32(&parent_creating), ROOT_HEIGHT);

    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let mut residual = residual_from_parent(&scenario.ask, 1, ROOT_HEIGHT, SETTLEMENT_HEIGHT);
    let settlement = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(
                    ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInputVec::new_builder()
                        .set(vec![
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(scenario.state_out_point.clone())
                                .build(),
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(parent.out_point.clone())
                                .build(),
                        ])
                        .build(),
                )
                .outputs(
                    CellOutputVec::new_builder()
                        .set(vec![
                            scenario.state_cell.output.clone(),
                            residual.cell.output.clone(),
                        ])
                        .build(),
                )
                .outputs_data(vec![
                    scenario.state_cell.data.clone().pack(),
                    residual.cell.data.clone().pack(),
                ])
                .build(),
        )
        .witnesses(vec![[0x71u8].pack()])
        .build();
    residual.out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&settlement).pack())
        .index(1u32)
        .build();

    let mut bid = scenario.bid.clone();
    let bid_creating = cell_creating_tx(&bid.cell.output, &bid.cell.data, 0x55);
    bid = rebind_intention(&bid, tx_hash32(&bid_creating), COMPETING_HEIGHT);

    let feed = vec![residual.wire(), bid.wire()];
    let host = host_with_txs(
        &scenario,
        &[&residual, &bid],
        &[
            (&parent_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&bid_creating, COMPETING_HEIGHT),
        ],
    );
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(
        selected_contains(&selected, &residual),
        "handle must select a residual whose spent parent output is large"
    );
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("large-parent residual must settle");
    assert!(spent(&assembled, &residual));
}

#[test]
fn residual_with_high_fanout_creating_history_settles() {
    // Creating history with more inputs and outputs than the round cache
    // retains, and more distinct previous transactions than the entry cap.
    // The honest residual must still verify and settle.
    let (scenario, ask_creating, bid_creating, state_creating) = rebound_partial_scenario();
    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("partial fill");
    let settlement = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let mut residual = extract_residual(&scenario, &settlement);
    let residual_index: u32 = residual.out_point.index().unpack();

    let mut dummy_txs = Vec::new();
    // Dummy spends come first so lineage must walk past the cache entry cap
    // before it reaches the state cell and the parent Intention.
    let mut inputs = Vec::new();
    for i in 0..60u8 {
        let dummy_output = scenario.bid.cell.output.clone();
        let dummy_data = scenario.bid.cell.data.clone();
        let mut outputs = vec![dummy_output.clone()];
        let mut outputs_data = vec![dummy_data.clone().pack()];
        for _ in 0..20 {
            outputs.push(dummy_output.clone());
            outputs_data.push(dummy_data.clone().pack());
        }
        let dummy = Transaction::new_builder()
            .raw(
                RawTransaction::new_builder()
                    .outputs(CellOutputVec::new_builder().set(outputs).build())
                    .outputs_data(outputs_data)
                    .build(),
            )
            .witnesses(vec![[i.wrapping_add(1)].pack()])
            .build();
        inputs.push(
            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                .previous_output(
                    PackedOutPoint::new_builder()
                        .tx_hash(tx_hash32(&dummy).pack())
                        .index(0u32)
                        .build(),
                )
                .build(),
        );
        dummy_txs.push(dummy);
    }
    inputs.extend(settlement.raw().inputs());
    let mut outputs: Vec<_> = settlement.raw().outputs().into_iter().collect();
    let mut outputs_data: Vec<_> = settlement.raw().outputs_data().into_iter().collect();
    for _ in 0..70 {
        outputs.push(outputs[0].clone());
        outputs_data.push(outputs_data[0].clone());
    }
    let fanout = Transaction::new_builder()
        .raw(
            settlement
                .raw()
                .as_builder()
                .inputs(
                    ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInputVec::new_builder()
                        .set(inputs)
                        .build(),
                )
                .outputs(CellOutputVec::new_builder().set(outputs).build())
                .outputs_data(outputs_data)
                .build(),
        )
        .witnesses(settlement.witnesses())
        .build();
    assert!(fanout.raw().inputs().len() > 32);
    assert!(fanout.raw().outputs().len() > 64);
    residual.out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&fanout).pack())
        .index(residual_index)
        .build();

    let mut bid2 = scenario.bid.clone();
    let bid2_creating = cell_creating_tx(&bid2.cell.output, &bid2.cell.data, 0x66);
    bid2 = rebind_intention(&bid2, tx_hash32(&bid2_creating), COMPETING_HEIGHT);

    let feed = vec![residual.wire(), bid2.wire()];
    let host = host_with_txs(
        &scenario,
        &[&residual, &bid2],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&fanout, SETTLEMENT_HEIGHT),
            (&bid2_creating, COMPETING_HEIGHT),
        ],
    );
    for dummy in &dummy_txs {
        host.insert_transaction_bytes_with_block(
            tx_hash32(dummy),
            dummy.as_slice().to_vec(),
            1_400,
        );
    }
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(
        selected_contains(&selected, &residual),
        "handle must select a residual whose creating tx has high fan-out"
    );
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("high-fan-out residual must settle");
    assert!(spent(&assembled, &residual));
}

#[test]
fn live_residual_with_large_xudt_data_walks_without_oom() {
    // Classification accepts xUDT data longer than 16 bytes. Generation 0 must
    // borrow that live buffer instead of cloning it beside the creating-tx fetch.
    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let parent_creating =
        cell_creating_tx(&scenario.bid.cell.output, &scenario.bid.cell.data, 0x11);
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    let parent = rebind_intention(&scenario.bid, tx_hash32(&parent_creating), ROOT_HEIGHT);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let mut residual = residual_from_parent(&scenario.bid, 1, ROOT_HEIGHT, SETTLEMENT_HEIGHT);
    let mut residual_data = residual.cell.data.clone();
    // Larger than the 2 KiB lineage cache bound, and still small enough for
    // the handle argv copies that already carry the fed cell.
    residual_data.resize(16_384, 0);
    let type_args =
        residual.cell.output.type_().to_opt().map(|t| {
            simple_orderbook_policy::packed_script_args_len(t.as_slice()).expect("type args")
        });
    let occupied =
        occupied_capacity_shannons(residual.lock_args.len(), type_args, residual_data.len());
    let residual_output = residual
        .cell
        .output
        .clone()
        .as_builder()
        .capacity(occupied.saturating_add(CKB))
        .build();
    residual.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        residual_output.clone(),
        residual_data.clone(),
    );

    let settlement = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(
                    ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInputVec::new_builder()
                        .set(vec![
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(scenario.state_out_point.clone())
                                .build(),
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(parent.out_point.clone())
                                .build(),
                        ])
                        .build(),
                )
                .outputs(
                    CellOutputVec::new_builder()
                        .set(vec![
                            scenario.state_cell.output.clone(),
                            residual_output,
                        ])
                        .build(),
                )
                .outputs_data(vec![
                    scenario.state_cell.data.clone().pack(),
                    residual_data.pack(),
                ])
                .build(),
        )
        .witnesses(vec![[0x81u8].pack()])
        .build();
    assert!(
        settlement.as_slice().len() + 24 <= MAX_TX_QUERY_BYTES,
        "large live residual creating tx must stay chain-legal"
    );
    residual.out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&settlement).pack())
        .index(1u32)
        .build();

    let mut ask = scenario.ask.clone();
    let ask_creating = cell_creating_tx(&ask.cell.output, &ask.cell.data, 0x55);
    ask = rebind_intention(&ask, tx_hash32(&ask_creating), COMPETING_HEIGHT);

    let feed = vec![residual.wire(), ask.wire()];
    let host = host_with_txs(
        &scenario,
        &[&residual, &ask],
        &[
            (&parent_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement, SETTLEMENT_HEIGHT),
            (&ask_creating, COMPETING_HEIGHT),
        ],
    );
    let selected = handle_selected(&scenario, &feed, host);
    assert!(
        selected_contains(&selected, &residual),
        "handle must walk a live residual whose xUDT data exceeds the 2 KiB cache bound"
    );
}

#[test]
fn multi_gen_residual_fills_lineage_cache_and_settles() {
    // Each creating transaction retains enough small cell copies to fill the
    // 64 KiB round cache within a few generations. The walk then continues
    // through later uncached histories and must still settle.
    const GENERATIONS: u64 = 24;
    const PAD_OUTPUTS: usize = 20;
    const PAD_DATA: usize = 1500;

    let mut scenario = Scenario::build().with_amounts(2 * CKB as u128, BID_AMOUNT);
    let parent_creating =
        cell_creating_tx(&scenario.ask.cell.output, &scenario.ask.cell.data, 0x11);
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x33);
    let mut parent = rebind_intention(&scenario.ask, tx_hash32(&parent_creating), ROOT_HEIGHT);
    let mut state_op = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    let mut creating_txs = vec![parent_creating.clone(), state_creating.clone()];
    let mut creating_heights = vec![ROOT_HEIGHT, ROOT_HEIGHT];
    let mut residual = parent.clone();

    for generation in 1..=GENERATIONS {
        residual = residual_from_parent(
            &parent,
            generation,
            ROOT_HEIGHT,
            SETTLEMENT_HEIGHT + generation,
        );
        let mut outputs = vec![
            scenario.state_cell.output.clone(),
            residual.cell.output.clone(),
        ];
        let mut outputs_data = vec![
            scenario.state_cell.data.clone().pack(),
            residual.cell.data.clone().pack(),
        ];
        // Early generations retain enough copies to fill the 64 KiB cache.
        // Later creating transactions stay small so uncached re-fetches remain
        // within the offline executor cycle budget.
        if generation <= 4 {
            for _ in 0..PAD_OUTPUTS {
                outputs.push(residual.cell.output.clone());
                outputs_data.push(vec![generation as u8; PAD_DATA].pack());
            }
        }
        let settlement = Transaction::new_builder()
            .raw(
                RawTransaction::new_builder()
                    .inputs(
                        ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInputVec::new_builder()
                            .set(vec![
                                ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                    .previous_output(state_op.clone())
                                    .build(),
                                ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                    .previous_output(parent.out_point.clone())
                                    .build(),
                            ])
                            .build(),
                    )
                    .outputs(CellOutputVec::new_builder().set(outputs).build())
                    .outputs_data(outputs_data)
                    .build(),
            )
            .witnesses(vec![[generation as u8].pack()])
            .build();
        let height = SETTLEMENT_HEIGHT + generation;
        residual.out_point = PackedOutPoint::new_builder()
            .tx_hash(tx_hash32(&settlement).pack())
            .index(1u32)
            .build();
        residual.confirmation_block_number = height;
        state_op = PackedOutPoint::new_builder()
            .tx_hash(tx_hash32(&settlement).pack())
            .index(0u32)
            .build();
        creating_txs.push(settlement);
        creating_heights.push(height);
        parent = residual.clone();
    }

    scenario.state_out_point = state_op;
    let mut bid = scenario.bid.clone();
    let bid_creating = cell_creating_tx(&bid.cell.output, &bid.cell.data, 0x55);
    bid = rebind_intention(&bid, tx_hash32(&bid_creating), COMPETING_HEIGHT);

    let feed = vec![residual.wire(), bid.wire()];
    let tx_refs: Vec<(&Transaction, u64)> = creating_txs
        .iter()
        .zip(creating_heights.iter())
        .map(|(tx, height)| (tx, *height))
        .chain(core::iter::once((&bid_creating, COMPETING_HEIGHT)))
        .collect();
    let host = host_with_txs(&scenario, &[&residual, &bid], &tx_refs);
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(
        selected_contains(&selected, &residual),
        "handle must select a multi-generation residual after the lineage cache fills"
    );
    let assembled = assemble_with_host(&scenario, &feed, host)
        .expect("multi-generation residual must settle after the cache fills");
    assert!(spent(&assembled, &residual));
}

#[test]
fn undecodable_creating_history_skips_residual_without_stalling_match() {
    let scenario = Scenario::build();
    let forged = ask_variant(&scenario.ask, [0x07; 32], 0xA5, 1, 1, 3_000);
    let feed = vec![forged.wire(), scenario.ask.wire(), scenario.bid.wire()];
    let host = host_with_txs(&scenario, &[&forged], &[]);
    host.insert_transaction_bytes_with_block([0x07; 32], vec![0xFFu8; 64], 3_000);
    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(!selected_contains(&selected, &forged));
    let assembled =
        assemble_with_host(&scenario, &feed, host).expect("honest ask and bid must still settle");
    assert!(!spent(&assembled, &forged));
    assert!(spent(&assembled, &scenario.ask));
}

#[test]
fn verified_real_residual_multi_gen_keeps_original_time() {
    // Round 1: partial fill → seq=1 residual with order_time = ROOT_HEIGHT.
    // Round 2: partial fill that residual again → seq=2 residual, same order_time.
    // Round 3: seq=2 residual vs competing first order at COMPETING_HEIGHT — residual wins.
    let (scenario, ask_creating, bid_creating, state_creating) = rebound_partial_scenario();
    let host1 = host_with_txs(
        &scenario,
        &[],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&bid_creating, ROOT_HEIGHT + 1),
            (&state_creating, ROOT_HEIGHT),
        ],
    );
    let assembled_r1 = assemble_with_host(
        &scenario,
        &[scenario.ask.wire(), scenario.bid.wire()],
        host1,
    )
    .expect("round 1 partial fill");
    let settlement1 = Transaction::from_slice(assembled_r1.as_molecule_bytes()).expect("tx");
    let residual1 = extract_residual(&scenario, &settlement1);
    let p1 = {
        let cid = CidArgs::decode(&residual1.lock_args).unwrap();
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).unwrap()
    };
    assert_eq!(p1.residual_seq, 1);
    assert_eq!(p1.order_time, ROOT_HEIGHT);

    // Half-size bid so the seq=1 residual (1 CKB left) only partially fills → seq=2.
    let mut bid2 = scenario.bid.clone();
    bid2.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        bid2.cell.output.clone(),
        encode_xudt_amount(BID_AMOUNT / 2),
    );
    let bid2_creating = cell_creating_tx(&bid2.cell.output, &bid2.cell.data, 0x71);
    bid2 = rebind_intention(&bid2, tx_hash32(&bid2_creating), SETTLEMENT_HEIGHT + 1);

    let host2 = host_with_txs(
        &scenario,
        &[&residual1, &bid2],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement1, SETTLEMENT_HEIGHT),
            (&bid2_creating, SETTLEMENT_HEIGHT + 1),
        ],
    );
    let assembled_r2 = assemble_with_host(&scenario, &[residual1.wire(), bid2.wire()], host2)
        .expect("round 2 partial fill of residual");
    let settlement2 = Transaction::from_slice(assembled_r2.as_molecule_bytes()).expect("tx");
    assert!(spent(&assembled_r2, &residual1));
    let residual2 = extract_residual(&scenario, &settlement2);
    let p2 = {
        let cid = CidArgs::decode(&residual2.lock_args).unwrap();
        simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).unwrap()
    };
    assert_eq!(p2.residual_seq, 2);
    assert_eq!(p2.order_time, ROOT_HEIGHT);

    let mut competing = ask_variant(&scenario.ask, [0u8; 32], 0xC2, 0, 0, COMPETING_HEIGHT);
    let competing_creating = cell_creating_tx(&competing.cell.output, &competing.cell.data, 0x72);
    competing = rebind_intention(&competing, tx_hash32(&competing_creating), COMPETING_HEIGHT);

    // Bid sized to fill only one 0.5 CKB ask — residual2 must win over competing.
    let mut bid3 = scenario.bid.clone();
    bid3.cell = ckb_cinnabar_calculator::skeleton::CellOutputEx::new(
        bid3.cell.output.clone(),
        encode_xudt_amount(BID_AMOUNT / 2),
    );
    let bid3_creating = cell_creating_tx(&bid3.cell.output, &bid3.cell.data, 0x73);
    bid3 = rebind_intention(&bid3, tx_hash32(&bid3_creating), COMPETING_HEIGHT + 1);

    const ROUND2_HEIGHT: u64 = 2_000;
    let host3 = host_with_txs(
        &scenario,
        &[&residual2, &competing, &bid3],
        &[
            (&ask_creating, ROOT_HEIGHT),
            (&state_creating, ROOT_HEIGHT),
            (&settlement1, SETTLEMENT_HEIGHT),
            (&settlement2, ROUND2_HEIGHT),
            (&competing_creating, COMPETING_HEIGHT),
            (&bid3_creating, COMPETING_HEIGHT + 1),
        ],
    );
    let assembled = assemble_with_host(
        &scenario,
        &[competing.wire(), bid3.wire(), residual2.wire()],
        host3,
    )
    .expect("seq=2 residual must settle");
    assert!(
        spent(&assembled, &residual2),
        "multi-gen residual must inherit original order_time and win"
    );
    assert!(!spent(&assembled, &competing));
}

#[test]
fn assemble_skips_second_gen_from_forged_residual() {
    // A forged seq=1 residual (creating tx has no state spend / no real parent)
    // is "partially filled" by a synthetic settlement that DOES spend the Process
    // state and outputs a seq=2 residual inheriting the fake order_time. Lineage
    // must walk back and reject the forged parent.
    let mut scenario = Scenario::build();
    let state_creating =
        cell_creating_tx(&scenario.state_cell.output, &scenario.state_cell.data, 0x91);
    scenario.state_out_point = PackedOutPoint::new_builder()
        .tx_hash(tx_hash32(&state_creating).pack())
        .index(0u32)
        .build();

    // Forged first residual: creating tx only outputs itself (no state input).
    let mut forged1 = ask_variant(&scenario.ask, [0u8; 32], 0xF1, 1, 1, 800);
    let forged1_creating = cell_creating_tx(&forged1.cell.output, &forged1.cell.data, 0x92);
    forged1 = rebind_intention(&forged1, tx_hash32(&forged1_creating), 800);

    // Synthetic settlement: spends state + forged1, outputs seq=2 residual.
    let forged2 = ask_variant(&scenario.ask, [0u8; 32], 0xF1, 2, 1, 1_600);
    let settlement = Transaction::new_builder()
        .raw(
            RawTransaction::new_builder()
                .inputs(
                    ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInputVec::new_builder()
                        .set(vec![
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(scenario.state_out_point.clone())
                                .build(),
                            ckb_cinnabar_calculator::re_exports::ckb_types::packed::CellInput::new_builder()
                                .previous_output(forged1.out_point.clone())
                                .build(),
                        ])
                        .build(),
                )
                .outputs(
                    CellOutputVec::new_builder()
                        .set(vec![
                            scenario.state_cell.output.clone(),
                            forged2.cell.output.clone(),
                        ])
                        .build(),
                )
                .outputs_data(vec![
                    scenario.state_cell.data.clone().pack(),
                    forged2.cell.data.clone().pack(),
                ])
                .build(),
        )
        .witnesses(vec![[0x93u8].pack()])
        .build();
    let forged2 = crate::fixture::Intention {
        out_point: PackedOutPoint::new_builder()
            .tx_hash(tx_hash32(&settlement).pack())
            .index(1u32)
            .build(),
        cell: forged2.cell.clone(),
        confirmation_block_number: 1_600,
        lock_args: forged2.lock_args.clone(),
    };

    let mut bid = scenario.bid.clone();
    let bid_creating = cell_creating_tx(&bid.cell.output, &bid.cell.data, 0x94);
    bid = rebind_intention(&bid, tx_hash32(&bid_creating), COMPETING_HEIGHT);

    let feed = vec![forged2.wire(), bid.wire()];
    let host = host_with_txs(
        &scenario,
        &[&forged2, &bid],
        &[
            (&state_creating, ROOT_HEIGHT),
            (&forged1_creating, 800),
            (&settlement, 1_600),
            (&bid_creating, COMPETING_HEIGHT),
        ],
    );
    assert!(
        assemble_with_host(&scenario, &feed, host).is_none(),
        "second-gen residual from forged parent must be skipped"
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
            type_id_args: Some(PROCESS_CODE_ID.parse().unwrap()),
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

#[test]
fn large_xudt_payment_survives_assemble_and_verify() {
    // 500 CKB at 1.0010 xUDT per CKB, with a 3 per mille fee.
    const BID: u128 = 500_500_000_000_000_000_000;
    const NET: u128 = 498_998_500_000_000_000_000;
    let scenario = Scenario::build().with_terms(100_100_000, 500 * u128::from(CKB), BID);
    let (rpc, mut skeleton) = finalized(&scenario);
    assert_eq!(skeleton.outputs.len(), 4);
    for (index, amount) in [(1, NET), (3, BID - NET)] {
        let cell = &skeleton.outputs[index];
        let typ = cell.output.type_().to_opt().expect("xUDT output");
        assert_eq!(typ.as_slice(), scenario.xudt_type.as_slice());
        assert_eq!(cell.data, amount.to_le_bytes());
    }
    verify(&rpc, skeleton.clone()).expect("large payment must verify");

    // Preserve token conservation and both low 64-bit halves. Only the
    // orderbook's full-width amount check can reject the altered split.
    let delta = 1u128 << 64;
    skeleton.outputs[1].data = (NET - delta).to_le_bytes().to_vec();
    skeleton.outputs[3].data = (BID - NET + delta).to_le_bytes().to_vec();
    let err = verify(&rpc, skeleton).expect_err("altered payment must fail");
    assert_eq!(exit(err), ERROR_BENEFICIARY_AMOUNT_MISMATCH);
}

/// A partial fill spends both orders but carries only the seller's remainder
/// forward. Check the actual guest outputs before replaying them in CKB-VM.
#[test]
fn partial_fill_preserves_priority_and_verifies_payment_locks() {
    use crate::fixture::ASK_HEIGHT;
    use simple_orderbook_policy::{decode_payload_v0, occupied_capacity_shannons};

    let scenario = Scenario::build().with_amounts(2 * u128::from(CKB), BID_AMOUNT);
    let (rpc, mut tx) = finalized(&scenario);
    assert_eq!(tx.inputs.len(), 3);
    for (input, expected) in tx.inputs.iter().zip([
        &scenario.state_out_point,
        &scenario.ask.out_point,
        &scenario.bid.out_point,
    ]) {
        assert_eq!(
            input.input.previous_output().as_slice(),
            expected.as_slice()
        );
    }

    let [state, alice, bob, residual, fee] = tx.outputs.as_slice() else {
        panic!("expected the recreated state, two payments, a residual and an xUDT fee");
    };
    assert_eq!(state.output.lock(), scenario.process_lock);
    assert_eq!(
        state.output.type_().to_opt().as_ref(),
        Some(&scenario.process_type)
    );
    assert_eq!(state.data, scenario.state_cell.data);
    let config = decode_state(&state.data).expect("state");
    let ask = CidArgs::decode(&scenario.ask.lock_args).expect("ask");
    let bid = CidArgs::decode(&scenario.bid.lock_args).expect("bid");
    for (cell, lock) in [
        (alice, &ask.entry.user_lock),
        (bob, &bid.entry.user_lock),
        (fee, &config.xudt_fee_lock),
    ] {
        let actual = cell.output.lock();
        assert_eq!(actual.code_hash().as_slice(), lock.code_hash);
        assert_eq!(u8::from(actual.hash_type()), lock.hash_type);
        assert_eq!(actual.args().raw_data().as_ref(), lock.args);
    }
    for (cell, amount) in [
        (alice, BID_AMOUNT * 997 / 1000),
        (fee, BID_AMOUNT * 3 / 1000),
    ] {
        assert_eq!(
            cell.output.type_().to_opt().as_ref(),
            Some(&scenario.xudt_type)
        );
        assert_eq!(cell.data, amount.to_le_bytes());
    }
    for (cell, amount) in [(bob, CKB * 997 / 1000), (residual, CKB)] {
        assert!(cell.output.type_().to_opt().is_none());
        assert!(cell.data.is_empty());
        let occupied =
            occupied_capacity_shannons(cell.output.lock().args().raw_data().len(), None, 0);
        assert_eq!(capacity(&cell.output), occupied + amount);
    }
    let remainder = CidArgs::decode(&residual.output.lock().args().raw_data()).expect("residual");
    assert_eq!(remainder.process_type_hash, scenario.process_type_hash);
    assert_eq!(remainder.entry.user_lock, ask.entry.user_lock);
    let mut expected = decode_payload_v0(&ask.entry.payload.data).expect("ask payload");
    expected.order_time = ASK_HEIGHT;
    expected.residual_seq = 1;
    assert_eq!(
        decode_payload_v0(&remainder.entry.payload.data),
        Ok(expected)
    );

    let inputs: Vec<_> = tx
        .inputs
        .iter()
        .map(|i| capacity(&i.output.output))
        .collect();
    let outputs: Vec<_> = tx.outputs.iter().map(|o| capacity(&o.output)).collect();
    let paid = inputs.iter().sum::<u64>() - outputs.iter().sum::<u64>();
    let packed = tx.clone().into_transaction_view().data();
    let bytes = packed.as_slice().len();
    assert_eq!(paid, fee_from_tx_molecule_len(bytes as u64));
    let cycles = verify(&rpc, tx.clone()).expect("partial fill must verify");
    println!("[e2e] partial fill capacities (shannons): {inputs:?} -> {outputs:?}");
    println!(
        "[e2e] state type hash: {:#x}, user args: {:02x?} / {:02x?}",
        scenario.process_type.calc_script_hash(),
        ask.entry.user_lock.args,
        bid.entry.user_lock.args
    );
    println!(
        "[e2e] {bytes} bytes, {paid} shannons, {} cell deps, {} header deps, {cycles} cycles",
        packed.raw().cell_deps().len(),
        packed.raw().header_deps().len()
    );

    // Redirect Bob's payment without changing any amount or serialized size.
    let wrong_lock = bob
        .output
        .lock()
        .as_builder()
        .args([0xEEu8].as_slice().pack())
        .build();
    tx.outputs[2].output = bob.output.clone().as_builder().lock(wrong_lock).build();
    let err = verify(&rpc, tx).expect_err("redirected CKB must fail verification");
    assert_eq!(exit(err), ERROR_BENEFICIARY_AMOUNT_MISMATCH);
    println!("[e2e] redirected payment rejected with exit {ERROR_BENEFICIARY_AMOUNT_MISMATCH}");
}

#[test]
fn handle_matches_a_later_cross_after_many_resting_orders() {
    let scenario = Scenario::build();
    let mut resting = Vec::new();
    for i in 0..5u8 {
        let height = crate::fixture::BID_HEIGHT + u64::from(i);
        let mut bid = ask_variant(&scenario.bid, [0u8; 32], 0xC0 + i, 0, 0, height);
        let creating = cell_creating_tx(&bid.cell.output, &bid.cell.data, 0x70 + i);
        bid = rebind_intention(&bid, tx_hash32(&creating), height);
        resting.push(bid);
    }
    let mut feed: Vec<_> = resting.iter().map(|bid| bid.wire()).collect();
    feed.push(scenario.ask.wire());
    assert!(
        feed.len() > 4,
        "the later ask must sit past the old four-Intention handle cap"
    );

    let host = scenario.mock_host();
    for bid in &resting {
        host.insert_cell_bytes(
            bid.out_point.as_slice(),
            bid.cell.output.as_slice(),
            bid.cell.data.clone(),
        )
        .expect("insert resting bid");
    }

    let selected = handle_selected(&scenario, &feed, host.clone());
    assert!(
        selected_contains(&selected, &resting[0]),
        "handle must keep the earliest resting bid"
    );
    assert!(
        selected_contains(&selected, &scenario.ask),
        "handle must still see the later crossing ask"
    );

    let assembled = assemble_with_host(&scenario, &feed, host)
        .expect("a later crossing ask must still match an earlier resting bid");
    assert!(spent(&assembled, &resting[0]));
    assert!(spent(&assembled, &scenario.ask));
}

#[test]
fn calculator_hostless_handle_assembles_first_orders() {
    use cid_process_executor::DraftCell;
    let scenario = Scenario::build();
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let state = DraftCell {
        out_point: executor_types::packed::OutPoint::from_slice(
            scenario.state_out_point.as_slice(),
        )
        .unwrap(),
        output: executor_types::packed::CellOutput::from_slice(
            scenario.state_cell.output.as_slice(),
        )
        .unwrap(),
        data: scenario.state_cell.data.clone(),
        confirmation_block_number: 0,
    };
    let feed = [&scenario.ask, &scenario.bid].map(|i| DraftCell {
        out_point: executor_types::packed::OutPoint::from_slice(i.out_point.as_slice()).unwrap(),
        output: executor_types::packed::CellOutput::from_slice(i.cell.output.as_slice()).unwrap(),
        data: i.cell.data.clone(),
        confirmation_block_number: i.confirmation_block_number,
    });
    let tx = executor.assemble_from_cells(&[state], &feed).unwrap();
    assert_eq!(
        tx.as_molecule_bytes(),
        assemble(&scenario, &scenario.feed())
            .unwrap()
            .as_molecule_bytes()
    );
    let mut skeleton = skeleton_from(&scenario, &tx);
    let rpc = scenario.seed_rpc();
    attach_deps(&scenario, &rpc, &mut skeleton);
    top_up_state_fee(&mut skeleton);
    verify(&rpc, skeleton).unwrap();
}

fn change_args(
    order: &mut crate::fixture::Intention,
    update: impl FnOnce(&mut CidArgs, &mut PayloadV0),
) {
    let mut cid = CidArgs::decode(&order.lock_args).unwrap();
    let mut payload = simple_orderbook_policy::decode_payload_v0(&cid.entry.payload.data).unwrap();
    update(&mut cid, &mut payload);
    cid.entry.payload.data = encode_payload_v0(&payload).unwrap();
    order.lock_args = cid.encode().unwrap();
    let lock = order
        .cell
        .output
        .lock()
        .as_builder()
        .args(order.lock_args.clone().pack())
        .build();
    order.cell.output = order.cell.output.clone().as_builder().lock(lock).build();
}

#[test]
fn missing_first_state_does_not_mask_valid_route() {
    let scenario = Scenario::build();
    let mut wrong = ask_variant(&scenario.ask, [0xdd; 32], 0xdd, 0, 0, 900);
    change_args(&mut wrong, |cid, _| cid.process_type_hash = [0xff; 32]);
    let host = host_with_txs(&scenario, &[&wrong], &[]);
    let tx = assemble_with_host(
        &scenario,
        &[wrong.wire(), scenario.bid.wire(), scenario.ask.wire()],
        host,
    )
    .unwrap();
    assert!(spent(&tx, &scenario.ask) && spent(&tx, &scenario.bid));
    assert!(!spent(&tx, &wrong));
}

#[test]
fn strict_asks_across_chunks_do_not_hide_fillable_same_price_ask() {
    let scenario = Scenario::build();
    let strict: Vec<_> = (0..5)
        .map(|i| {
            let mut ask = ask_variant(
                &scenario.ask,
                [0x80 + i; 32],
                0x80 + i,
                0,
                0,
                900 + i as u64,
            );
            change_args(&mut ask, |_, p| p.slippage_bps = 0);
            ask
        })
        .collect();
    let host = host_with_txs(&scenario, &strict.iter().collect::<Vec<_>>(), &[]);
    let mut feed: Vec<_> = strict.iter().map(|a| a.wire()).collect();
    feed.push(scenario.bid.wire());
    assert!(assemble_with_host(&scenario, &feed, host.clone()).is_none());
    feed.push(scenario.ask.wire());
    let tx = assemble_with_host(&scenario, &feed, host).unwrap();
    assert!(spent(&tx, &scenario.ask) && spent(&tx, &scenario.bid));
    assert_eq!(tx.inputs.len(), 3);
}

#[test]
fn better_dust_bid_does_not_hide_larger_fillable_bid() {
    let scenario = Scenario::build();
    let mut dust = ask_variant(&scenario.bid, [0xfa; 32], 0xfa, 0, 0, 900);
    change_args(&mut dust, |_, p| p.price += 1);
    dust.cell.data = encode_xudt_amount(1);
    let host = host_with_txs(&scenario, &[&dust], &[]);
    let mut feed = vec![dust.wire(), scenario.ask.wire()];
    assert!(assemble_with_host(&scenario, &feed, host.clone()).is_none());
    feed.push(scenario.bid.wire());
    let tx = assemble_with_host(&scenario, &feed, host).unwrap();
    assert!(spent(&tx, &scenario.ask) && spent(&tx, &scenario.bid));
    assert!(!spent(&tx, &dust));
}

#[test]
fn three_crossing_markets_rotate_with_state_outpoint() {
    let mut scenario = testnet_scenario(TESTNET_TOKENS[0].0).with_state_headroom(1000 * CKB);
    let mut orders = Vec::new();
    for (i, (args, _)) in TESTNET_TOKENS[..3].iter().enumerate() {
        let market = testnet_scenario(args);
        let tag = 0x10 + 2 * i as u8;
        orders.push(ask_variant(&market.ask, [tag; 32], tag, 0, 0, 1000));
        orders.push(ask_variant(&market.bid, [tag + 1; 32], tag + 1, 0, 0, 1001));
    }
    let feed: Vec<_> = orders.iter().map(|o| o.wire()).collect();
    let mut visited = [false; 3];
    for round in 0..3 {
        let mut hash = [0; 32];
        hash[0] = round;
        scenario.state_out_point = PackedOutPoint::new_builder().tx_hash(hash.pack()).build();
        let host = host_with_txs(&scenario, &orders.iter().collect::<Vec<_>>(), &[]);
        let tx = assemble_with_host(&scenario, &feed, host).unwrap();
        assert_eq!(tx.inputs.len(), 5);
        for (i, pair) in orders.chunks(2).enumerate() {
            assert_eq!(spent(&tx, &pair[0]), spent(&tx, &pair[1]));
            visited[i] |= spent(&tx, &pair[0]);
        }
    }
    assert_eq!(visited, [true; 3]);
}

#[test]
fn bounded_context_replays_full_indexer_feed_and_detects_changes() {
    let scenario = Scenario::build();
    let mut orders = vec![scenario.ask.clone()];
    for i in 0..65u8 {
        orders.push(ask_variant(
            &scenario.bid,
            [0x40 + i; 32],
            0x40 + i,
            0,
            0,
            1001 + i as u64,
        ));
    }
    orders.sort_by_key(|o| o.lock_args.clone());
    let host = MockHost::new();
    host.insert_cell_bytes(
        scenario.state_out_point.as_slice(),
        scenario.state_cell.output.as_slice(),
        scenario.state_cell.data.clone(),
    )
    .unwrap();
    for o in &orders {
        let mut cell = cid_process_executor::HostCell::new(
            executor_types::packed::CellOutput::from_slice(o.cell.output.as_slice()).unwrap(),
            o.cell.data.clone(),
        );
        cell.block_number = Some(o.confirmation_block_number);
        host.insert_cell_ex(
            executor_types::packed::OutPoint::from_slice(o.out_point.as_slice()).unwrap(),
            cell,
        );
    }
    let feed: Vec<_> = orders.iter().map(|o| o.wire()).collect();
    let context = handle_with_host_result(&scenario, &feed, host.clone()).unwrap();
    let executor = ProcessExecutor::new(scenario.guest.clone());
    let expected = executor.assemble(&context, host.clone()).unwrap().unwrap();
    assert!(spent(&expected, &scenario.ask));
    // Exercise the overflow path at a size that fits the offline VM cycle
    // budget. Evict the optional cache, preserving the actual feed digest.
    let mut ctx = decode_handle_stdout(&context);
    assert_eq!(ctx.scans[0].count, 66);
    ctx.scans[0].orders.clear();
    let context = serde_molecule::to_vec(&ctx, false).unwrap();
    let tx = executor.assemble(&context, host.clone()).unwrap().unwrap();
    assert_eq!(tx.as_molecule_bytes(), expected.as_molecule_bytes());
    host.insert_cell_bytes(
        scenario.bid.out_point.as_slice(),
        scenario.bid.cell.output.as_slice(),
        scenario.bid.cell.data.clone(),
    )
    .unwrap();
    assert!(matches!(
        executor.assemble(&context, host),
        Err(ExecutorError::Incompatible(36))
    ));
}

#[test]
fn handle_continues_at_the_reference_cache_limit() {
    let scenario = Scenario::build();
    let executor = ProcessExecutor::new(scenario.guest.clone());
    // Seed a full cache directly to exercise the largest normal Handle argv
    // without replaying 64 calls just to populate it.
    let mut scan = decode_handle_stdout(
        &handle_with_host_result(&scenario, &scenario.feed(), scenario.mock_host()).unwrap(),
    );
    scan.scans[0].orders = scan.scans[0].orders.repeat(128);
    scan.scans[0].count = 256;
    let raw = serde_molecule::to_vec(&scan, false).unwrap();
    let stdout = executor
        .handle(&cid_intention_filter::HandleRequest {
            context: raw.clone(),
            intentions: scenario.feed(),
        })
        .unwrap();
    let after = decode_handle_stdout(&stdout);
    assert_eq!(decode_handle_result(&stdout).0.len(), raw.len());
    assert_eq!(after.scans[0].count, 258);
    assert_ne!(after.scans[0].digest, scan.scans[0].digest);
}
