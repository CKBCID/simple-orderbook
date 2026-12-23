import type { CancelRequest, CancelRoute, OrderRequest, OutPoint, Snapshot } from '../domain/market'
import type { Balances, Estimate } from '../domain/quote'

export interface OrderPreview {
  request: OrderRequest
  // The fill is estimated at the limit. The debit is for placing the order now.
  result: Estimate
  maxPay: bigint
  occupiedCapacity: bigint
  networkFee: bigint
  debit: Balances
}

export interface CancelPreview {
  request: CancelRequest
  route: CancelRoute
  // Assets returned in the refund Cell. Only timeout_burn pays the fee separately.
  refund: Balances
  networkFee: bigint
  // Confirmation of the current Cell + timeout, not the original order's priority.
  timeoutHeight: bigint
}

export type TxStatus = 'pending' | 'committed' | 'rejected' | 'unknown'

export interface TxReceipt {
  txHash: string
  status: TxStatus
  orderOutPoint?: OutPoint
  block?: bigint
}

export interface OrderbookAdapter {
  readonly mode: 'mock' | 'on-chain'
  readonly exampleSize?: bigint
  read(signal: AbortSignal): Promise<Snapshot>
  subscribe?(invalidate: () => void): () => void

  // Preflights are read-only. A write must recheck the request against fresh state.
  prepareOrder(order: OrderRequest, signal?: AbortSignal): Promise<OrderPreview>
  placeOrder(order: OrderRequest): Promise<TxReceipt>
  prepareCancel?(order: CancelRequest, signal?: AbortSignal): Promise<CancelPreview>
  cancelOrder?(order: CancelRequest): Promise<TxReceipt>

  // An ambiguous broadcast returns its hash with status 'unknown'. Never replay it.
  getTransactionStatus(txHash: string, signal?: AbortSignal): Promise<TxStatus>
}
