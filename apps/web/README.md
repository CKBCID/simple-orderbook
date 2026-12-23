# Orderbook web demo

Explore a CKB / xUDT market, place a limit order and cancel it in the browser.
The [mock adapter](src/adapters/mock.ts) keeps balances, orders and receipts
in memory. Reloading restores the sample session. The demo uses seeded fills
and performs no matching, RPC calls, wallet signing or broadcasting.

[Watch the trading demo (MP4)](../../docs/orderbook-demo.mp4?raw=true) · [How Orderbook uses CID](../../README.md)

![Selecting a price, reviewing a swap and inspecting orders in the web demo](../../docs/orderbook-demo.gif)

## Run locally

Use Node.js 22.13+ and pnpm 10.15.1 from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the URL printed by Vite. The header lets you switch between English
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
asset URLs and bundles the fixtures. The web app runs without a backend,
API keys or a Rust build.

## Connecting a data source

[main.tsx](src/main.tsx) creates one adapter and passes it to
[App](src/App.tsx). To add live data, implement
[OrderbookAdapter](src/adapters/OrderbookAdapter.ts) and select it there.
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
  xUDT uses 18. `OrderCell.amount` holds the locked xUDT budget for a bid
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
