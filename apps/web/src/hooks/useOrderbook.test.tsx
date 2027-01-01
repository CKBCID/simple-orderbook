import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createMockAdapter } from '../adapters/mock'
import type { OrderbookAdapter } from '../adapters/OrderbookAdapter'
import { testRoot } from '../testRoot'
import { useOrderbook } from './useOrderbook'

let root: ReturnType<typeof testRoot>
let market: ReturnType<typeof useOrderbook>
const notify = vi.fn()
function Probe({ adapter }: { adapter: OrderbookAdapter }) {
  market = useOrderbook(adapter, notify)
  return null
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const offline = new TypeError('Failed to fetch')
beforeEach(() => {
  vi.useFakeTimers()
  root = testRoot()
})
afterEach(() => {
  root.unmount()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('drops the old book on uncached switch failure and reloads the selected pair', async () => {
  const first = createMockAdapter()
  await root.render(<Probe adapter={first} />)
  const previous = market.snapshot!
  const next = { ...previous, market: { ...previous.market, id: 'B' } }
  const read = vi.fn().mockRejectedValue(offline)
  const second = { ...first, read }
  await root.render(<Probe adapter={second} />)
  expect(market.switching).toBe(true)
  expect(market.snapshot?.book).toBe(previous.book)
  await advance(1050)
  expect(market.switching).toBe(false)
  expect(market.snapshot).toBeNull()
  expect(market.failed).toBe(true)
  read.mockResolvedValue(next)
  await act(() => market.refresh())
  expect(market.snapshot?.market.id).toBe('B')
  expect(market.failed).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

it('bounds silent recovery, retains depth and resets on manual retry and success', async () => {
  const adapter = createMockAdapter()
  const read = vi.spyOn(adapter, 'read')
  let poll!: () => void
  adapter.subscribe = (invalidate) => {
    poll = invalidate
    return vi.fn()
  }
  await root.render(<Probe adapter={adapter} />)
  const previous = market.snapshot!
  read.mockClear().mockRejectedValue(offline)
  await act(async () => poll())
  await advance(1549)
  expect(read).toHaveBeenCalledTimes(2)
  await advance(60000)
  expect(read).toHaveBeenCalledTimes(6)
  expect(read.mock.calls.every(([, report]) => !report)).toBe(true)
  expect(market.snapshot?.book).toBe(previous.book)
  expect(market.failed).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  await act(async () => { void market.refresh() })
  await advance(1050)
  expect(vi.getTimerCount()).toBe(1)
  read.mockResolvedValueOnce(previous)
  await advance(1200)
  expect(market.failed).toBe(false)
  read.mockClear()
  await act(async () => poll())
  await advance(60000)
  expect(read).toHaveBeenCalledTimes(6)
})

it('cancels scheduled recovery on adapter replacement and unmount', async () => {
  const adapter = { ...createMockAdapter(), read: vi.fn().mockRejectedValue(offline) }
  await root.render(<Probe adapter={adapter} />)
  await advance(1050)
  expect(vi.getTimerCount()).toBe(1)
  await root.render(<Probe adapter={createMockAdapter()} />)
  expect(vi.getTimerCount()).toBe(0)
  await root.render(<Probe adapter={adapter} />)
  await advance(1050)
  expect(vi.getTimerCount()).toBe(1)
  root.unmount()
  expect(vi.getTimerCount()).toBe(0)
})
