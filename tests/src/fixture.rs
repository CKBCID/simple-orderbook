//! Shared fixtures for the guest-level orderbook e2e tests.
//!
//! One CKB ask and one xUDT bid on a configured `CKB / xUDT` pair, both first
//! orders (`order_time == 0`, so the confirmation height decides priority).
//!
//! The Intention **lock code** is the bundled always-success script: this suite
//! proves the *orderbook guest* (SSRI `assemble` + on-chain Verify), while the
//! CID lock itself is covered by the dispatcher test suite. The Process lock
//! args still carry the CID identity, so every CID-identity check inside
//! `verify.rs` runs against real `CidArgs` bytes.

use std::path::{Path, PathBuf};

use cid_intention_filter::IntentionCell;
use cid_process_executor::MockHost;
use cid_protocol::{CidArgs, Payload as CidPayload, Script as CidScript};
use ckb_cinnabar_calculator::{
    re_exports::ckb_hash::blake2b_256,
    re_exports::ckb_types::{
        core::ScriptHashType,
        packed::{CellOutput, OutPoint, Script},
        prelude::{Builder, Entity, Pack, Unpack},
    },
    simulation::{always_success_script, fake_header_view, FakeRpcClient},
    skeleton::CellOutputEx,
    TYPE_ID_CODE_HASH,
};
use simple_orderbook_policy::{
    decode_state, encode_payload_v0, encode_state, encode_xudt_amount, occupied_capacity_shannons,
    packed_script_args_len, OrderbookState, PayloadV0, ProcessLockArgs, TargetAsset, TradingPair,
    CKB_TYPE_HASH, PRICE_SCALE, XUDT_DATA_LEN,
};

/// Guest binary name (`build/release/<name>`).
pub const GUEST_CONTRACT: &str = "simple_orderbook";
/// Testnet Process code TYPE_ID args used by the simulator.
pub const PROCESS_CODE_ID: &str =
    "fc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5";
/// Vendored xUDT binary name (`tests/binaries/<name>`).
pub const XUDT_CONTRACT: &str = "xudt";

/// 1 CKB in shannons.
pub const CKB: u64 = 100_000_000;
/// Display price 1.0 quote per base at the 1e8 fixed-point scale.
pub const PRICE: u128 = PRICE_SCALE;
/// Ask sells 1 CKB (pair base).
pub const ASK_AMOUNT: u128 = CKB as u128;
/// Bid sells 1e18 xUDT min units — exactly 1 CKB at [`PRICE`].
pub const BID_AMOUNT: u128 = 1_000_000_000_000_000_000;
/// Process state cell capacity (1000 CKB).
pub const STATE_CAPACITY: u64 = 1_000 * CKB;
/// Free capacity the xUDT Intention carries on top of its occupied bytes.
pub const BID_FREE_CAPACITY: u64 = 50 * CKB;
/// Block height that confirmed the ask (first order → priority by height).
pub const ASK_HEIGHT: u64 = 1_000;
/// Block height that confirmed the bid.
pub const BID_HEIGHT: u64 = 1_001;
/// Process fee rate (3‰).
pub const FEE_RATE_PERMILLE: u8 = 3;
/// Process state timeout in blocks — first state field the CID lock reads.
pub const TIMEOUT_BLOCKS: u64 = 25;

/// One Intention cell plus the height that confirmed it.
#[derive(Clone)]
pub struct Intention {
    pub out_point: OutPoint,
    pub cell: CellOutputEx,
    pub confirmation_block_number: u64,
    pub lock_args: Vec<u8>,
}

impl Intention {
    /// `Process.handle` wire form: packed out point, packed output, data and
    /// the height that confirmed the cell.
    pub fn wire(&self) -> IntentionCell {
        IntentionCell {
            out_point: self.out_point.as_slice().to_vec(),
            output: self.cell.output.as_slice().to_vec(),
            data: self.cell.data.clone(),
            confirmation_block_number: self.confirmation_block_number,
        }
    }
}

/// Everything both halves of the round trip need.
pub struct Scenario {
    /// Built orderbook guest (Process lock + SSRI handlers).
    pub guest: Vec<u8>,
    /// Official xUDT binary (type script of every xUDT cell).
    pub xudt: Vec<u8>,
    pub process_lock: Script,
    pub process_type: Script,
    pub process_type_hash: [u8; 32],
    pub state_out_point: OutPoint,
    pub state_cell: CellOutputEx,
    pub xudt_type: Script,
    pub xudt_type_hash: [u8; 32],
    pub ask: Intention,
    pub bid: Intention,
}

