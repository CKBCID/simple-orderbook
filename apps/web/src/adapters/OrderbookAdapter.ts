import type {
  CancelRequest,
  CancelRoute,
  Market,
  OrderRequest,
  OutPoint,
  Snapshot,
  Trade,
} from '../domain/market'
import type { Report } from '../domain/progress'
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

export type TxStatus = 'pending' | 'indexing' | 'committed' | 'rejected' | 'unknown'

export interface TxReceipt {
  txHash: string
  status: TxStatus
  orderOutPoint?: OutPoint
  orderCapacity?: bigint
  block?: bigint
}

export interface OrderbookAdapter {
  readonly mode: 'mock' | 'on-chain'
  readonly exampleSize?: bigint
  readonly deploymentTxHash?: string
  readonly deploymentIndex?: number
  readonly walletAddress?: string
  // The quick read reuses public depth while the full, coherent read runs.
  cachedMarket?(): { snapshot: Snapshot; savedAt: number } | undefined
  readWallet?(market: Snapshot, signal: AbortSignal, report?: Report): Promise<Snapshot>
  readOrderTimes?(heights: readonly bigint[], signal: AbortSignal): Promise<Map<bigint, string>>
  readHistory?(
    state: OutPoint,
    quote: string,
    signal: AbortSignal,
    progress?: (rounds: number) => void,
  ): Promise<Trade[]>
  read(signal: AbortSignal, report?: Report): Promise<Snapshot>
  forMarket?(market: Market): OrderbookAdapter
  subscribe?(invalidate: () => void): () => void

  // Preflights are read-only. A write must recheck the request against fresh state.
  prepareOrder(order: OrderRequest, signal?: AbortSignal, report?: Report): Promise<OrderPreview>
  placeOrder(order: OrderRequest, report?: Report): Promise<TxReceipt>
  prepareCancel?(
    order: CancelRequest,
    signal?: AbortSignal,
    report?: Report,
  ): Promise<CancelPreview>
  cancelOrder?(order: CancelRequest, report?: Report): Promise<TxReceipt>

  // An ambiguous broadcast returns its hash with status 'unknown'. Never replay it.
  getTransactionStatus(txHash: string, signal?: AbortSignal, indexedTip?: bigint): Promise<TxStatus>
}
