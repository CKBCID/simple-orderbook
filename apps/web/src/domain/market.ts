import { type Asset, type Balances, type Estimate, baseForQuote, priceText } from './quote'

// A market is a particular ordered pair on one deployment, not a pair of symbols.
export interface Market {
  id: string
  processTypeHash: string
  baseTypeHash: string
  quoteTypeHash: string
  timeoutBlocks: bigint
}

// All prices are xUDT per CKB scaled by 10^8. Sizes and fills are shannons.
export interface Liquidity {
  side: 'bid' | 'ask'
  price: bigint
  remaining: bigint
}

export interface OutPoint {
  txHash: string
  index: number
}

export type CancelRoute = 'digest_incompatible' | 'timeout_burn'

// Completion tracks the asset locked in the Intention. A better price can
// buy the entire quoted CKB size while leaving a live xUDT residual.
export interface OrderProgress {
  payAsset: Asset
  limitPrice: bigint
  originalInput: bigint
  spentInput: bigint
  remainingInput: bigint
  filledBase: bigint
}

export function orderProgress(data: Omit<OrderProgress, 'spentInput'>): OrderProgress {
  const spentInput = data.originalInput - data.remainingInput
  if (
    data.originalInput <= 0n ||
    data.remainingInput < 0n ||
    spentInput < 0n ||
    data.limitPrice <= 0n ||
    data.filledBase < 0n ||
    (data.payAsset === 'CKB' && spentInput !== data.filledBase)
  ) {
    throw new Error('Invalid order progress')
  }
  return { ...data, spentInput }
}

export function originalBase(p: OrderProgress, quoteDecimals?: number) {
  return p.payAsset === 'CKB'
    ? p.originalInput
    : baseForQuote(p.originalInput, p.limitPrice, false, quoteDecimals)
}

export function remainingBase(p: OrderProgress, quoteDecimals?: number) {
  return p.payAsset === 'CKB'
    ? p.remainingInput
    : baseForQuote(p.remainingInput, p.limitPrice, false, quoteDecimals)
}

export interface OrderCell extends Liquidity {
  outPoint: OutPoint
  originOutPoint?: OutPoint
  // Time of the original placement, not the creation of a residual output.
  placedAt?: string
  confirmationBlock: bigint
  orderTime: bigint
  residualSeq: bigint
  capacity: bigint
  // Spendable xUDT for a bid, free capacity in shannons for an ask.
  amount: bigint
  slippageBps: number
  mine: boolean
  cancelRoute?: CancelRoute
  blocksUntilCancel?: bigint
  // A residual by itself cannot reveal the original size or prior executions.
  history?: OrderProgress
}

// Local signed output only. A provisional Cell has no height or cancellation route.
export type PendingOrder = Omit<
  OrderCell,
  'confirmationBlock' | 'orderTime' | 'cancelRoute' | 'blocksUntilCancel'
> & {
  pendingStatus: 'pending' | 'unknown' | 'indexing'
  placedAt: string
}

export function outPointKey({ txHash, index }: OutPoint) {
  return txHash + ':' + index
}

export function priorityBlock(cell: OrderCell) {
  return cell.orderTime === 0n ? cell.confirmationBlock : cell.orderTime
}

export function orderHistory(cell: OrderCell | PendingOrder) {
  if (cell.residualSeq !== 0n) return cell.history
  return orderProgress({
    payAsset: cell.side === 'bid' ? 'xUDT' : 'CKB',
    limitPrice: cell.price,
    originalInput: cell.amount,
    remainingInput: cell.amount,
    filledBase: 0n,
  })
}

// One execution from settlement history. A single order can have multiple fills.
export interface Trade {
  orderOutPoint: OutPoint
  originOutPoint?: OutPoint
  // A settlement can aggregate multiple fills into one payment Cell.
  payoutOutPoint: OutPoint
  fillIndex: number
  block: bigint
  confirmedAt: string // ISO 8601, including the time zone
  side: Liquidity['side']
  price: bigint
  size: bigint
  quote: bigint // Gross xUDT amount
  fee: bigint // Deducted from the received asset
  // Cumulative fill at this settlement, independent of the current live Cell.
  history?: OrderProgress
}