impl Scenario {
    pub fn build() -> Self {
        let guest = guest_binary();
        let xudt = xudt_binary();

        // Intention lock code: always-success by Data1 hash. The Process lock
        // args must carry exactly this CID identity.
        let always_success = always_success_script(Vec::new());
        let cid_code_hash: [u8; 32] = always_success.code_hash().unpack();
        let cid_hash_type: u8 = always_success.hash_type().into();
        assert_eq!(cid_hash_type, cid_protocol::SCRIPT_HASH_TYPE_DATA1);

        let code_id = PROCESS_CODE_ID
            .parse::<ckb_cinnabar_calculator::re_exports::ckb_types::H256>()
            .unwrap();
        let process_code = Script::new_builder()
            .code_hash(TYPE_ID_CODE_HASH.pack())
            .hash_type(ScriptHashType::Type)
            .args(code_id.as_bytes().pack())
            .build();
        let process_lock = Script::new_builder()
            .code_hash(process_code.calc_script_hash())
            .hash_type(ScriptHashType::Type)
            .args(
                ProcessLockArgs::new(cid_code_hash, cid_hash_type, vec![0x01])
                    .encode()
                    .expect("process lock args")
                    .pack(),
            )
            .build();

        let mut type_id_args = [0u8; 32];
        type_id_args[..16].copy_from_slice(b"orderbook-state0");
        let process_type = Script::new_builder()
            .code_hash(TYPE_ID_CODE_HASH.pack())
            .hash_type(ScriptHashType::Type)
            .args(type_id_args.to_vec().pack())
            .build();
        let process_type_hash: [u8; 32] = process_type.calc_script_hash().unpack();

        // Owner lock hash that matches no input lock → xUDT runs in normal
        // (amount-conserving) mode.
        let xudt_owner_args: Vec<u8> = [0x77u8; 32].to_vec();
        let xudt_type = Script::new_builder()
            .code_hash(cid_protocol::XUDT_CODE_HASH.pack())
            .hash_type(ScriptHashType::Data1)
            .args(xudt_owner_args.pack())
            .build();
        let xudt_type_hash: [u8; 32] = xudt_type.calc_script_hash().unpack();

        let state = OrderbookState {
            timeout_blocks: TIMEOUT_BLOCKS,
            xudt_fee_lock: CidScript {
                code_hash: cid_code_hash,
                hash_type: cid_hash_type,
                args: vec![0xFE],
            },
            pairs: vec![TradingPair {
                base: CKB_TYPE_HASH,
                quote: xudt_type_hash,
            }],
            fee_rate_permille: FEE_RATE_PERMILLE,
        };
        let state_data = encode_state(&state).expect("encode state");
        let state_output = CellOutput::new_builder()
            .capacity(STATE_CAPACITY)
            .lock(process_lock.clone())
            .type_(Some(process_type.clone()).pack())
            .build();

        let ask = ckb_intention(
            out_point(0x02, 0),
            cid_code_hash,
            cid_hash_type,
            process_type_hash,
            0xA1,
            PayloadV0 {
                version: 0,
                target: TargetAsset::Xudt(xudt_type_hash),
                price: PRICE,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: 0,
            },
            ASK_AMOUNT,
            ASK_HEIGHT,
        );

        let bid = xudt_intention(
            out_point(0x03, 0),
            cid_code_hash,
            cid_hash_type,
            process_type_hash,
            0xB1,
            PayloadV0 {
                version: 0,
                target: TargetAsset::Ckb,
                price: PRICE,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: 0,
            },
            &xudt_type,
            BID_AMOUNT,
            BID_FREE_CAPACITY,
            BID_HEIGHT,
        );

        Self {
            guest,
            xudt,
            process_lock,
            process_type,
            process_type_hash,
            state_out_point: out_point(0x01, 0),
            state_cell: CellOutputEx::new(state_output, state_data),
            xudt_type,
            xudt_type_hash,
            ask,
            bid,
        }
    }

    /// Occupied capacity of the Process state cell — the same number the
    /// guest computes before it plans a settlement.
    pub fn state_occupied(&self) -> u64 {
        let type_args =
            packed_script_args_len(self.process_type.as_slice()).expect("packed TYPE_ID script");
        occupied_capacity_shannons(
            self.process_lock.args().raw_data().len(),
            Some(type_args),
            self.state_cell.data.len(),
        )
    }

