import { useCallback, useEffect, useState } from 'react'
import type { OrderbookAdapter } from '../adapters/OrderbookAdapter'

export const messages = {
  place: ['info', '正在提交挂单', 'Submitting order'],
  cancel: ['info', '正在提交撤单', 'Submitting cancellation'],
  placePending: ['info', '挂单已提交，等待链上确认', 'Order submitted. Awaiting confirmation.'],
  cancelPending: [
    'info',
    '撤单已提交，等待链上确认',
    'Cancellation submitted. Awaiting confirmation.',
  ],
  placeCommitted: ['success', '挂单交易已确认', 'Order confirmed'],
  cancelCommitted: ['success', '撤单交易已确认', 'Cancellation confirmed'],
  placeFailed: ['error', '挂单未完成，请重新预览', 'Order not submitted. Review again.'],
  cancelFailed: [
    'error',
    '撤单未完成，请核对委托状态',
    'Cancellation failed. Check the order status.',
  ],
  unknown: ['warning', '广播结果待核实，请勿重复提交', 'Broadcast uncertain. Do not resubmit.'],
  indexing: ['info', '交易已上链，正在同步委托', 'Confirmed. Syncing orders.'],
  rejected: ['error', '交易已被拒绝', 'Transaction rejected'],
} as const

type Code = keyof typeof messages
export type Notice = { code: Code; time: number; pair?: string; hash?: string }
export type Notify = (code: Code, pair?: string, hash?: string) => void

export function readLog(key: string): Notice[] {
  try {
    const data: unknown = JSON.parse(sessionStorage.getItem(key) ?? '[]')
    if (Array.isArray(data))
      return data.filter(
        (item) =>
          item &&
          typeof item.code === 'string' &&
          Object.hasOwn(messages, item.code) &&
          Number.isFinite(new Date(item.time).getTime()) &&
          typeof item.time === 'number' &&
          (item.pair === undefined || typeof item.pair === 'string') &&
          (item.hash === undefined || typeof item.hash === 'string'),
      )
  } catch {
    // Storage is optional in private or restricted tabs.
  }
  return []
}

const key = 'orderbook.messages.on-chain'

export function useMessages(mode: OrderbookAdapter['mode']) {
  const [items, setItems] = useState(() => (mode === 'on-chain' ? readLog(key) : []))
  const [seen, setSeen] = useState(items.length)
  const [toast, setToast] = useState<Notice>()
  const [open, setOpen] = useState(false)
  const notify = useCallback<Notify>(
    (code, pair, hash) => {
      if (mode !== 'on-chain') return
      const next = { code, pair, hash, time: Date.now() }
      setItems((previous) => [next, ...previous])
      setToast(next)
    },
    [mode],
  )
  useEffect(() => {
    if (mode !== 'on-chain') return
    try {
      sessionStorage.setItem(key, JSON.stringify(items))
    } catch {
      // Retain the full log in memory if storage is unavailable or full.
    }
  }, [mode, items])
  useEffect(() => {
    if (open) {
      setSeen(items.length)
      setToast(undefined)
    }
  }, [open, items])

  return {
    items,
    unread: items.length - seen,
    toast: open ? undefined : toast,
    dismiss: () => setToast(undefined),
    setOpen,
    notify,
    mode,
  }
}
