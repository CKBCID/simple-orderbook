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

## Testnet market

[`Process.init_state`](contracts/simple_orderbook/src/ssri.rs) writes the
generic default for empty input or an ordinary instance salt: a 25-block
timeout, no trading pairs, and a 3‰ fee. The live four-market State was
created from a canonical [`OrderbookState`](crates/simple-orderbook-policy/src/state.rs).
All four markets use CKB as the base (32 zero bytes). The price is quoted
in tokens per CKB, scaled by `10^8`. Token identity and precision come from
the [full type script hash](crates/simple-orderbook-policy/src/price.rs).
Unknown type hashes are rejected rather than treated as 18-decimal tokens.

| Market | Token decimals | Quote type script hash |
|---|---:|---|
| [CKB / DOSOPEOPLE](https://testnet.explorer.nervos.org/xudt/0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4) | 8 | `0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4` |
| [CKB / STT](https://testnet.explorer.nervos.org/xudt/0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f) | 8 | `0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f` |
| [CKB / BTTT](https://testnet.explorer.nervos.org/xudt/0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c) | 8 | `0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c` |
| [CKB / ABC](https://testnet.explorer.nervos.org/xudt/0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a) | 8 | `0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a` |

The four type scripts use `hash_type=type` and code hash
`0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb`.
For settlement include the [xUDT code Cell](https://testnet.explorer.nervos.org/transaction/0xbf6fb538763efec2a70a6a3dcb7242787087e1030c4e7d86585bc63a9d337f5f)
at output 0 as a code dependency. The Process restricts that deployment to
the four hashes above. Custom markets using the legacy Data1 deployment
retain 18 decimals.

The timeout is 25 blocks and the trading fee is 3‰. The xUDT fee recipient
is the original deployment owner's lock
`ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqv5puz2ee96nuh9nmc6rtm0n8v7agju4rgdmxlnk`.
Pass those pairs and that fee lock as canonical State bytes when creating a
matching instance. Creation does not issue tokens. Verify preserves the
configuration on every spend.

With CLI 0.1.9 the initial State Cell has 10 CKB above occupied capacity.
The default xUDT fee Cell alone requires 142 CKB. When capacity is too low,
the planner skips the token fee. The [guest tests](tests/src/e2e.rs) cover
both funding levels for every market.

The public testnet migrations to [CID v0.1.5](https://testnet.explorer.nervos.org/transaction/0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb)
and [Orderbook v0.1.1](https://testnet.explorer.nervos.org/transaction/0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd)
preserved both code TYPE_IDs and changed their code outpoints. The
[four-market State](https://testnet.explorer.nervos.org/transaction/0x3666ac9581e62687fbd5e69bfcc7baa7b46d379d1b98036a5c99b39c3bf58492)
was created at output 0 with 591 CKB, including 10 spare CKB. Its
`processTypeHash` is `0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16`.
Use this State identity as the CID Intention prefix. The original State
remains a separate instance with zero pairs. See the
[setup guide](apps/web/README.md#ckb-testnet) for web settings.

## Web app

The [web app](apps/web/README.md) opens in demo mode. Choose **View testnet**
or append `?source=testnet` to the URL to read CKB testnet. The app checks
the deployed Process, discovers its State Cell and reads live CID orders.
If the selected State Cell has no CKB / xUDT market, the page shows its
on-chain configuration and links to the Cell. See the [testnet setup
guide](apps/web/README.md#ckb-testnet) to select an instance.

Connect a CCC wallet on the four-market State to sign real **testnet**
orders. Review the amount, Cell capacity and network fee before signing.
Surplus capacity goes to the Process on settlement. A live order can be
reclaimed after 25 blocks from the current Cell’s confirmation. Keep a
plain CKB Cell at the same address for the refund fee. See [wallet trading
and Sequencer registration](apps/web/README.md#ccc-wallet-and-sequencer).

In demo mode you can inspect sample Cells, preview a limit order, place
it and cancel it. Reload to reset the in-memory session.

Use Node.js 22.13+ and pnpm 10.15.1 at the repository root.

```sh
pnpm install --frozen-lockfile
make web
```

Open the URL printed by Vite. Run `pnpm check:web` for tests and a production
build, or [preview the trading UI](apps/web/README.md).
See [testnet configuration](apps/web/README.md#ckb-testnet) to select a
specific instance, token or watch address.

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

`Process.assemble` searches by Process lock prefix and checks the full State
TYPE_ID script hash for each candidate. SSRI does not supply the running
lock script, so the build defaults to the testnet Process code identity.
For another deployment, run `ORDERBOOK_PROCESS_CODE_HASH=0x… make build`
with the 32-byte script hash of the **code cell's TYPE_ID** (the State lock's
`code_hash`). All instance salts under that code share one build. A binary
built for a different code identity will report a missing State. The offline
suite uses the default testnet identity.

A local rebuild is not expected to match the deployed
[Orderbook v0.1.1](https://testnet.explorer.nervos.org/transaction/0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd)
data hash unless it uses the same Rust and Clang versions as that deploy.
The TYPE_ID code hash stays the on-chain identity; compare a new binary
against a fresh deploy, not against the historical data hash.

The offline suite runs the Orderbook Process and the real xUDT script in
CKB-VM. The [fixture](tests/src/fixture.rs) normally uses an always-success
stand-in for the CID lock. To verify all four markets with the actual
[dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher)
as well, build both repositories and run this extra test from here.

```sh
CID_LOCK_BINARY=/path/to/dispatcher/build/release/ckb_common_intention_dispatcher \
  cargo test --locked -p simple-orderbook-tests testnet_markets_with_real_cid -- --ignored
```

The web tests and the guest suite share [eight CCC order outputs](tests/fixtures/ccc-testnet.txt)
and the deployed State output. The extra test verifies each pair’s settlement
with all three scripts. These checks run offline and never broadcast transactions.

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
