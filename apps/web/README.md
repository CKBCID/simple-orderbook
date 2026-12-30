# Orderbook web app

Trade CKB / xUDT on testnet with CCC or practice with the default demo.
The [mock adapter](src/adapters/mock.ts) keeps balances, orders and receipts
in memory. Reloading restores the sample session. The demo uses seeded fills
and performs no matching, RPC calls, wallet signing or broadcasting.

[How Orderbook uses CID](../../README.md)

![Selecting a price, reviewing a swap and inspecting orders in the web demo](../../docs/orderbook-demo.gif)

## Run locally

Use Node.js 22.13+ and pnpm 10.15.1 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by Vite. Select **View testnet** below the demo for
[live markets and CCC trading](#ckb-testnet). The header lets you switch between English
and Simplified Chinese, change the theme and inspect the demo wallet.

1. **Choose a price.** Tap or drag on **Market depth** to set a limit.
   **Order cells** shows the individual Cells behind the chart. Asks and
   bids scroll independently around the last trade. Select any of those
   prices to update the ticket.
2. **Review the order.** Edit either amount and adjust slippage beside
   the limit field. **Review swap** estimates fees and net proceeds for a
   full fill at the limit. You can go back without losing the draft.
3. **Place and cancel.** Confirm to reserve the input and occupied Cell
   capacity, pay the simulated network fee and update market depth.
   Cancel under **Open orders** to recover the remaining input and
   capacity, less a network fee. **Trade history** keeps the existing fills.
4. **Inspect a Cell.** Expand an order or trade to copy its full OutPoint
   or open the transaction in the explorer. Seeded wallet rows link to
   example testnet transactions with simulated output indices. New demo
   transactions have local hashes that the explorer cannot resolve.

In the **Built with CID** footer, choose **About CID** for a short guide to
matching and verification. Click the sprout to play Sprout Run. The scenery
has a keyboard-accessible pause button and respects reduced motion.

## CKB testnet

Open `/?source=testnet` on the Vite origin. Use `?source=mock` to return to
the demo. To make testnet the default, copy [`.env.example`](.env.example)
to `apps/web/.env.local` and restart Vite. All Vite settings are public in a
build. Keep secrets out of these values.

| Setting | Purpose |
|---|---|
| `VITE_ORDERBOOK_SOURCE` | `mock` (default) or `testnet`. The URL overrides this setting. |
| `VITE_CKB_RPC_URL` | Defaults to `https://testnet.ckb.dev/rpc`. Use a trusted browser-accessible CKB testnet node with the indexer enabled. |
| `VITE_PROCESS_CODE_TX_HASH` | Optional override for the Process code Cell out point. Leave empty to resolve the live code Cell by TYPE_ID. |
| `VITE_PROCESS_CODE_INDEX` | Output index of that code Cell (default 0). Used only with `VITE_PROCESS_CODE_TX_HASH`. |
| `VITE_PROCESS_CODE_TYPE_HASH` | TYPE_ID script hash of that code Cell. |
| `VITE_CID_CODE_HASH` | CID lock code hash used by the State's Process lock args (`hash_type=type`). |
| `VITE_PROCESS_TYPE_HASH` | Optional State Cell TYPE_ID **script hash** returned by state creation. Pin this when there are several instances. |
| `VITE_XUDT_TYPE_HASH` | Optional **full token type script hash** to select the initial quote. |
| `VITE_WATCH_ADDRESS` | Optional full-format Bech32m `ckt1…` address. The RPC receives its lock script. The UI shows plain CKB, this token and matching open orders. |

### Four testnet markets

The [app](src/adapters/testnet.ts) checks the testnet network and the
live Process code Cell, then searches by Process lock prefix. Unless
`VITE_PROCESS_CODE_TX_HASH` is set, the live code Cell is resolved by its
TYPE_ID so a migration that spends the previous out point still verifies.
The default lookup uses the known TYPE_ID args. Custom code hashes require a
paginated scan of TYPE_ID metadata and may be slower. Both paths require
exactly one matching live outpoint. The status link uses that outpoint.
The public deployment has two State Cells under the same CID and Process code
identities. The built-in testnet settings select the four-market instance.

| Cell | Transaction at output 0 | TYPE_ID script hash |
|---|---|---|
| CID lock code | [v0.1.5](https://testnet.explorer.nervos.org/transaction/0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb) | `0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326` |
| Process code | [v0.1.1](https://testnet.explorer.nervos.org/transaction/0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd) | `0x2147ad4526f95e2a2a0545355c0882f99835d18b30bfb0cb2d314c1af2165943` |
| Orderbook State | [Creation](https://testnet.explorer.nervos.org/transaction/0x3666ac9581e62687fbd5e69bfcc7baa7b46d379d1b98036a5c99b39c3bf58492) | `0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16` |

For a local checkout that pinned the old empty State, update
`apps/web/.env.local` and restart Vite. A fresh checkout already uses this
instance when opening `/?source=testnet`.

```dotenv
VITE_PROCESS_TYPE_HASH=0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16
```

Both code migrations preserved their TYPE_IDs. For a future migration,
refresh the live code outpoint. For a different deployment, set the
`VITE_PROCESS_CODE_*` values, `VITE_CID_CODE_HASH` and the appropriate State
script hash. When the code identities differ and no State is specified,
automatic discovery requires exactly one matching instance.

The market picker follows the State's order, starting with CKB / DOSOPEOPLE
for the default State. STT, BTTT, ABC and DOSOPEOPLE each use 8 decimals.
Switching markets clears the draft and reloads orders and balances for the
selected full token hash. With several custom pairs containing unknown
symbols, set `VITE_XUDT_TYPE_HASH` explicitly.

### Original instance

For example, output 0 of the [original State creation transaction](https://testnet.explorer.nervos.org/transaction/0xc4b362c3eadf318775b987eb25928a9c4657d161189cc88cf8fcf202e99a2bd7)
has no trading pairs. To inspect this instance, set the following in
`apps/web/.env.local`, restart Vite and open `/?source=testnet`.

```dotenv
VITE_PROCESS_TYPE_HASH=0xff9b128430e37c5fb8a7a05181b219b34d360681cd49071ff8a9a3ec076dbbed
```

This value is the hash of the State Cell's full TYPE_ID script. The creation
transaction hash, TYPE_ID args and deployed code's TYPE_ID each identify
something different. The page follows the State script across settlements
and links to its current live output.

The page checks every 15 seconds and distinguishes missing configuration,
an empty book and RPC failure. Live orders come from paginated CID lock
prefix searches, deduplicated by OutPoint. A changing indexer tip causes a
retry. The client trusts the node's committed transaction data and checks
residual parents back to the original block. Missing lineage excludes the
residual. A failed RPC refresh leaves previous data marked stale.

### CCC wallet and Sequencer

The page starts in observation mode. **Connect CCC wallet** uses the
[CCC React connector](https://docs.ckbccc.com/en/docs/packages/core-packages/connector-react)
on CKB testnet. A connected wallet takes precedence over `VITE_WATCH_ADDRESS`.
Only the pinned four-market deployment enables signing. Custom deployments
remain read-only.

Startup, wallet connection, pair changes, order reads, previews, signing,
broadcast and confirmation show the active step. Settlement history shows
the current round because the number of previous State transactions is
unknown until traversal finishes. Within one wallet and market, earlier
fills remain visible with a notice while a newer State is being checked.

On the pinned deployment the UI can show a read-only public book up to
five minutes old while fetching a fresh snapshot. The cache includes the
market list, fees, timeout, index height and public orders. The public
testnet endpoint uses session storage, scoped by State and market. Custom
RPC endpoints keep this data in memory only. Entries over 524,288 characters
are skipped. Private balances, ownership, cancellation routes and transaction
approvals never enter this cache. A cached price cannot automatically set
the initial limit. A failed refresh leaves cached quotes marked as such and
trading unavailable until a successful live read.

After verification and balance sync, the existing market is interactive.
**Open orders** and **Trade history** load independently in the background.
Each tab shows its own progress and retry action. Disconnecting clears the
account and order controls immediately, cancels outstanding reads and keeps
the public book on its usual 15-second refresh schedule. Reload the page to
resume a configured watch address.

The bell on the right keeps this tab's testnet order submissions and
cancellations, including failures, uncertain broadcasts and confirmations.
Notifications appear for five seconds. Transaction links remain in the log.
Wallet connections, previews, market refreshes and demo activity stay out of it.

Filter the browser console by `[Orderbook]` at the Info level to inspect
the transaction body and fee before signing, the broadcast result and
confirmation updates. Match entries by `txHash`. An indexed order or residual
reports the original placement height. Node responses also include the block
hash and transaction index when available. These logs contain public scripts
and transaction data. They exclude witnesses and wallet credentials.

**Open orders** shows the signed output as soon as the wallet returns a
broadcast receipt. The provisional row is scoped to that wallet and pair,
cannot be cancelled and never contributes to public depth. Hover or focus
its label to check confirmation status. The indexed output or its residual
replaces the provisional entry. Rejected transactions leave the list.
Pending rows use local submission time. Confirmed rows use the original
placement block's timestamp in local time, including after a partial fill.
Header lookups run in the background and retry missing times on refresh.

**Review swap** opens immediately using the latest market snapshot and
the occupied Cell capacity calculated for this wallet and pair. The page
fetches the network fee rate on entry and refreshes it every 30 seconds.
A rate older than 60 seconds must be refreshed before use. Only funding
and transaction-specific details are prepared in the preview. Spinners
mark the network fee and total until CCC builds the unsigned transaction.
Confirmation stays disabled while loading or after an error. Retry in
the preview or return to edit without signing.

1. Select the pair and direction. Selling CKB creates an ask. Selling the
   selected xUDT creates a bid. Enter a limit in tokens per CKB and review the
   amount, slippage, fee estimate and total required CKB. A 20-byte user lock
   occupies 280 CKB for an ask or 329 CKB for a bid. The ask also carries the
   CKB for sale. These amounts vary with lock size. Surplus capacity on a
   filled order goes to the Process. The xUDT trading fee can be waived when
   State capacity cannot fund its fee Cell.
2. Confirm in the wallet. The app rebuilds the transaction and checks the
   owner, inputs, outputs, fees and script dependencies against the preview.
   Follow the transaction link until committed. A placement confirmation
   means the order is on chain. Settlement is a separate transaction.
   If the response is lost, check the hash before attempting another order.
3. To test a match, use two funded testnet wallets and place opposite orders
   on the same pair at the same price with compatible amounts. Verify that
   the settlement spends the current State and both order OutPoints and
   recreates the State with the same TYPE_ID and data. Check the recipients
   and any residual order in the explorer.
4. To reclaim a live order, wait for the countdown in **Open orders**, then
   choose **Cancel**. The current Cell must be at least 25 blocks old, including
   after a partial fill. The wallet signs a CID `timeout_burn` that references
   the latest State as a dependency, returns the remaining Cell capacity and
   tokens, and pays a separate fee from a plain CKB Cell at the same address.
   An order spent during the wait can no longer be cancelled.

With the CID backend running on testnet, register the Process once using
the two TYPE_ID **args**. The daemon needs the xUDT code dependency listed
in the backend’s `examples/cid.testnet.toml`. Keep the registry API local.

```sh
curl -fsS -X POST http://127.0.0.1:9101/v1/processes \
  -H 'Content-Type: application/json' \
  -d '{"identity_type_id_args":"0x979a69d6528b0825c792308096a34b1b98aac2bb2281663f14efa947178dae32","code_type_id_args":"0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5"}'
curl -fsS http://127.0.0.1:9101/v1/processes/0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16
```

The web app uses published `@ckb-cid/intention-ccc` 0.1.2 for testnet Type
xUDT, State timeout support, and the unsigned builders `buildCompletedIntentionTx`
and `buildTimeoutReclaimTx`. Preview and submission share those builders so
validation happens before CCC signs.

Address balances exclude capacity held in typed Cells and active orders.
On the pinned deployment the wallet history follows committed State
transactions back to creation. It checks execution amounts against the
actual payments and uses block timestamps. Missing data or a payment
mismatch produces a retryable history error. Watch-only history, cumulative
fills for residual bids and market-wide last prices remain unavailable.

## Test and build

| Root command | Result |
|---|---|
| `pnpm test` | Run the web tests |
| `pnpm typecheck` | Check web TypeScript |
| `pnpm build` | Check types and build into `apps/web/dist/` |
| `pnpm preview` | Serve the production build locally |
| `pnpm check:web` | Run web tests and build |
| `pnpm check` | Run web checks and the default Rust policy tests |

For static hosting, serve `apps/web/dist/` over HTTP. Vite uses relative
asset URLs. Only the demo runs entirely offline. Testnet uses the configured
public JSON-RPC endpoint directly from the browser.

## Connecting a data source

[main.tsx](src/main.tsx) creates the initial adapter and passes it to
[App](src/App.tsx). The mock and testnet adapters implement
[OrderbookAdapter](src/adapters/OrderbookAdapter.ts).
The UI owns drafts and confirmation. [useOrderbook](src/hooks/useOrderbook.ts)
refreshes snapshots, aborts stale reads and tracks pending transactions.
The [market](src/domain/market.ts) and [quote](src/domain/quote.ts)
modules handle aggregation and fixed-point estimates.

### Market and history

- Return a consistent snapshot from `read(signal)`. An adapter covers one
  ordered pair. Its market ID combines the network, the State Cell's
  `TYPE_ID` script hash and the base and quote asset type hashes. Check
  that the State Cell lists the pair. The demo uses synthetic identifiers.
- Use `bigint` for amounts and prices. CKB and prices use 8 decimal places,
  as do all four default tokens. The demo and legacy Data1 markets use 18
  decimals for xUDT. Resolve the quote via [tokens.ts](src/domain/tokens.ts).
  `OrderCell.amount` holds the locked xUDT budget for a bid
  or the CKB above occupied capacity for an ask. `remaining` estimates the
  CKB size at the limit.
- Pass each live OutPoint to `buildBook` once. It groups all valid orders
  for the pair by side and price and computes cumulative depth. Select the
  wallet's orders from that same collection. The four-Intention matching
  batch limit applies only to the Process.
- A partial fill creates a new OutPoint and preserves the priority block.
  Leave `history` absent when a residual's origin is unknown. Track progress
  as spent input divided by original input, separately from gross CKB filled.
  A 10 xUDT bid at 1.25 that buys 8 CKB at 1.00 still has 2 xUDT left and
  shows 80% progress.
- Derive fills and last prices from confirmed settlements. Several fills can
  share a payment Cell. Record each spent order, payout OutPoint, fill index
  and cumulative progress at settlement. Use `account.historyStatus` to
  distinguish an empty history from loading or an indexing error.

### Preview, submit and cancel

`prepareOrder` checks a market-bound request and returns an estimated fill,
the placement debit, occupied capacity, network fee and maximum payment.
`account.maxPay` reserves enough CKB for capacity and the fee.
Keep previews read-only and abortable.

The [fixtures](src/data/mock.ts) reserve 336 CKB for a bid or 287 CKB for
an ask, in addition to the input. Each write costs 1,000 shannons. Derive
these amounts from the transaction in a live adapter. The trading fee is
separate. Use `createMockAdapter({ collectXudtFee: false })` to model a
State Cell with insufficient capacity for the xUDT fee Cell.

`prepareCancel` checks the wallet's current OutPoint and previews the
refund. The mock deducts the fee from the refund on `digest_incompatible`.
It uses `timeout_burn` when the current Cell reaches the timeout and the
wallet can pay a separate fee. Omit both cancellation methods or an
individual Cell's `cancelRoute` to disable cancellation.

`placeOrder` and `cancelOrder` revalidate requests and return receipts.
The mock commits immediately. For a pending or uncertain broadcast, return
the hash with status `pending` or `unknown`. The hook blocks further writes
and checks `getTransactionStatus` on refresh until the transaction commits
or is rejected. It never retries a write automatically. Use `subscribe` to
invalidate snapshots on new blocks or wallet changes.
