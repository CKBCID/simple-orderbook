import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { CancelPreview, OrderbookAdapter, TxReceipt } from '../adapters/OrderbookAdapter'
import {
  disconnectedSnapshot,
  priorityBlock,
  type OrderCell,
  type OrderRequest,
  type Snapshot,
  type Trade,
} from '../domain/market'
import type { Report, Stage } from '../domain/progress'
import type { Notify } from './useMessages'
import { logTransaction } from '../adapters/transactionLog'
import { findOrderOutput, pendingCancel, pendingOrder, type Broadcast } from '../domain/pending'
import { tokenFor } from '../domain/tokens'
import { abortedRead, transientReadError } from './readRetry'
import { waitForRetry } from '../waitForRetry'

interface Session {
  recoveries: number
  retryTimer?: number
  adapter: OrderbookAdapter
  read?: AbortController
}

// Key history by State, not by tip. A balance or order refresh cannot reset
// a completed history read, and new settlements change the State outpoint.
function useTradeHistory(adapter: OrderbookAdapter, current: Snapshot | null) {
  const [attempt, retry] = useState(0)
  const [rounds, setRounds] = useState(0)
  const [result, setResult] = useState<{
    adapter: OrderbookAdapter
    key: string
    trades: Trade[]
    status: 'ready' | 'error'
  }>()
  const state =
    current?.account && !current.readOnly && current.walletEnabled
      ? current.stateOutPoint
      : undefined
  const quote = current?.market.quoteTypeHash
  const hash = state?.txHash
  const index = state?.index
  const key = [hash, index, quote, attempt].join(':')
  useEffect(() => {
    if (!adapter.readHistory || !hash || index === undefined || !quote) {
      setResult(undefined)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    setRounds(0)
    adapter
      .readHistory({ txHash: hash, index }, quote, signal, (count) => {
        if (!signal.aborted) setRounds(count)
      })
      .then(
        (trades) => {
          if (!signal.aborted) setResult({ adapter, key, trades, status: 'ready' })
        },
        () => {
          if (!signal.aborted)
            setResult((last) => ({
              adapter,
              key,
              trades: last?.adapter === adapter ? last.trades : [],
              status: 'error',
            }))
        },
      )
    return () => controller.abort()
  }, [adapter, hash, index, quote, key])
  const retained = result?.adapter === adapter ? result : undefined
  const history = retained?.key === key ? retained : undefined
  return {
    snapshot:
      current?.account && state && adapter.readHistory
        ? {
            ...current,
            account: {
              ...current.account,
              trades: retained?.trades ?? [],
              historyCached: history?.status !== 'ready' && !!retained?.trades.length,
              historyStatus: history?.status ?? ('loading' as const),
            },
          }
        : current,
    rounds,
    retryHistory: () => retry((n) => n + 1),
  }
}

function useOrderTimes(adapter: OrderbookAdapter, orders?: readonly OrderCell[]) {
  const [result, setResult] = useState<{ adapter: OrderbookAdapter; times: Map<bigint, string> }>()
  useEffect(() => {
    if (!adapter.readOrderTimes || !orders?.length) return
    const controller = new AbortController()
    const heights = orders.filter((order) => !order.placedAt).map(priorityBlock)
    adapter.readOrderTimes(heights, controller.signal).then(
      (times) => {
        if (!controller.signal.aborted) setResult({ adapter, times })
      },
      () => {
        /* Retry optional metadata on the next poll. */
      },
    )
    return () => controller.abort()
  }, [adapter, orders])
  return useMemo(() => {
    if (result?.adapter !== adapter) return orders
    return orders?.map((order) =>
      order.placedAt ? order : { ...order, placedAt: result.times.get(priorityBlock(order)) },
    )
  }, [adapter, orders, result])
}

// A live output or its residual proves inclusion even when get_transaction
// lags. A fully filled order may already be spent by the indexed tip.
export async function resolveTransactionStatus(
  adapter: OrderbookAdapter,
  snapshot: Snapshot,
  receipt: TxReceipt,
  signal: AbortSignal,
) {
  const output = findOrderOutput(snapshot, receipt)
  if (!output) {
    return adapter
      .getTransactionStatus(receipt.txHash, signal, snapshot.tip)
      .catch(() => receipt.status)
  }
  if (adapter.mode === 'on-chain') {
    logTransaction('status', receipt.txHash, () => ({
      source: 'indexer',
      status: 'committed',
      blockNumber: priorityBlock(output).toString(),
      indexedTip: snapshot.tip?.toString(),
      orderOutPoint: receipt.orderOutPoint,
      liveOutPoint: output.outPoint,
    }))
  }
  return 'committed' as const
}

function report(notify: Notify, { request, receipt, pair }: Broadcast) {
  const placing = 'pay' in request
  const code =
    receipt.status === 'committed'
      ? placing
        ? 'placeCommitted'
        : 'cancelCommitted'
      : receipt.status === 'pending'
        ? placing
          ? 'placePending'
          : 'cancelPending'
        : receipt.status
  notify(code, pair, receipt.txHash)
}

export function useOrderbook(adapter: OrderbookAdapter, notify: Notify) {
  // Keep the market mounted during a wallet or pair switch. Only a successful
  // read by the new adapter makes its account and order actions available.
  const [loaded, setLoaded] = useState<{ adapter: OrderbookAdapter; snapshot: Snapshot }>()
  const latest = useEffectEvent(() => loaded)
  // Disconnect is local. Never mount a transient market-switch dialog, even
  // for the render before the layout effect replaces the stored snapshot.
  const detaching = !!loaded?.adapter.walletAddress && !adapter.walletAddress
  const cached = useMemo(() => adapter.cachedMarket?.(), [adapter])
  const fallback =
    !loaded ||
    (loaded.adapter !== adapter && loaded.adapter.walletAddress === adapter.walletAddress)
      ? cached
      : undefined
  const switching = !!loaded && loaded.adapter !== adapter && !detaching && !fallback
  const [readStage, setReadStage] = useState<Stage>()
  const {
    snapshot: current,
    retryHistory,
    rounds,
  } = useTradeHistory(adapter, loaded?.adapter === adapter ? loaded.snapshot : null)
  const orders = useOrderTimes(adapter, current?.account?.orders)
  const [readError, setReadError] = useState<Error>()
  // Outstanding broadcasts survive pair switches. Only their own wallet can poll them.
  const [broadcasts, setBroadcasts] = useState(() => new Map<string, Broadcast>())
  const outstanding = useRef(broadcasts)
  const track = useCallback(
    (broadcast: Broadcast) => {
      const next = new Map(outstanding.current)
      const { request, receipt } = broadcast
      if (receipt.status === 'committed' || receipt.status === 'rejected')
        next.delete(request.address)
      else next.set(request.address, broadcast)
      outstanding.current = next
      setBroadcasts(next)
      report(notify, broadcast)
    },
    [notify],
  )
  const broadcast = current?.account ? broadcasts.get(current.account.address) : undefined
  const snapshot = detaching
    ? disconnectedSnapshot(loaded.snapshot)
    : current?.account && orders
      ? {
          ...current,
          account: {
            ...current.account,
            orders,
            pendingOrder: broadcast && pendingOrder(current, broadcast),
            pendingCancel: broadcast && pendingCancel(current, broadcast),
          },
        }
      : (current ?? fallback?.snapshot ?? loaded?.snapshot ?? null)
  const writing = useRef(false)
  const session = useRef<Session | null>(null)

  const lastAdapter = useRef(adapter)

  const refresh = useCallback(
    async (cached?: Snapshot, ordersOnly = false, silent = false) => {
      const active = session.current
      if (!active || active.adapter !== adapter) return
      window.clearTimeout(active.retryTimer)
      active.read?.abort()
      const controller = new AbortController()
      active.read = controller
      const { signal } = controller
      const progress: Report | undefined = silent
        ? undefined
        : (stage) => {
            if (!signal.aborted) setReadStage(stage)
          }
      const attempts = silent ? 2 : 3
      try {
        for (let attempt = 0; attempt < attempts; attempt++) {
          try {
            if (cached && adapter.readWallet) {
              const initial = await adapter.readWallet(cached, signal, progress)
              if (signal.aborted) return
              active.recoveries = 0
              setLoaded({ adapter, snapshot: initial })
              setReadError(undefined)
              if (initial.account?.ordersStatus !== 'loading') return
              ordersOnly = true
            }
            const tracked = adapter.walletAddress && outstanding.current.get(adapter.walletAddress)
            const next = await adapter.read(signal, progress)
            if (signal.aborted) return
            active.recoveries = 0
            setLoaded({ adapter, snapshot: next })
            setReadError(undefined)
            if (tracked && next.account?.address === tracked.request.address) {
              const status = await resolveTransactionStatus(adapter, next, tracked.receipt, signal)
              if (!signal.aborted && status !== tracked.receipt.status) {
                track({ ...tracked, receipt: { ...tracked.receipt, status } })
              }
            }
            return
          } catch (error) {
            if (abortedRead(signal)) return
            if (attempt + 1 < attempts && transientReadError(error)) {
              await waitForRetry(350 * (attempt + 1), signal)
              continue
            }
            throw error
          }
        }
      } catch (error) {
        if (!abortedRead(signal)) {
          if (ordersOnly) {
            setLoaded((previous) => {
              if (previous?.adapter !== adapter || !previous.snapshot.account) return previous
              const { snapshot } = previous
              return {
                adapter,
                snapshot: {
                  ...snapshot,
                  account: { ...previous.snapshot.account, ordersStatus: 'error' },
                },
              }
            })
            return
          }
          // A balance failure must not restore the previous wallet or replace
          // a working public book with the initial network screen.
          if (cached) setLoaded({ adapter, snapshot: cached })
          else setLoaded((previous) => (previous?.adapter === adapter ? previous : undefined))
          setReadError(error instanceof Error ? error : new Error('Read failed'))
          if (transientReadError(error) && active.recoveries < 2) {
            const delay = 1200 * 2 ** active.recoveries
            active.recoveries++
            active.retryTimer = window.setTimeout(() => {
              if (session.current === active && !active.read) void refresh(undefined, false, silent)
            }, delay)
          }
        }
      } finally {
        if (active.read === controller) {
          active.read = undefined
          if (!signal.aborted && !silent) setReadStage(undefined)
        }
      }
    },
    [adapter, track],
  )

  useLayoutEffect(() => {
    const previous = latest()
    const detached = lastAdapter.current.walletAddress && !adapter.walletAddress
    lastAdapter.current = adapter
    const active: Session = { adapter, recoveries: 0 }
    session.current = active
    setReadStage(undefined)
    setReadError(undefined)
    const unsubscribe = adapter.subscribe?.(() => {
      // A slow paginated read must be allowed to finish between polling ticks.
      const displayed = latest()
      const silent =
        displayed?.adapter === adapter && displayed.snapshot.account?.ordersStatus !== 'loading'
      if (!active.read) void refresh(undefined, false, silent)
    })
    if (detached && previous) {
      // Keep public depth and its normal poll timer. No RPC on disconnect,
      // even if CCC was still syncing the initial balance.
      setLoaded({ adapter, snapshot: disconnectedSnapshot(previous.snapshot) })
    } else if (
      previous &&
      adapter.readWallet &&
      previous.adapter.walletAddress !== adapter.walletAddress
    ) {
      void refresh(disconnectedSnapshot(previous.snapshot))
    } else {
      void refresh()
    }
    return () => {
      session.current = null
      window.clearTimeout(active.retryTimer)
      active.read?.abort()
      unsubscribe?.()
    }
  }, [adapter, refresh])

  async function submit(request: Broadcast['request'], write: () => Promise<TxReceipt>) {
    const active = session.current
    if (
      switching ||
      !snapshot ||
      !active ||
      active.adapter !== adapter ||
      writing.current ||
      outstanding.current.has(request.address)
    ) {
      throw new Error('Cannot submit in this session')
    }
    writing.current = true
    const placing = 'pay' in request
    const pair = 'CKB / ' + tokenFor(snapshot.market.quoteTypeHash).symbol
    notify(placing ? 'place' : 'cancel', pair)
    try {
      let receipt: TxReceipt
      try {
        receipt = await write()
      } catch (error) {
        if (adapter.mode === 'on-chain') {
          logTransaction('submissionFailed', undefined, () => ({
            action: placing ? 'place' : 'cancel',
            pair,
          }))
        }
        notify(placing ? 'placeFailed' : 'cancelFailed', pair)
        throw error
      }
      track({ request, receipt, pair, submittedAt: new Date().toISOString() })
      if (receipt.status === 'rejected') throw new Error('Transaction rejected')
      // Render the signed output immediately. Refresh failure cannot undo acceptance.
      void refresh()
    } finally {
      writing.current = false
    }
  }

  const address = snapshot?.account?.address
  const marketId = snapshot?.market.id
  const prepareOrder = useCallback(
    (request: OrderRequest, signal: AbortSignal, progress?: Report) =>
      adapter.prepareOrder(request, signal, progress),
    [adapter],
  )
  const prepareCancel = useCallback(
    async (cell: OrderCell, signal: AbortSignal, progress?: Report) => {
      if (!address || !marketId || !adapter.prepareCancel || !cell.cancelRoute) {
        throw new Error('Cancellation unavailable')
      }
      return adapter.prepareCancel(
        { address, marketId, outPoint: cell.outPoint, route: cell.cancelRoute },
        signal,
        progress,
      )
    },
    [adapter, address, marketId],
  )
  const canCancel = adapter.prepareCancel && adapter.cancelOrder
  return {
    snapshot,
    switching,
    cachedAt: fallback?.savedAt,
    readStage,
    rounds,
    failed: !!readError,
    readError,
    unresolved: !!broadcast,
    confirmation: broadcast?.receipt.status,
    refresh: () => {
      if (session.current?.adapter === adapter) session.current.recoveries = 0
      return refresh()
    },
    retryRecords(view: 'orders' | 'history') {
      if (view === 'history') return retryHistory()
      if (!current?.account) return
      setLoaded({
        adapter,
        snapshot: { ...current, account: { ...current.account, ordersStatus: 'loading' } },
      })
      void refresh(undefined, true)
    },
    prepareOrder,
    placeOrder: (request: OrderRequest, progress?: Report) =>
      submit(request, () => adapter.placeOrder(request, progress)),
    prepareCancel: canCancel ? prepareCancel : undefined,
    cancelOrder: canCancel
      ? (preview: CancelPreview, progress?: Report) =>
          submit(preview.request, () => adapter.cancelOrder!(preview.request, progress))
      : undefined,
  }
}
