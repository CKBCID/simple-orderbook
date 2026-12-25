# Orderbook settlement on CKB

[Back to Orderbook](../README.md) · [Architecture](cid-orderbook-architecture.svg) · [Web adapter](../apps/web/README.md#connecting-a-data-source)

## One Orderbook Process, two execution modes

The [Orderbook Process binary](../contracts/simple_orderbook/src/main.rs) exposes
off-chain **SSRI** (Script-Sourced Rich Information) methods and an on-chain
**Verify** entry point. Both use the [same settlement planner](../crates/simple-orderbook-policy/src/settle.rs).

| Process entry | Who runs it | How it uses the inputs | Result |
|---|---|---|---|
| [**SSRI**](../contracts/simple_orderbook/src/ssri.rs) · off-chain | CID Sequencer via the SSRI executor | `handle` selects eligible Intentions. `assemble` reads the live State Cell and matches orders by price and time. | A proposed settlement transaction or an empty result to skip the round. |
| [**Verify**](../contracts/simple_orderbook/src/verify.rs) · on-chain | CKB-VM when a transaction spends the State Cell | Verify recomputes settlement from the spent Cells and actual miner fee, then checks every output. | The Process lock passes or fails. Failure invalidates the transaction. |

The **Sequencer submits the transaction to CKB** after adding dependencies
and adjusting the miner fee. The SSRI round context stays off-chain. Verify
reads the submitted transaction and its dependencies directly, so it can
check the result independently of the Sequencer.

### Inside an Intention Cell

Each open order occupies **one CID Intention Cell**. The [architecture diagram](cid-orderbook-architecture.svg) shows how CID
and Orderbook interpret the same Cell.

- **CID Intention (yellow)** holds the offered CKB or xUDT. Its lock
  arguments select the Orderbook instance and specify where payments and
  refunds go. CID treats the payload as opaque bytes.
- **Order (green)** is the Orderbook payload inside those lock arguments.
  Both [SSRI](../contracts/simple_orderbook/src/ssri.rs) and [Verify](../contracts/simple_orderbook/src/verify.rs)
  decode `entry.payload.data` as [`PayloadV0`](../crates/simple-orderbook-policy/src/payload.rs)
  to read the target asset, limit price, slippage, order time and residual
  sequence. They derive the offered amount from the funds in the same Cell.

### State and instance identity

The **State Cell** holds the configuration of one Orderbook instance.
Its `TYPE_ID` type script identifies the instance and its lock references
the Process code. The [Cell data](../crates/simple-orderbook-policy/src/state.rs)
specifies trading pairs, the fee rate, the xUDT fee destination and the
refund timeout. Placing an order leaves the State Cell untouched.

Two instances can share the same Process code while charging different fees.
An Intention selects **which instance** to use by storing the hash of the
State Cell's type script in `process_type_hash`. The State Cell's
`lock.code_hash` and `lock.hash_type` tell CKB **which code to run** when
that Cell is spent. With `hash_type = type`, `code_hash` is the hash of the
**code Cell's** type script.

## How a trade works

### 1. Bind the order to an Orderbook instance

The operator creates the State Cell with a built-in `TYPE_ID` type script
and the Process lock. The lock arguments specify which CID lock the Process
accepts. At setup, the operator calls the off-chain SSRI method
[`Process.init_state`](../contracts/simple_orderbook/src/ssri.rs) to generate
the initial [`OrderbookState`](../crates/simple-orderbook-policy/src/state.rs)
data. For empty input or an instance salt, the current binary initializes
the four [testnet CKB / xUDT markets](../README.md#testnet-market) with a 25-block
timeout and a 3‰ fee. A canonical state supplied at creation overrides those
defaults. The original testnet v0.1.0 binary defaults to zero pairs. A change
to the initializer leaves existing State Cells unchanged.

The trader signs a funding transaction that creates an Intention Cell.
Its CID lock arguments bind three pieces of information together.

| Field | Meaning for this order |
|---|---|
| `process_type_hash` | Script hash of the chosen State Cell's `TYPE_ID` type script. |
| `entry.user_lock` | The lock that receives payouts and refunds. |
| `entry.payload.data` | Order terms encoded as [`PayloadV0`](../crates/simple-orderbook-policy/src/payload.rs), including the version, target asset, limit price, slippage in basis points, residual sequence and order time. |

The State Cell lists each pair as two type hashes, with the all-zero hash
representing CKB. One base unit costs `price / 10^8` quote units. CKB and the
four default tokens use 8 decimal places. Legacy Data1 xUDT markets use 18.
The Process resolves precision by [full type script hash](../crates/simple-orderbook-policy/src/price.rs)
without adding fields to the State. Slippage applies to net receipts after
fees. Both parties must receive at least one minimum unit.

The **Cell itself supplies the amount**. For a CKB base and xUDT quote,
an ask offers the CKB above the Cell's occupied capacity and targets xUDT.
A bid targets CKB and holds its xUDT budget in the Cell's 16-byte
little-endian amount. The Cell's OutPoint (transaction hash and output
index) identifies the specific order that can be filled or refunded.

### 2. Match a batch off-chain with SSRI

The CID Sequencer supplies the Cells and passes the round context unchanged
between [SSRI calls](../contracts/simple_orderbook/src/ssri.rs). The Process
decides which orders qualify and how they match.

1. `Process.batch` requests up to four Intentions in ascending indexer order.
   `Process.new_context` starts an empty round.
2. `Process.handle` filters the supplied Cells and retains candidates in feed
   order. Each candidate carries its OutPoint, output, data and confirmation
   height. For a new order, `order_time = 0` means to use that height.
   For a residual, the Process traces the creating transactions back to an
   original order. A missing or unreadable history leaves the order live
   and out of the batch. A temporary host failure aborts the round for retry.
3. `Process.assemble` finds the live State Cell by `process_type_hash`,
   reloads the orders, repeats the residual checks and passes the
   eligible orders to the settlement planner with the
   Cell's configuration and capacity.
   It returns a proposed transaction to the Sequencer when a fill can be
   funded. An empty result tells the Sequencer to skip the round. Unspent
   orders remain available for a later round.

Within the **current batch**, the [matching engine](../crates/simple-orderbook-policy/src/match_engine.rs)
prioritizes lower asks and higher bids, then earlier order times. Feed order
breaks ties. A bid must meet or exceed the ask. The earlier order sets the
trade price, and the engine checks each side's slippage against the net
receipt after applicable fees. The batch limit does not restrict how many
live orders the depth chart can display.

### 3. Finalize and submit the settlement

When only some orders fill, the [planner](../crates/simple-orderbook-policy/src/settle.rs)
recomputes the plan using the orders it will actually spend. This keeps
the fee policy reproducible from the transaction inputs available to Verify.

The Sequencer adds the required script dependencies to `cell_deps`.
For each spent Intention it adds the hash of the block that created it to
`header_deps` so Verify can check confirmation heights. It recalculates
the miner fee for the final transaction size and deducts only the shortfall
from the recreated State Cell. The Sequencer then submits the finalized
transaction to a CKB node. The [end-to-end test](../tests/src/e2e.rs) shows
how the host prepares the transaction for verification.

### 4. Run Verify on-chain in CKB-VM

A settlement spends the matched Intention Cells and the State Cell.
CKB-VM executes their locks as part of transaction validation.

- **CID Intention lock** takes the `digest_ok` path when the State Cell's
  type script hash matches `process_type_hash` in both the inputs and outputs.
  A dependency alone cannot satisfy this check.
- **Orderbook Process lock (Verify)** requires exactly one State Cell input and one
  replacement with the same `TYPE_ID`, lock and data. The replacement has a
  new OutPoint and its capacity can change to account for fees and Cell
  storage. The [verifier](../contracts/simple_orderbook/src/verify.rs)
  sends the spent orders in input order to
  [`check_settlement`](../crates/simple-orderbook-policy/src/check.rs), which
  reruns the same planner with the actual miner fee. The fee must cover
  the required amount and stay within the [fee cap](../crates/simple-orderbook-policy/src/lib.rs),
  the smaller of twice that amount and the miner fee reserve. A wrong recipient,
  amount, fee, residual or Cell capacity invalidates the entire transaction.
  The verifier can check priority among the spent inputs. It cannot tell
  whether the Sequencer omitted a better order elsewhere on the chain.

For each CID lock group the transaction consumes one Intention and leaves
no output with that exact lock. A partial fill creates a new Intention
with a new OutPoint, increments `residual_seq` and preserves the original
priority height in `order_time`. A full fill leaves no residual. To reconstruct
prior fills, follow the settlement transactions as well as the live Cells.

## Worked example

See [Alice’s partial fill](../README.md#a-partial-fill-in-numbers) for
the five outputs and the commands to replay the guest transaction.

## Cancelling or reclaiming an open order

A refund spends the **current** Intention and returns assets to its
`user_lock`. It leaves the State Cell unspent. The
[CID lock pinned by this project](https://github.com/CKBCID/ckb-common-intention-dispatcher/blob/d27bff1b8ef55d63ccf811735ebf725052cb4e2f/README.md#how-it-works)
selects the refund path from the transaction's inputs and outputs.

| CID path | Conditions and result |
|---|---|
| `digest_incompatible` | A keyless refund can be submitted without waiting and without a `user_lock` input. It preserves the token type and amount. At most 0.01 CKB per Intention can go toward the actual miner fee. |
| `timeout_burn` | A `user_lock` input authorizes the reclaim. The State Cell supplies `timeout_blocks` as a dependency, and block headers prove the wait. The refund restores the full capacity and tokens, with the fee paid separately. |

The timeout runs from the **current Cell's confirmation height**. A residual
keeps its original matching priority but starts a new timeout. Reaching the
timeout enables a reclaim transaction. It does not automatically close the order.
