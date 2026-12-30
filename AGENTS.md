# AGENTS.md — simple-orderbook

Guidance for developers and coding agents continuing this CID Process project.

This tree was scaffolded by `cid process new` from the generic example Process in
[CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher)
(`contracts/simple_orderbook`, `crates/cid-process-example-policy`,
`docs/process-example-usage.md`). It is **not** the Spore blindbox Process.

## Project layout

| Path | Role |
|------|------|
| `Makefile` | Root commands for contract builds, tests, web development and cleanup |
| `contracts/simple_orderbook/Makefile` | RISC-V compiler flags, Clang selection and binary output |
| `apps/web/` | React trading UI with in-memory demo, testnet observation and CCC trading |
| `apps/web/src/adapters/testnet.ts` | Deployment checks, State discovery, live Intentions and wallet balances |
| `apps/web/src/WalletApp.tsx` | Testnet-only CCC connector and account lifecycle |
| `apps/web/src/adapters/wallet.ts` | Build unsigned CID orders and timeout refunds, recheck previews and request signatures |
| `contracts/simple_orderbook/` | On-chain Process **lock** binary + SSRI handlers |
| `contracts/simple_orderbook/src/main.rs` | Custom entry: 2560 KiB guest heap, Verify root + SSRI method table |
| `contracts/simple_orderbook/src/ssri.rs` | `Process.new_context`, `Process.batch`, `Process.handle`, `Process.assemble`, `Process.init_state` |
| `contracts/simple_orderbook/src/verify.rs` | On-chain lock verification (Create / Transfer / Burn) |
| `contracts/simple_orderbook/src/classify.rs` | Packed-cell wrappers over policy classification |
| `contracts/simple_orderbook/src/host.rs` | SSRI host-query SDK (`find_cell_by_out_point`, tip helpers, …) |
| `contracts/simple_orderbook/src/deposit.rs` | Re-export of Process deposit minimum |
| `crates/simple-orderbook-policy/` | Process-owned policy shared by handle / assemble / Verify |
| `tests/` | Guest-level `assemble` → Verify e2e (offline SSRI executor + CKB-VM simulator) |
| `tests/binaries/xudt` | Official xUDT RISC-V binary used as the type script in those tests |
| `Cargo.toml` | Workspace; pins `cid-protocol` / `cid-intention-filter` / `cid-process-executor` from the dispatcher git rev |

Workspace `default-members` is host-only (`simple-orderbook-policy`) so plain
`cargo test` does not try to link the RISC-V contract on the host.

## Architecture reminders

| Piece | Role |
|-------|------|
| Process **lock** | This contract (code Type ID, `hash_type=type`) — all app-layer verify |
| Process **type** | Built-in TYPE_ID (identity / Process Type ID) |
| Intention `process_type_hash` | Script hash of that TYPE_ID **type** script (not the Process code hash) |
| CID | Only checks type-hash presence in inputs **and** outputs |
| `Process.assemble` | Returns a molecule `Transaction` for host finalization or empty stdout to skip the round |

**Process lock args** (`ProcessLockArgs` in the policy crate):

```text
cid_code_hash[32] || cid_hash_type[1] || instance_salt[0..]
```

- `cid_code_hash` / `cid_hash_type`: Intention lock identity this Process authenticates
- `instance_salt`: optional bytes so multiple state cells sharing Process code + CID
  identity still have distinct locks (identical locks merge into one group)

## Process SSRI interface

Implementations live in `contracts/simple_orderbook/src/ssri.rs`.

Wire codecs use **serde_molecule** (`to_vec` / `from_slice` with `is_struct = false`
for tables). `Process.new_context` returns a raw `RoundContext`.
`Process.handle` stdout is a **HandleResult table** containing the context
as Molecule `Bytes` and an `assemble` flag. Both the next Handle call and
Assemble accept either the raw context or the complete HandleResult, so the
pinned executor can forward stdout unchanged.

### `Process.init_state`

- **stdin:** a canonically encoded `OrderbookState` table
  (`timeout_blocks`, `xudt_fee_lock`, `pairs`, `fee_rate_permille`) — accepted
  only when it round-trips byte-for-byte. Other successfully read input
  (including empty stdin and a bare `instance_salt`) selects the generic
  default. A read error or input over 64 KiB returns `ReadFailed`.