    /// Occupied capacity of the xUDT fee cell this state would create.
    pub fn xudt_fee_cell_occupied(&self) -> u64 {
        let state = decode_state(&self.state_cell.data).expect("state cell data");
        let type_args =
            packed_script_args_len(self.xudt_type.as_slice()).expect("packed xUDT type script");
        occupied_capacity_shannons(
            state.xudt_fee_lock.args.len(),
            Some(type_args),
            XUDT_DATA_LEN,
        )
    }

    /// Same scenario with custom CKB ask and xUDT bid amounts.
    pub fn with_amounts(self, ask_amount: u128, bid_amount: u128) -> Self {
        self.with_terms(PRICE, ask_amount, bid_amount)
    }

    /// Choose a common limit price and fund both orders in minimum units.
    pub fn with_terms(mut self, price: u128, ask_amount: u128, bid_amount: u128) -> Self {
        let always_success = always_success_script(Vec::new());
        let cid_code_hash: [u8; 32] = always_success.code_hash().unpack();
        let cid_hash_type: u8 = always_success.hash_type().into();
        self.ask = ckb_intention(
            out_point(0x02, 0),
            cid_code_hash,
            cid_hash_type,
            self.process_type_hash,
            0xA1,
            PayloadV0 {
                version: 0,
                target: TargetAsset::Xudt(self.xudt_type_hash),
                price,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: 0,
            },
            ask_amount,
            ASK_HEIGHT,
        );
        self.bid = xudt_intention(
            out_point(0x03, 0),
            cid_code_hash,
            cid_hash_type,
            self.process_type_hash,
            0xB1,
            PayloadV0 {
                version: 0,
                target: TargetAsset::Ckb,
                price,
                slippage_bps: 10_000,
                residual_seq: 0,
                order_time: 0,
            },
            &self.xudt_type,
            bid_amount,
            BID_FREE_CAPACITY,
            BID_HEIGHT,
        );
        self
    }

    /// Same scenario with the Process state cell funded to exactly
    /// `occupied + headroom` free capacity.
    pub fn with_state_headroom(mut self, headroom: u64) -> Self {
        let capacity = self.state_occupied() + headroom;
        self.state_cell = CellOutputEx::new(
            self.state_cell
                .output
                .clone()
                .as_builder()
                .capacity(capacity)
                .build(),
            self.state_cell.data.clone(),
        );
        self
    }

    /// Feed order for `Process.handle`: ask first, then bid.
    pub fn feed(&self) -> Vec<IntentionCell> {
        vec![self.ask.wire(), self.bid.wire()]
    }

    /// Offline SSRI host for `Process.assemble` (live cells by out point).
    pub fn mock_host(&self) -> MockHost {
        let host = MockHost::new();
        host.insert_cell_bytes(
            self.state_out_point.as_slice(),
            self.state_cell.output.as_slice(),
            self.state_cell.data.clone(),
        )
        .expect("insert state cell");
        for intention in [&self.ask, &self.bid] {
            host.insert_cell_bytes(
                intention.out_point.as_slice(),
                intention.cell.output.as_slice(),
                intention.cell.data.clone(),
            )
            .expect("insert intention cell");
        }
        host
    }

    /// FakeRpc universe with the same cells. Intention cells carry the header
    /// that confirmed them — on-chain Verify reads the height from there.
    pub fn seed_rpc(&self) -> FakeRpcClient {
        let mut rpc = FakeRpcClient::default();
        rpc.insert_fake_cell(self.state_out_point.clone(), self.state_cell.clone(), None);
        rpc.insert_fake_cell(
            self.ask.out_point.clone(),
            self.ask.cell.clone(),
            Some(fake_header_view(ASK_HEIGHT, ASK_HEIGHT, ASK_HEIGHT)),
        );
        rpc.insert_fake_cell(
            self.bid.out_point.clone(),
            self.bid.cell.clone(),
            Some(fake_header_view(BID_HEIGHT, BID_HEIGHT, BID_HEIGHT)),
        );
        rpc
    }

    /// Fixture cell behind an out point; assembled inputs must resolve here.
    pub fn cell_by_out_point(&self, out_point: &OutPoint) -> Option<&CellOutputEx> {
        [
            (&self.state_out_point, &self.state_cell),
            (&self.ask.out_point, &self.ask.cell),
            (&self.bid.out_point, &self.bid.cell),
        ]
        .into_iter()
        .find(|(known, _)| known.as_slice() == out_point.as_slice())
        .map(|(_, cell)| cell)
    }

    /// True when the out point belongs to one of the two Intentions.
    pub fn is_intention(&self, out_point: &OutPoint) -> bool {
        [self.ask.out_point.as_slice(), self.bid.out_point.as_slice()]
            .contains(&out_point.as_slice())
    }
}

