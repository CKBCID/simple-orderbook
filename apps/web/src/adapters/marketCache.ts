import { buildBook, outPointKey, type OrderCell, type Snapshot } from '../domain/market'
import { hash32 } from './ckb'
import { marketFor } from './orderbookCodec'
import { tokenFor } from '../domain/tokens'

const lifetime = 5 * 60_000
const maxSize = 512 * 1024
const memory = new Map<string, string>()

function uint(value: unknown, positive = false) {
  if (typeof value !== 'string' || !/^\d{1,39}$/.test(value)) throw new Error('Invalid amount')
  const n = BigInt(value)
  if (n >= 1n << 128n || (positive && !n)) throw new Error('Invalid amount')
  return n
}

function integer(value: unknown, max: number) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max)
    throw new Error('Invalid index')
  return value
}

function restoreCell(row: OrderCell): OrderCell {
  if (row.side !== 'ask' && row.side !== 'bid') throw new Error('Invalid side')
  return {
    outPoint: {
      txHash: hash32(row.outPoint.txHash),
      index: integer(row.outPoint.index, 0xffffffff),
    },
    side: row.side,
    price: uint(row.price, true),
    remaining: uint(row.remaining, true),
    amount: uint(row.amount, true),
    capacity: uint(row.capacity, true),
    orderTime: uint(row.orderTime),
    confirmationBlock: uint(row.confirmationBlock),
    residualSeq: uint(row.residualSeq),
    slippageBps: integer(row.slippageBps, 10000),
    mine: false,
  }
}

// This is a display-only projection. Never hydrate the adapter's live snapshot,
// wallet, balances, approvals or cancellation routes from browser storage.
export function marketCache(scope: string, process: string, quote?: string, persistent = true) {
  const storageKey = (pair?: string) =>
    'orderbook.market.v1.' + JSON.stringify([scope, process, pair ?? 'default'])
  const key = storageKey(quote)
  function save(snapshot: Snapshot) {
    try {
      const { book, market, markets, feePermille, tip } = snapshot
      const rows = [...book.asks, ...book.bids].flatMap((level) =>
        level.cells.map(
          ({
            outPoint,
            side,
            price,
            remaining,
            amount,
            capacity,
            orderTime,
            confirmationBlock,
            residualSeq,
            slippageBps,
          }) => ({
            outPoint,
            side,
            price,
            remaining,
            amount,
            capacity,
            orderTime,
            confirmationBlock,
            residualSeq,
            slippageBps,
          }),
        ),
      )
      const value = JSON.stringify(
        {
          savedAt: Date.now(),
          pair: market.quoteTypeHash,
          quotes: markets?.map((m) => m.quoteTypeHash),
          timeout: market.timeoutBlocks,
          feePermille,
          tip,
          rows,
        },
        (_, v) => (typeof v === 'bigint' ? v.toString() : v),
      )
      const canonical = storageKey(market.quoteTypeHash)
      const keys = markets?.[0]?.id === market.id ? [canonical, storageKey()] : [canonical]
      for (const entry of keys) {
        if (value.length > maxSize) {
          memory.delete(entry)
          if (persistent) sessionStorage.removeItem(entry)
          continue
        }
        memory.set(entry, value)
        if (persistent) sessionStorage.setItem(entry, value)
      }
    } catch {
      /* Storage restrictions must never fail a live read. */
    }
  }
  function load() {
    try {
      const value = memory.get(key) ?? (persistent && sessionStorage.getItem(key))
      if (!value || value.length > maxSize) return
      const { savedAt, pair, quotes, timeout, feePermille, tip, rows } = JSON.parse(value)
      const age = Date.now() - savedAt
      if (
        !Number.isSafeInteger(savedAt) ||
        age < 0 ||
        age > lifetime ||
        !Array.isArray(quotes) ||
        !Array.isArray(rows)
      )
        return
      if (
        pair !== (quote ?? quotes[0]) ||
        !quotes.includes(pair) ||
        new Set(quotes).size !== quotes.length
      )
        return
      if (!quotes.every((q) => tokenFor(hash32(q)).testnetType)) return
      const markets = quotes.map((q) => marketFor(process, q, uint(timeout)))
      const market = markets.find((m) => m.quoteTypeHash === pair)!
      const orders = rows.map(restoreCell)
      if (new Set(orders.map((row) => outPointKey(row.outPoint))).size !== orders.length) return
      const snapshot: Snapshot = {
        market,
        markets,
        tip: uint(tip),
        feePermille: integer(feePermille, 1000),
        network: 'CKB 测试网',
        readOnly: true,
        account: null,
        book: buildBook(orders, null, null),
      }
      return { savedAt, snapshot }
    } catch {
      return
    }
  }
  return { load, save }
}
