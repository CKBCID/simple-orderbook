import { mockCells, mockMarket, mockTrades } from '../data/mock'
import {
  buildBook,
  orderProgress,
  outPointKey,
  type CancelRequest,
  type CancelRoute,
  type Market,
  type OrderCell,
  type OrderRequest,
  type Trade,
} from '../domain/market'
import {
  baseForQuote,
  decimals,
  estimate,
  formatUnits,
  parseUnits,
  PRICE_DECIMALS,
  priceText,
  type Balances,
} from '../domain/quote'
import type { CancelPreview, OrderbookAdapter, OrderPreview, TxReceipt } from './OrderbookAdapter'

function units(value: string, places: number) {
  const amount = parseUnits(value, places)
  if (amount === null) throw new Error('Invalid mock amount: ' + value)
  return amount
}

const ckb = (value: string) => units(value, decimals.CKB)
const price = (value: string) => units(value, PRICE_DECIMALS)
const { networkId, processTypeHash, baseTypeHash, quoteTypeHash } = mockMarket
const market: Market = {
  id: [networkId, processTypeHash, baseTypeHash, quoteTypeHash].join(':'),
  processTypeHash,
  baseTypeHash,
  quoteTypeHash,
  timeoutBlocks: BigInt(mockMarket.timeoutBlocks),
}
const networkFee = ckb(mockMarket.networkFee)
const occupied = { bid: ckb(mockMarket.occupied.bid), ask: ckb(mockMarket.occupied.ask) }

function progress(side: OrderCell['side'], history: (typeof mockTrades)[number]['history']) {
  const payAsset = side === 'ask' ? 'CKB' : 'xUDT'
  return orderProgress({
    payAsset,
    limitPrice: price(history.limitPrice),
    originalInput: units(history.originalInput, decimals[payAsset]),
    remainingInput: units(history.remainingInput, decimals[payAsset]),
    filledBase: ckb(history.filledBase),
  })
}

function normalize(row: (typeof mockCells)[number]): OrderCell {
  const { side, residual, txHash, index, slippageBps } = row
  const amount = units(row.amount, side === 'ask' ? decimals.CKB : decimals.xUDT)
  const limit = price(row.price)
  const outPoint = { txHash, index }
  return {
    outPoint,
    originOutPoint: residual ? residual.history.orderOutPoint : outPoint,
    placedAt: row.placedAt,
    confirmationBlock: BigInt(row.block),
    orderTime: BigInt(residual?.orderTime ?? 0),
    residualSeq: BigInt(residual?.sequence ?? 0),
    capacity: occupied[side] + (side === 'ask' ? amount : 0n),
    mine: row.mine ?? false,
    side,
    price: limit,
    slippageBps,
    amount,
    remaining: side === 'ask' ? amount : baseForQuote(amount, limit),
    history: residual && progress(side, residual.history),
  }
}

function normalizeTrade({ txHash, payoutIndex, ...row }: (typeof mockTrades)[number]): Trade {
  return {
    ...row,
    orderOutPoint: row.history.orderOutPoint,
    originOutPoint: row.history.orderOutPoint,
    payoutOutPoint: { txHash, index: payoutIndex },
    history: progress(row.side, row.history),
    block: BigInt(row.block),
    price: price(row.price),
    size: ckb(row.size),
    quote: units(row.quote, decimals.xUDT),
    fee: units(row.fee, row.side === 'bid' ? decimals.CKB : decimals.xUDT),
  }
}

function maxPay(balances: Balances): Balances {
  const free = balances.CKB - networkFee
  return {
    CKB: free > occupied.ask ? free - occupied.ask : 0n,
    xUDT: free >= occupied.bid ? balances.xUDT : 0n,
  }
}

