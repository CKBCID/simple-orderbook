# Simple Orderbook

A CKB / xUDT limit order book built with [Common Intention Dispatch (CID)](https://github.com/CKBCID/ckb-common-intention-dispatcher).
A trader signs once to place an order. The order can then fill across multiple
transactions while keeping its limit price and priority.

[Watch the animation][film] · [Run the web demo](#web-app) · [Replay a partial fill](#a-partial-fill-in-numbers) · [Build the contract](#rust-build-and-tests) · [All commands](#project-commands)

## Orderbook × CID animation

[![Watch Orderbook × CID on Google Drive. Sprout follows a trade from order placement to settlement on CKB. Duration 2 minutes 10 seconds.](docs/orderbook-cid-cover.png)][film]

[Watch on Google Drive][film] · English narration with Chinese and English subtitles

[film]: https://drive.google.com/file/d/1P1Onurhi3_8glFrEj7GZZ4shd3QV-Elp/view?usp=drivesdk

| Chapter | What happens |
|---|---|
| **00:00 · Trader** | Alice offers 2 CKB. Bob buys 1 CKB. At 00:38, watch three input Cells give way to five new Cells, including Alice’s remaining order. |
| **01:04 · Developer** | Ten open orders form a depth chart. A new bid arrives. Follow a batch from the CID Sequencer through the Orderbook Process to verification and settlement on CKB. |

The first trade uses an [offline contract test](tests/src/e2e.rs). The larger
market and second buyer illustrate how the design scales to multiple orders.

## How Orderbook fits into CID and CKB

[![Orderbook Web and the CID Sequencer above CKB. An Intention Cell contains an order and selects the State Cell. The Process proposes settlement off-chain and verifies it on-chain.](docs/cid-orderbook-architecture.svg)](docs/cid-orderbook-architecture.svg)

1. **Place an order.** Each order is a CID **Intention Cell** on CKB. The Cell
   holds the offered funds. Its lock arguments contain the order terms,
   payout destination and the identity of the selected **State Cell**.
2. **Read the market.** The app groups all valid open orders for the pair by
   price and sums their remaining sizes to draw depth. The **CID Sequencer**
   reads individual Intentions and passes up to four per batch to the Process.
3. **Propose a fill.** The Sequencer calls the Orderbook **Process** off-chain
   through [SSRI](contracts/simple_orderbook/src/ssri.rs). The Process reads
   the State Cell’s pair and fee settings, applies price and time priority
   within the batch and builds a settlement for the Sequencer to submit.
4. **Settle on CKB.** The CID lock checks the selected State identity in
   both inputs and outputs. Spending the State Cell runs the same Process’s
   [Verify](contracts/simple_orderbook/src/verify.rs) entry point. It
   recomputes the trade and checks every output before CKB commits the transaction.

The State Cell stores market configuration. The live Intention Cells form
the book. Read the [settlement guide](docs/settlement.md) for the order
format, residual checks, fee policy and refund paths.

## A partial fill in numbers

Alice offers **2 CKB** at 1.00 xUDT per CKB. Bob bids **1 xUDT** at the
same price. With a 0.3% trading fee and enough capacity for the xUDT fee
Cell, one transaction spends both orders and the State Cell.

| New Cell | Result |
|---|---|
| State | Same identity and configuration. Capacity accounts for the 0.003 CKB trading fee, Cell storage and miner fee. |
| Alice’s payment | 0.997 xUDT to Alice’s lock |
| Bob’s payment | 0.997 CKB to Bob’s lock, above occupied capacity |
| Alice’s remaining order | 1 CKB at 1.00, with a new OutPoint and the original priority height |
| Token fee | 0.003 xUDT to the configured fee lock |

After [building the contract](#rust-build-and-tests), replay this transaction
and verify that redirecting Bob’s payment fails.

```sh
cargo test --locked -p simple-orderbook-tests partial_fill_preserves_priority_and_verifies_payment_locks -- --nocapture
```

## Web app

The [web demo](apps/web/README.md) runs in memory with sample orders and
fills. You can inspect Cells, preview a limit order, place it and cancel it.
Reload to reset the session. The demo does not run a matching engine, sign
transactions or connect to a CKB node.

Use Node.js 22.13+ and pnpm 10.15.1 at the repository root.

```sh
pnpm install --frozen-lockfile
make web
```

Open the URL printed by Vite. Run `pnpm check:web` for tests and a production
build, or [preview the trading UI](apps/web/README.md).
The [adapter guide](apps/web/README.md#connecting-a-data-source) explains
how a live implementation would supply orders, balances and trade history.

## Rust build and tests

Use stable Rust and Clang 16 or newer with RISC-V support. From the repository
root, install the Rust target once and build the contract.

```sh
make prepare
make build
```

The binary is written to `build/release/simple_orderbook`. Run `make test`
for the host policy tests. Run `make test-e2e` for the offline suite, which
builds the contract first. To select a specific compiler, use
`make build CLANG=clang-18`.

The offline suite runs the Orderbook Process and the real xUDT script in
CKB-VM. The [fixture](tests/src/fixture.rs) uses an always-success stand-in
for the CID lock. The [dispatcher project](https://github.com/CKBCID/ckb-common-intention-dispatcher)
tests the CID lock separately. These commands do not deploy contracts or
broadcast transactions. Use testnet for any on-chain tests.

## Project commands

Run these commands from the repository root. For `make check`, complete both
the [web setup](#web-app) and [Rust setup](#rust-build-and-tests) first.

| Command | What it does |
|---|---|
| `make prepare` | Installs the `riscv64imac-unknown-none-elf` Rust target. |
| `make` or `make build` | Builds all contracts through their own Makefiles. |
| `make test` | Runs the Rust policy tests on the host. |
| `make test-e2e` | Builds the contracts and runs the SSRI and CKB-VM tests. |
| `make web` | Starts the Vite dev server with `pnpm dev`. |
| `make check` | Runs both Rust suites, web tests, TypeScript checks and the production web build. |
| `make clean` | Runs `cargo clean` and removes `build/release/` and `apps/web/dist/`. |

## Repository layout

| Path | Contents |
|---|---|
| [apps/web](apps/web/) | React trading UI, domain model and mock adapter |
| [contracts/simple_orderbook](contracts/simple_orderbook/) | RISC-V Process with off-chain SSRI and on-chain Verify |
| [crates/simple-orderbook-policy](crates/simple-orderbook-policy/) | Order format, matching engine, fees and shared settlement planner |
| [tests](tests/) | SSRI and CKB-VM integration tests |