fn manifest_dir() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
}

/// Workspace root (`tests/` sits one level below it).
pub fn workspace_root() -> PathBuf {
    manifest_dir()
        .parent()
        .expect("workspace root")
        .to_path_buf()
}

/// The built orderbook guest (`build/release/simple_orderbook`).
pub fn guest_binary() -> Vec<u8> {
    let path = workspace_root().join("build/release").join(GUEST_CONTRACT);
    assert!(
        path.exists(),
        "orderbook guest binary missing — run `make -C contracts/simple_orderbook build` ({})",
        path.display()
    );
    std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

/// Vendored official xUDT binary, checked against the Data1 code hash the
/// orderbook policy requires.
pub fn xudt_binary() -> Vec<u8> {
    let path = manifest_dir().join("binaries").join(XUDT_CONTRACT);
    let data = std::fs::read(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    assert_eq!(
        blake2b_256(&data).as_slice(),
        cid_protocol::XUDT_CODE_HASH.as_slice(),
        "vendored xUDT binary must hash to the official Data1 code hash"
    );
    data
}

fn out_point(tag: u8, index: u32) -> OutPoint {
    OutPoint::new_builder()
        .tx_hash([tag; 32].pack())
        .index(index)
        .build()
}

fn user_lock(code_hash: [u8; 32], hash_type: u8, tag: u8) -> CidScript {
    CidScript {
        code_hash,
        hash_type,
        args: vec![tag],
    }
}

fn cid_lock_args(process_type_hash: [u8; 32], user: CidScript, payload: PayloadV0) -> Vec<u8> {
    let data = encode_payload_v0(&payload).expect("encode payload v0");
    CidArgs::new(process_type_hash, user, CidPayload { data })
        .encode()
        .expect("encode cid args")
}

fn intention_lock(code_hash: [u8; 32], args: &[u8]) -> Script {
    Script::new_builder()
        .code_hash(code_hash.pack())
        .hash_type(ScriptHashType::Data1)
        .args(args.to_vec().pack())
        .build()
}

/// CKB Intention: no type script, empty data, capacity = occupied + `amount`
/// so the free capacity is exactly the locked amount.
#[allow(clippy::too_many_arguments)]
fn ckb_intention(
    out_point: OutPoint,
    cid_code_hash: [u8; 32],
    cid_hash_type: u8,
    process_type_hash: [u8; 32],
    user_tag: u8,
    payload: PayloadV0,
    amount: u128,
    confirmation_block_number: u64,
) -> Intention {
    let lock_args = cid_lock_args(
        process_type_hash,
        user_lock(cid_code_hash, cid_hash_type, user_tag),
        payload,
    );
    let lock = intention_lock(cid_code_hash, &lock_args);
    let occupied = occupied_capacity_shannons(lock_args.len(), None, 0);
    let capacity = occupied + u64::try_from(amount).expect("amount fits u64");
    let output = CellOutput::new_builder()
        .capacity(capacity)
        .lock(lock)
        .build();
    Intention {
        out_point,
        cell: CellOutputEx::new(output, Vec::new()),
        confirmation_block_number,
        lock_args,
    }
}

/// xUDT Intention: standard xUDT type script + 16-byte little-endian amount.
#[allow(clippy::too_many_arguments)]
fn xudt_intention(
    out_point: OutPoint,
    cid_code_hash: [u8; 32],
    cid_hash_type: u8,
    process_type_hash: [u8; 32],
    user_tag: u8,
    payload: PayloadV0,
    xudt_type: &Script,
    amount: u128,
    free_capacity: u64,
    confirmation_block_number: u64,
) -> Intention {
    let lock_args = cid_lock_args(
        process_type_hash,
        user_lock(cid_code_hash, cid_hash_type, user_tag),
        payload,
    );
    let lock = intention_lock(cid_code_hash, &lock_args);
    let data = encode_xudt_amount(amount);
    let type_args_len =
        packed_script_args_len(xudt_type.as_slice()).expect("packed xUDT type script");
    let occupied = occupied_capacity_shannons(lock_args.len(), Some(type_args_len), data.len());
    let capacity = occupied + free_capacity;
    let output = CellOutput::new_builder()
        .capacity(capacity)
        .lock(lock)
        .type_(Some(xudt_type.clone()).pack())
        .build();
    Intention {
        out_point,
        cell: CellOutputEx::new(output, data),
        confirmation_block_number,
        lock_args,
    }
}