export interface Account {
  address: string
  balances: Balances
  // Total CKB capacity in watched Cells, including capacity locked with xUDT.
  ckbCapacity?: bigint
  // Spendable after reserving enough CKB for a new Intention and network fee.
  maxPay: Balances
  // Occupied shannons for the fixed-width order Cell, keyed by the asset sold.
  orderCapacity?: Readonly<Record<Asset, bigint>>
  orders: readonly OrderCell[]
  pendingOrder?: PendingOrder
  pendingCancel?: { outPoint: OutPoint; status: 'pending' | 'unknown' | 'indexing' }
  ordersStatus?: 'loading' | 'ready' | 'error'
  trades: readonly Trade[]
  historyCached?: boolean
  historyStatus: 'loading' | 'ready' | 'error' | 'unavailable'
}

export interface Snapshot {
  stateOutPoint?: OutPoint
  readOnly?: boolean
  walletEnabled?: boolean
  tip?: bigint
  network: string
  market: Market
  markets?: readonly Market[]
  feePermille: number
  book: Book
  account: Account | null
}

// Ownership and timeout actions belong to a wallet, not the public depth.
export function disconnectedSnapshot(snapshot: Snapshot): Snapshot {
  const clear = (levels: Book['asks']) =>
    levels.map((level) => ({
      ...level,
      cells: level.cells.map((cell) => {
        if (!cell.mine) return cell
        const copy = { ...cell, mine: false }
        delete copy.cancelRoute
        delete copy.blocksUntilCancel
        return copy
      }),
    }))
  return {
    ...snapshot,
    readOnly: true,
    account: null,
    book: { ...snapshot.book, asks: clear(snapshot.book.asks), bids: clear(snapshot.book.bids) },
  }
}

// Only normalized values cross the write boundary, never a form or formatted amounts.
export interface OrderRequest {
  address: string
  marketId: string
  pay: Asset
  amount: bigint
  price: bigint
  slippageBps: number
  feePermille: number
}

export interface CancelRequest {
  address: string
  marketId: string
  outPoint: OutPoint
  route?: CancelRoute
}

export function orderRequest(
  snapshot: Snapshot,
  result: Estimate,
  slippageBps: number,
): OrderRequest {
  if (!snapshot.account || result.error) throw new Error('Invalid order preview')
  return {
    address: snapshot.account.address,
    marketId: snapshot.market.id,
    pay: result.pay,
    amount: result.gross[result.pay],
    price: result.price,
    slippageBps,
    feePermille: snapshot.feePermille,
  }
}

function levels<T extends Liquidity>(rows: readonly T[], side: Liquidity['side']) {
  const groups = new Map<bigint, T[]>()
  for (const row of rows) {
    if (row.side !== side || row.remaining <= 0n || row.price <= 0n) continue
    const group = groups.get(row.price)
    if (group) group.push(row)
    else groups.set(row.price, [row])
  }

  const direction = side === 'ask' ? 1 : -1
  let total = 0n
  return Array.from(groups)
    .sort(([a], [b]) => {
      if (a === b) return 0
      return a < b ? -direction : direction
    })
    .map(([price, cells]) => {
      const size = cells.reduce((sum, cell) => sum + cell.remaining, 0n)
      total += size
      return { price, size, total, cells }
    })
}

// The chart, imbalance and individual Cells all use the same full, best-first levels.
export function buildBook<T extends Liquidity>(
  rows: readonly T[],
  last: bigint | null,
  previous: bigint | null,
) {
  const asks = levels(rows, 'ask')
  const bids = levels(rows, 'bid')
  const askSize = asks.at(-1)?.total ?? 0n
  const bidSize = bids.at(-1)?.total ?? 0n
  const sum = askSize + bidSize
  const bidPercent = sum ? Number((100n * bidSize + sum / 2n) / sum) : null
  const spread = asks.length && bids.length ? asks[0].price - bids[0].price : null
  const trend =
    last === null || previous === null || last === previous
      ? 'flat'
      : last > previous
        ? 'up'
        : 'down'
  return {
    asks,
    bids,
    last,
    trend,
    spread,
    bidPercent,
    maxDepth: bidSize > askSize ? bidSize : askSize,
  }
}

export type Book = ReturnType<typeof buildBook<OrderCell>>

export function bestPrice(book: ReturnType<typeof buildBook>, pay: Asset) {
  const level = (pay === 'CKB' ? book.bids : book.asks)[0]
  return level ? priceText(level.price) : ''
}
