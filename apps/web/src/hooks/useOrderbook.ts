import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  CancelPreview,
  OrderbookAdapter,
  TxReceipt,
  TxStatus,
} from '../adapters/OrderbookAdapter'
import type { OrderCell, OrderRequest, Snapshot } from '../domain/market'

interface Session {
  adapter: OrderbookAdapter
  read?: AbortController
  writing: boolean
  pendingHash?: string
}

export function useOrderbook(adapter: OrderbookAdapter) {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [txStatus, setTxStatus] = useState<TxStatus>()
  const session = useRef<Session | null>(null)

  const refresh = useCallback(async () => {
    const active = session.current
    if (!active || active.adapter !== adapter) return
    active.read?.abort()
    const controller = new AbortController()
    active.read = controller
    const { signal } = controller
    try {
      // Check an uncertain broadcast before reading its effects. Never resend it.
      if (active.pendingHash) {
        const status = await adapter.getTransactionStatus(active.pendingHash, signal)
        if (signal.aborted) return
        setTxStatus(status)
        if (status === 'committed' || status === 'rejected') active.pendingHash = undefined
      } else {
        setTxStatus((last) => (last === 'rejected' ? undefined : last))
      }
      const next = await adapter.read(signal)
      if (!signal.aborted) {
        setSnapshot(next)
        setFailed(false)
      }
    } catch {
      if (!signal.aborted) setFailed(true)
    }
  }, [adapter])

  useEffect(() => {
    const active: Session = { adapter, writing: false }
    session.current = active
    setSnapshot(null)
    setFailed(false)
    setTxStatus(undefined)
    const unsubscribe = adapter.subscribe?.(refresh)
    void refresh()
    return () => {
      session.current = null
      active.read?.abort()
      unsubscribe?.()
    }
  }, [adapter, refresh])

  async function submit(write: () => Promise<TxReceipt>) {
    const active = session.current
    if (!active || active.adapter !== adapter || active.writing || active.pendingHash) {
      throw new Error('Cannot submit in this session')
    }
    active.writing = true
    try {
      const receipt = await write()
      if (session.current !== active) return
      setTxStatus(receipt.status)
      if (receipt.status === 'rejected') throw new Error('Transaction rejected')
      if (receipt.status !== 'committed') active.pendingHash = receipt.txHash
      // A read failure after acceptance must never look like a failed submission.
      await refresh()
    } finally {
      active.writing = false
    }
  }

  const address = snapshot?.account?.address
  const marketId = snapshot?.market.id
  const prepareCancel = useCallback(
    async (cell: OrderCell, signal: AbortSignal) => {
      if (!address || !marketId || !adapter.prepareCancel || !cell.cancelRoute) {
        throw new Error('Cancellation unavailable')
      }
      return adapter.prepareCancel(
        { address, marketId, outPoint: cell.outPoint, route: cell.cancelRoute },
        signal,
      )
    },
    [adapter, address, marketId],
  )
  const canCancel = adapter.prepareCancel && adapter.cancelOrder
  return {
    snapshot,
    failed,
    txStatus,
    refresh,
    prepareOrder: (request: OrderRequest, signal: AbortSignal) =>
      adapter.prepareOrder(request, signal),
    placeOrder: (request: OrderRequest) => submit(() => adapter.placeOrder(request)),
    prepareCancel: canCancel ? prepareCancel : undefined,
    cancelOrder: canCancel
      ? (preview: CancelPreview) => submit(() => adapter.cancelOrder!(preview.request))
      : undefined,
  }
}