// The fixture represents one funded market. No RPC, signing or matching takes place.
export function createMockAdapter({ collectXudtFee = true } = {}): OrderbookAdapter {
  const { address, available, network, feePermille } = mockMarket
  let balances = { CKB: ckb(available.CKB), xUDT: units(available.xUDT, decimals.xUDT) }
  let cells = mockCells.map(normalize)
  const trades = mockTrades.map(normalizeTrade)
  let tip = BigInt(mockMarket.tip)
  const committed = new Set([
    ...cells.map((cell) => cell.outPoint.txHash),
    ...trades.map((trade) => trade.payoutOutPoint.txHash),
  ])

  function checkContext(request: OrderRequest | CancelRequest) {
    if (request.marketId !== market.id || request.address !== address) {
      throw new Error('Market or account changed')
    }
  }

  function previewOrder(request: OrderRequest): OrderPreview {
    checkContext(request)
    const { pay, amount, slippageBps } = request
    if (request.feePermille !== feePermille) throw new Error('Fee changed')
    if (pay !== 'CKB' && pay !== 'xUDT') throw new Error('Unsupported payment asset')
    if (request.price <= 0n || amount <= 0n) throw new Error('Invalid price or amount')
    if (!Number.isInteger(slippageBps) || slippageBps < 0 || slippageBps > 10000) {
      throw new Error('Invalid slippage')
    }
    const limits = maxPay(balances)
    const result = estimate(
      {
        pay,
        price: priceText(request.price),
        slippageBps,
        input: { asset: pay, value: formatUnits(amount, decimals[pay]) },
      },
      limits,
      pay === 'CKB' && !collectXudtFee ? 0 : feePermille,
    )
    if (result.error) throw new Error(result.error)
    const occupiedCapacity = pay === 'CKB' ? occupied.ask : occupied.bid
    return {
      request: { ...request },
      result,
      maxPay: limits[pay],
      occupiedCapacity,
      networkFee,
      debit: {
        CKB: occupiedCapacity + networkFee + (pay === 'CKB' ? amount : 0n),
        xUDT: pay === 'xUDT' ? amount : 0n,
      },
    }
  }

  // Model both CID refund paths. A fresh order can refund from its own capacity.
  function routeFor(cell: OrderCell): CancelRoute | undefined {
    if (!cell.mine) return
    if (tip >= cell.confirmationBlock + market.timeoutBlocks && balances.CKB >= networkFee) {
      return 'timeout_burn'
    }
    return 'digest_incompatible'
  }

  function previewCancel(request: CancelRequest): CancelPreview {
    checkContext(request)
    const key = outPointKey(request.outPoint)
    const cell = cells.find((row) => row.mine && outPointKey(row.outPoint) === key)
    if (!cell) throw new Error('Order is no longer available')
    const route = routeFor(cell)
    if (!route || (request.route && request.route !== route)) throw new Error('Refund path changed')
    return {
      request: { address, marketId: market.id, outPoint: { ...cell.outPoint }, route },
      route,
      networkFee,
      timeoutHeight: cell.confirmationBlock + market.timeoutBlocks,
      refund: {
        CKB: cell.capacity - (route === 'digest_incompatible' ? networkFee : 0n),
        xUDT: cell.side === 'bid' ? cell.amount : 0n,
      },
    }
  }

  // Commit in one synchronous step. Even simultaneous writes see the previous debit.
  function commit(): TxReceipt {
    tip += 1n
    const txHash = '0x' + tip.toString(16).padStart(64, '0')
    committed.add(txHash)
    return { txHash, block: tip, status: 'committed' }
  }

  return {
    mode: 'mock',
    exampleSize: ckb(mockMarket.exampleSize),
    async read(signal) {
      signal.throwIfAborted()
      const live = cells.map((cell) => ({ ...cell, cancelRoute: routeFor(cell) }))
      // Preserve the shared book/account Cell references, but isolate the session.
      return structuredClone({
        network,
        market,
        tip,
        feePermille,
        account: {
          address,
          balances,
          maxPay: maxPay(balances),
          orders: live.filter((cell) => cell.mine),
          trades,
          historyStatus: 'ready' as const,
        },
        book: buildBook(live, price(mockMarket.last), price(mockMarket.previous)),
      })
    },
    async prepareOrder(request, signal) {
      signal?.throwIfAborted()
      return previewOrder(request)
    },
    async placeOrder(request) {
      const { result, debit, occupiedCapacity } = previewOrder(request)
      const { pay, amount, slippageBps } = request
      const receipt = commit()
      const outPoint = { txHash: receipt.txHash, index: 0 }
      balances = { CKB: balances.CKB - debit.CKB, xUDT: balances.xUDT - debit.xUDT }
      cells.unshift({
        outPoint,
        originOutPoint: outPoint,
        placedAt: new Date().toISOString(),
        confirmationBlock: tip,
        orderTime: 0n,
        residualSeq: 0n,
        capacity: occupiedCapacity + (pay === 'CKB' ? amount : 0n),
        mine: true,
        side: pay === 'CKB' ? 'ask' : 'bid',
        price: result.price,
        amount,
        remaining: result.gross.CKB,
        slippageBps,
      })
      return { ...receipt, orderOutPoint: { ...outPoint } }
    },
    async prepareCancel(request, signal) {
      signal?.throwIfAborted()
      return previewCancel(request)
    },
    async cancelOrder(request) {
      const { refund, route } = previewCancel(request)
      const key = outPointKey(request.outPoint)
      balances = {
        CKB: balances.CKB + refund.CKB - (route === 'timeout_burn' ? networkFee : 0n),
        xUDT: balances.xUDT + refund.xUDT,
      }
      cells = cells.filter((row) => outPointKey(row.outPoint) !== key)
      return commit()
    },
    async getTransactionStatus(txHash, signal) {
      signal?.throwIfAborted()
      return committed.has(txHash) ? 'committed' : 'unknown'
    },
  }
}
