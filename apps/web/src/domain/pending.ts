import type { TxReceipt, TxStatus } from '../adapters/OrderbookAdapter'
import {
  outPointKey,
  type CancelRequest,
  type OrderRequest,
  type OutPoint,
  type PendingOrder,
  type Snapshot,
} from './market'
import { baseForQuote } from './quote'
import { tokenFor } from './tokens'

export interface Broadcast {
  request: OrderRequest | CancelRequest
  receipt: TxReceipt
  submittedAt: string
  pair: string
}

export function findOrderOutput(snapshot: Snapshot, receipt: TxReceipt) {
  const point = receipt.orderOutPoint
  if (!point) return
  const key = outPointKey(point)
  return snapshot.account?.orders.find(
    (cell) =>
      outPointKey(cell.outPoint) === key ||
      (cell.originOutPoint && outPointKey(cell.originOutPoint) === key),
  )
}

function liveBroadcast(snapshot: Snapshot, broadcast: Broadcast) {
  const { request, receipt } = broadcast
  return (
    request.address === snapshot.account?.address &&
    request.marketId === snapshot.market.id &&
    receipt.status !== 'committed' &&
    receipt.status !== 'rejected'
  )
}

// Never feed pending outputs to depth, funding, matching or cancellation.
export function pendingOrder(snapshot: Snapshot, broadcast: Broadcast): PendingOrder | undefined {
  const { request, receipt, submittedAt } = broadcast
  const { status, orderCapacity, orderOutPoint } = receipt
  if (
    !('pay' in request) ||
    !liveBroadcast(snapshot, broadcast) ||
    !orderOutPoint ||
    orderCapacity === undefined ||
    status === 'committed' ||
    status === 'rejected' ||
    findOrderOutput(snapshot, receipt)
  )
    return
  const { pay, amount, price, slippageBps } = request
  return {
    pendingStatus: status,
    placedAt: submittedAt,
    outPoint: orderOutPoint,
    capacity: orderCapacity,
    amount,
    price,
    slippageBps,
    mine: true,
    side: pay === 'CKB' ? 'ask' : 'bid',
    remaining:
      pay === 'CKB'
        ? amount
        : baseForQuote(amount, price, false, tokenFor(snapshot.market.quoteTypeHash).decimals),
    residualSeq: 0n,
  }
}

export function pendingCancel(
  snapshot: Snapshot,
  broadcast: Broadcast,
): { outPoint: OutPoint; status: Exclude<TxStatus, 'committed' | 'rejected'> } | undefined {
  const { request, receipt } = broadcast
  if ('pay' in request || !liveBroadcast(snapshot, broadcast)) return
  const live = snapshot.account?.orders.some(
    (cell) =>
      outPointKey(cell.outPoint) === outPointKey(request.outPoint) ||
      (cell.originOutPoint && outPointKey(cell.originOutPoint) === outPointKey(request.outPoint)),
  )
  if (!live || receipt.status === 'committed' || receipt.status === 'rejected') return
  return { outPoint: request.outPoint, status: receipt.status }
}