- **stdout:** initial Process **state cell data only** (no lock/type)
- **Default state:** `timeout_blocks = 25` (~5 min), **no trading pairs**,
  empty fee lock, `fee_rate_permille = 3`. With no pairs nothing settles, so
  configure the state cell before expecting any match. The live four-market
  testnet State was created from canonical bytes for CKB / DOSOPEOPLE, STT,
  BTTT and ABC. Use the [full token hashes](README.md#testnet-market) to
  identify these 8-decimal markets. Reject unknown tokens from the testnet
  xUDT TYPE_ID. Legacy Data1 markets keep 18 decimals. Update `price.rs`,
  `apps/web/src/domain/tokens.ts`, guest tests and web fixtures together.
- `cid process state create` runs the deployed binary in an embedded CKB-VM.
  The original testnet v0.1.0 binary defaults to an empty pair list. Existing
  State data is immutable. Changing the default affects new instances only.
  The testnet CID v0.1.5 and Process v0.1.1 migrations retained both code
  TYPE_IDs. The web app pins the [four-market State](apps/web/README.md#four-testnet-markets)
  separately because the original empty State is still live.
- `timeout_blocks` is the **first** field because the CID lock reads it from the
  state cell in a cell dep on `timeout_burn`.

### `Process.new_context`

- **stdin:** empty
- **stdout:** initial round **context** as raw bytes (Process-internal serde)
- **Default:** empty `RoundContext` (no scans).
- Does **not** use host queries. Assemble resolves live Process state and
  determines each order’s side from the configured trading pairs.

### `Process.batch`

- **stdin:** empty
- **stdout:** serde_molecule `BatchPlan` table:
  - `max_intentions: u32` — max Intentions this round
  - `order: Order` — `Asc` (0) / `Desc` (1), matching CKB indexer order
  - `handle_size: u32` — Intentions per `handle` call
- **Default:** `max_intentions = u32::MAX` (scan the full tick), `order = Asc`,
  `handle_size = 4` (per-call chunk size only)

### `Process.handle`

- **argv:** `argv[1]` = current context bytes (hex), `argv[2]` = serde_molecule
  `IntentionList` (hex) — a single-field table wrapping a dynvec of
  `IntentionCell`. Parameters are hex-encoded because Molecule bytes contain
  `0x00`. Missing argv slots return `ReadFailed`.
- **stdout:** serde_molecule table (`is_struct = false`)
  `HandleResult { context: Bytes, assemble: u8 }`.
  `assemble = 0` continues scanning; `assemble = 1` would enter Assemble
  early. Orderbook returns `assemble = 0` unless it can prove later
  Intentions cannot change the settlement. Seeing a crossing pair is not
  enough: a later order can still be a better match. Default path: scan
  all, then the backend assembles.
- **Host:** first orders work with the pinned calculator’s hostless
  `handle`. Use `handle_with_host` or `handle_argv_with_host` for residuals
  (`residual_seq > 0`). Handle checks residual provenance via
  `get_transaction` (syscall 2377). The creating transaction must
  spend this Process's state cell, the output at `out_point.index` must equal
  the live cell, and lineage is walked back to a first order whose confirmation
  height matches the residual's `order_time`. The guest caps the host payload
  at CKB `MAX_BLOCK_BYTES` (597_000) plus the 24-byte
  `TransactionQueryResult` wrapper, and rejects a larger length without
  allocating it. Lineage hash-checks each creating transaction and caches only
  bounded facts: the block height, a short input list, output lengths and type
  hashes, and a cell copy only when both the output and its data are at most
  2 KiB. A spent parent is kept only under that same bound; a larger parent is
  decoded from the hash-checked payload and dropped before the next fetch.
  The round cache holds at most 48 creating transactions and 64 KiB of
  metadata plus copies. Extra histories are still hash-checked and scanned,
  but an uncached load returns only lengths, and the lineage walk drops those
  facts before the next generation, so high fan-out or a deep residual chain
  cannot fill the heap.
  Witnesses, large outputs, large spent parent cells, and large `outputs_data`
  are never retained. A long input list is re-read in 32-out-point batches.
  Unverified residuals, and residuals whose creating history is missing or
  unreadable (oversized / undecodable), are skipped (stay live).
  Transient host/RPC failure aborts the whole round (errno 5 / `Unavailable`)
  so the backend can retry — it is **not** treated as missing.
- **Semantics:** Handle filters the full feed and always returns `assemble = 0`.
  It records each selectable order in a running digest by State TYPE_ID,
  including its outpoint, confirmation height and hash of output plus data.
  The context caches up to 256 fixed-size references (76 bytes each) across
  all routes. A normal tick targets one State. Mixed feeds are isolated by
  State, with a safety limit of 64 routes. A missing State does not prevent
  Assemble from trying a later route.
- If the cache cannot hold a route, Assemble replays that route from the
  live CID lock prefix in ascending indexer order. It checks count and digest
  before matching. A different view returns `HostQueryFailed` for a fresh
  tick. Replay requires the complete ordered feed and block heights. The
  pinned offline draft host lacks that metadata, so use a live indexer host
  for larger rounds. VM cycles and heap still limit the work per Assemble.
- Each `IntentionCell` is `{ out_point, output, data, confirmation_block_number }`
  (packed molecule OutPoint / CellOutput, cell data, and the block height that
  confirmed the cell). The confirmation height is the first-order time when the
  payload's `order_time` is 0, so the sequencer must feed it from indexer
  metadata — never a hardcoded zero.
- Assemble probes crossing orders in price-time and feed order with the
  settlement planner. It skips unfillable pairs and combines up to two
  markets (four Intentions) only if both pairs still fill. The live State
  transaction hash selects the starting market in State pair order. Retries
  agree on the same State and each settlement supplies a new seed.

### `Process.assemble`

- **argv:** `argv[1]` = final context bytes (hex). A missing argv slot returns
  `ReadFailed`. Accepts a raw `RoundContext` or a `HandleResult` whose
  `context` field holds that table, so a backend that forwards handle stdout
  unchanged still assembles.
- **stdout:** empty = **none** (skip this round); otherwise complete molecule
  `Transaction` (`inputs`, `outputs`, `outputs_data`, `cell_deps`,
  `header_deps`, `witnesses`)
- May spend all, some, or none of the Intentions that were fed this round.
- Locates the live Process state cell via host indexer search (build-time
  Process lock code prefix, TYPE_ID filter, then full type script hash matched
  to Intention `process_type_hash`). See [build configuration](README.md#rust-build-and-tests)
  for `ORDERBOOK_PROCESS_CODE_HASH` when targeting another deployment.
  Intention inputs are loaded live. Spent or unknown inputs and context
  output/data that disagree with the live cell are skipped. Residuals are provenance-checked the same way as in
  `handle` (live out point / output / data, lineage via `get_transaction`).
- The scaffold leaves `cell_deps` and `header_deps` empty and charges the
  Process cell for the serialized transaction it returns. The host may merge
  `cell_deps` for CID, Process, and any xUDT before submission, and **must**
  add the creating-block hash of every spent Intention input to `header_deps`:
  Verify reads a first order's confirmation height with
  `load_header(index, Source::Input)`, which only resolves when that block
  hash is in `header_deps` (otherwise `ReadFailed`).
- After merging, the host recalculates the fee from the final transaction size.
  It may reduce the recreated Process cell’s capacity by **only the shortfall**
  between that fee and the existing Process debit. Repeating this check on the
  same transaction leaves capacity unchanged. Preserve all other output fields
  and witnesses.

Host queries used during assemble are wrapped in `host.rs` (ckb-ssri-std syscalls).

## On-chain verification expectations

CKB builds lock groups from **inputs**, so an output-only Process lock on first
mint never runs. Off-chain creation tools must validate Process lock + TYPE_ID;
on-chain Process lock checks run on **spend** (`verify.rs`):

1. **Transfer** (1→1 lock pair): identical Process lock scripts and identical
   state data on both sides; TYPE_ID on both sides with equal type-script hash;
   that TYPE_ID must not appear on non-Process-lock outputs. Everything else is
   settled by re-planning the transaction with the same deterministic planner
   `Process.assemble` uses (`check_settlement`) and requiring every output to
   match exactly — price-time priority, slippage, fees, residual order time,
   batch bounds and capacity accounting in one comparison. There is **no refund
   path**: timeout and cancel refunds never spend the state cell.
2. **Burn** rejected.
3. **Create** path exists for completeness but is not executed for output-only mints.

Representative Process errors (see `main.rs` / dispatcher docs):

| Code | Error |
|------|--------|
| 30 | `ProcessPairInvalid` |
| 31 | `BatchCountInvalid` |
| 32 | `BeneficiaryMissing` |
| 33 | `BeneficiaryAmountMismatch` |
| 34 | `UnsupportedAsset` |
| 35 | `TypeIdInvalid` |
| 36 | `HostQueryFailed` |
| 37 | `CapacityInsufficient` |
| 38 | `UnsupportedFundingLock` |
| 39 | `DepositBelowMinimum` |
| 40 | `CidLockMismatch` |
| 41 | `ProcessLockArgsInvalid` |

## Intention payload (opaque hex)

Payload bytes inside `CidEntry` are **opaque** to CID core and to this scaffold’s
policy beyond “decode as a beneficiary `Script`” for DigestOk.

Callers supply payload as hex, for example:

```bash
cid intention encode \
  --process-type-hash 0x… \
  --user-lock ./user-lock.json \
  --payload-hex 0x… \
  --json
```

**Do not** add a payload-encoder package to this project unless product requirements
explicitly ask for one. How `--payload-hex` is produced is the caller’s job.
`@ckb-cid/intention` only encodes molecule lock args.

## Build and test

For web data changes, run `pnpm check:web`. Use `?source=testnet` for the
testnet path. The disconnected view and watch address stay read-only. Enable
signing only for the pinned testnet deployment with a connected CCC signer.
Revalidate genesis, deployment, market, owner, funding and the live order before
signing. For timeout refunds use the latest State OutPoint and the current
order Cell’s confirmation height. Poll uncertain broadcasts by hash.

Keep tests offline with Rust-generated Molecule
vectors and fixture RPC responses. Never substitute demo orders for unavailable
chain data. Keep the code TYPE_ID and State TYPE_ID distinct. The latter is
the CID lock args prefix. The wallet tests pin the actual CCC outputs in
`tests/fixtures/ccc-testnet.txt`. If intentionally changing the format, review
the updated vectors with both `make test-e2e` and the optional real CID test
in [README](README.md). See [web configuration](apps/web/README.md#ckb-testnet).

Run the root Makefile targets from the repository root. Use stable Rust
(see `rust-toolchain.toml`) and Clang 16+ with RISC-V support. For web commands
and `make check`, use Node.js 22.13+ and pnpm 10.15.1 and run
`pnpm install --frozen-lockfile` once.

```bash
make prepare   # Install the riscv64imac-unknown-none-elf target once
make build     # Default target. Build all contracts into build/release/
make test      # Host policy unit tests only
make test-e2e  # Build contracts, then run the offline SSRI and CKB-VM suite
make web       # Start the Vite dev server
make check     # Run make test, make test-e2e and pnpm check:web
make clean     # Run cargo clean and remove build/release/ and apps/web/dist/
```

Keep contract-specific build settings in `contracts/*/Makefile`. The root
`prepare` and `build` targets delegate to each one with `$(MAKE) -C`, preserving
the entry points used by `cid process build` and CI. Keep the root targets
phony so the existing `build/` directory cannot suppress a build. Root Cargo
commands default to `--locked`. Override flags on the command line when needed,
for example `make build CLANG=clang-18 CARGO_ARGS="--locked --offline"`.

Plain `cargo test` runs only the host policy tests. For a single guest test,
run `make build` before `cargo test --locked -p simple-orderbook-tests <filter>`.
The guest suite loads `build/release/simple_orderbook` from disk.

What the e2e suite pins down:

- `Process.handle` + `Process.assemble` run as the real guest and return the
  canonical settlement (state cell first, then payments, residuals, fee cells).
- The host rule from **Process SSRI interface → `Process.assemble`** is
  load-bearing: merging cell deps / header deps lengthens the transaction, and
  the recreated Process cell must be reduced by exactly that fee shortfall.
  Verify re-plans with the fee the transaction actually pays, so a host that
  merges deps without the top-up is rejected (`CapacityInsufficient`).
- Verify rejects rewritten state data (`ProcessPairInvalid`), a swapped payment
  destination (`BeneficiaryAmountMismatch`), a state recreate that is not the
  canonical plan (`CapacityInsufficient`) and a missing confirmation-height
  header dep (`ReadFailed`).
- xUDT amounts conserve under the **real** xUDT type script; the default
  fixture uses an always-success Intention lock. Run the [additional CID
  integration test](README.md#testnet-market) with `CID_LOCK_BINARY` set
  when changing supported assets. Deploy both rebuilt locks for Type xUDT.

## Customization checklist

1. Edit `crates/simple-orderbook-policy` — `MIN_DEPOSIT_CAPACITY`, `FEE_RATE`,
   `classify_intention*`, `ProcessLockArgs`.
2. Edit `BatchPlan` defaults and assemble behaviour in `ssri.rs` if your Process
   differs from the 1..=4 CKB/xUDT deposit example.
3. Keep Verify, handle, and assemble classification consistent (same policy SoT).
4. Deploy a **new** Process code cell (new code Type ID) when Verify/lock-args change
   incompatibly; do not in-place swap code under an existing Type ID if it would
   strand legacy state cells (see dispatcher `docs/process-example-usage.md`).
5. After deploy, configure `@ckb-cid/cli` `processTypeHash` to the **state** cell
   TYPE_ID script hash.

## Out of scope for this scaffold

- Spore / blindbox-specific payload codecs
- Publishing crates to crates.io / npm
