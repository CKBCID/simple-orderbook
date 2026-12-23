import { describe, expect, it } from 'vitest'
import {
  orderHistory,
  orderRequest,
  originalBase,
  outPointKey,
  priorityBlock,
  remainingBase,
  type Snapshot,
} from '../domain/market'
import { estimate, type Draft } from '../domain/quote'
import type { OrderbookAdapter } from './OrderbookAdapter'
import { createMockAdapter } from './mock'

const read = (adapter: OrderbookAdapter) => adapter.read(new AbortController().signal)

function preview(snapshot: Snapshot, changes: Partial<Draft> = {}) {
  const draft: Draft = {
    pay: 'xUDT',
    price: '0.998',
    input: { asset: 'CKB', value: '500' },
    slippageBps: 50,
    ...changes,
  }
  const result = estimate(draft, snapshot.account?.balances ?? null, snapshot.feePermille)
  return orderRequest(snapshot, result, draft.slippageBps)
}

describe('mock session through the adapter contract', () => {
  it('preflights a full bid without writes and tracks the exact output and refund', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const account = before.account!
    const bid = preview(before, { price: '1.0010' })
    expect(bid.marketId).toBe(before.market.id)
    const plan = await adapter.prepareOrder(bid)
    expect(plan.maxPay).toBe(account.balances.xUDT)
    expect(plan.debit.CKB).toBe(plan.occupiedCapacity + plan.networkFee)
    expect(plan.debit.xUDT).toBe(500500000000000000000n)
    expect(plan.result.net).toBe(49850000000n)
    expect(await read(adapter)).toEqual(before)

    const receipt = await adapter.placeOrder(plan.request)
    const live = await read(adapter)
    const cell = live.account!.orders[0]
    expect(receipt.status).toBe('committed')
    expect(receipt.block).toBe(cell.confirmationBlock)
    expect(receipt.orderOutPoint).toEqual(cell.outPoint)
    expect(cell.capacity).toBe(plan.occupiedCapacity)
    expect(await adapter.getTransactionStatus(receipt.txHash)).toBe('committed')
    expect(await createMockAdapter().getTransactionStatus(receipt.txHash)).toBe('unknown')

    const cancel = await adapter.prepareCancel!({
      address: account.address,
      marketId: bid.marketId,
      outPoint: cell.outPoint,
    })
    const cancelled = await adapter.cancelOrder!(cancel.request)
    expect(cancelled.txHash).not.toBe(receipt.txHash)
    expect(cancelled.orderOutPoint).toBeUndefined()
    const after = await read(adapter)
    expect(after.account!.balances).toEqual({
      CKB: account.balances.CKB - plan.networkFee - cancel.networkFee,
      xUDT: account.balances.xUDT,
    })
    expect(after.book).toEqual(before.book)
  })

  it('keeps xUDT payments above u64 and models a waived xUDT fee separately from the rate', async () => {
    const normal = createMockAdapter()
    const lean = createMockAdapter({ collectXudtFee: false })
    const request = preview(await read(normal), { pay: 'CKB', price: '1.0010' })
    const charged = await normal.prepareOrder(request)
    const waived = await lean.prepareOrder(request)
    expect(charged.result.net).toBe(498998500000000000000n)
    expect(charged.result.fee).toBe(1501500000000000000n)
    expect(charged.debit.CKB).toBe(request.amount + charged.occupiedCapacity + charged.networkFee)
    expect(waived.request.feePermille).toBe(3)
    expect(waived.result.feePermille).toBe(0)
    expect(waived.result.fee).toBe(0n)
    expect(waived.result.net).toBe(500500000000000000000n)
    expect((await lean.prepareOrder(preview(await read(lean)))).result.fee).toBe(150000000n)
  })

  it('revalidates simultaneous writes and rejects stale preflights without another debit', async () => {
    const adapter = createMockAdapter()
    const initial = await read(adapter)
    const order = preview(initial, { input: { asset: 'xUDT', value: '4000' } })
    const prepared = await adapter.prepareOrder(order)
    const results = await Promise.allSettled([
      adapter.placeOrder(prepared.request),
      adapter.placeOrder(prepared.request),
    ])
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    const after = await read(adapter)
    expect(after.tip).toBe(initial.tip! + 1n)
    expect(after.account!.balances.xUDT).toBe(0n)
  })

  it('aborts reads and both preflights without changing state', async () => {
    const adapter = createMockAdapter()
    const data = await read(adapter)
    const { address, orders } = data.account!
    const request = { address, marketId: data.market.id, outPoint: orders[0].outPoint }
    const signal = AbortSignal.abort()
    for (const operation of [
      () => adapter.prepareOrder(preview(data), signal),
      () => adapter.prepareCancel!(request, signal),
      () => adapter.getTransactionStatus(request.outPoint.txHash, signal),
    ])
      await expect(operation()).rejects.toMatchObject({ name: 'AbortError' })
    expect(await read(adapter)).toEqual(data)
  })

  it('normalizes settlement sizes and fees using each received asset', async () => {
    const { account } = await read(createMockAdapter())
    const [buy, sell] = account!.trades
    const residual = account!.orders[0]
    expect(buy).toMatchObject({
      payoutOutPoint: { txHash: residual.outPoint.txHash, index: 2 },
      fillIndex: 0,
      block: residual.confirmationBlock,
      side: 'bid',
      size: residual.history!.filledBase,
      quote: 1996n * 10n ** 17n,
      fee: 60000000n,
    })
    expect(buy.payoutOutPoint).not.toEqual(residual.outPoint)
    expect(buy.orderOutPoint).toEqual(residual.originOutPoint)
    expect(buy.history).toEqual(residual.history)
    expect(sell).toMatchObject({
      payoutOutPoint: { index: 1 },
      side: 'ask',
      size: 12050000000n,
      quote: 120741n * 10n ** 15n,
      fee: 362223n * 10n ** 12n,
    })
  })

  it('shares live cells between wallet and depth and identifies distinct outputs of one transaction', async () => {
    const { account, book } = await read(createMockAdapter())
    const visible = [...book.asks, ...book.bids].flatMap((level) => level.cells)
    const keys = visible.map((cell) => outPointKey(cell.outPoint))
    expect(new Set(keys).size).toBe(visible.length)
    for (const key of keys) expect(key).toMatch(/^0x[0-9a-f]{64}:\d+$/)
    expect(new Set(visible.map((cell) => cell.outPoint.txHash)).size).toBeLessThan(visible.length)
    for (const mine of account!.orders) {
      expect(visible.filter((cell) => cell === mine)).toHaveLength(1)
    }
    const level = book.bids.find((row) => row.price === 99800000n)!
    expect(level.cells.map((cell) => cell.remaining)).toEqual([30000000000n, 20000000000n])
    expect(level.cells.filter((cell) => cell.mine)).toHaveLength(1)
  })

  it('uses the first confirmation for priority and only reports known fill history', async () => {
    const { account } = await read(createMockAdapter())
    const [residual, original] = account!.orders
    expect(priorityBlock(original)).toBe(original.confirmationBlock)
    expect(priorityBlock(residual)).toBeLessThan(residual.confirmationBlock)
    expect(orderHistory(original)).toMatchObject({
      payAsset: 'CKB',
      originalInput: original.amount,
      remainingInput: original.amount,
      filledBase: 0n,
      spentInput: 0n,
    })
    const progress = orderHistory(residual)!
    expect(progress).toMatchObject({
      payAsset: 'xUDT',
      originalInput: 499n * 10n ** 18n,
      remainingInput: residual.amount,
      spentInput: 1996n * 10n ** 17n,
      filledBase: 20000000000n,
    })
    expect(originalBase(progress)).toBe(50000000000n)
    expect(remainingBase(progress)).toBe(residual.remaining)
    expect(orderHistory({ ...residual, history: undefined })).toBeUndefined()
    expect(residual.amount).toBe(2994n * 10n ** 17n)
    expect(original.capacity).toBeGreaterThan(original.amount)
  })

  it('includes every new Cell in depth, including bids beyond the fifth price', async () => {
    const adapter = createMockAdapter()
    const bid = preview(await read(adapter), { price: '0.98' })
    await adapter.placeOrder(bid)
    await adapter.placeOrder(bid)
    const { account, book } = await read(adapter)
    const [first, second] = account!.orders
    expect(outPointKey(first.outPoint)).not.toBe(outPointKey(second.outPoint))
    expect(first.amount).toBe(bid.amount)
    expect(book.bids).toHaveLength(6)
    expect(book.bids.at(-1)?.total).toBe(4250n * 10n ** 8n)
    expect(book.bids.find((level) => level.price === bid.price)?.cells).toEqual([first, second])
    expect(account!.orders).toHaveLength(4)
  })

  it('counts only unfilled account volume and reserves bids without crediting a fill', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const bid = preview(before)
    expect(bid.amount).toBe(499n * 10n ** 18n)
    await adapter.placeOrder(bid)
    const next = await read(adapter)
    expect(next.account?.orders[0]).toMatchObject({
      side: 'bid',
      price: 99800000n,
      remaining: 50000000000n,
      residualSeq: 0n,
      slippageBps: 50,
    })
    expect(next.account?.balances).toEqual({
      CKB: 240000000000n - 33600000000n - 1000n,
      xUDT: 3501n * 10n ** 18n,
    })
    expect(next.account?.trades).toEqual(before.account?.trades)
    expect(next.tip).toBe(before.tip! + 1n)
    expect(next.tip).toBe(next.account?.orders[0].confirmationBlock)
    expect(next.book.bids[1].size).toBe(100000000000n)
    expect(before.book.bids[1].size).toBe(50000000000n)
    expect(await read(createMockAdapter())).toEqual(before)
  })

  it('reserves the exact quote budget, including sub-shannon dust', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const bid = preview(before, {
      price: '1',
      input: { asset: 'xUDT', value: '1.000000000000000001' },
    })
    await adapter.placeOrder(bid)
    const next = await read(adapter)
    expect(next.account?.balances.xUDT).toBe(3999n * 10n ** 18n - 1n)
    expect(next.account?.orders[0].remaining).toBe(100000000n)
    expect(next.account?.orders[0].amount).toBe(bid.amount)
  })

  it('rechecks funds before accepting a second sell using the same balance', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const ask = preview(before, {
      pay: 'CKB',
      price: '1.001',
      input: { asset: 'CKB', value: '2400' },
    })
    await expect(adapter.prepareOrder(ask)).rejects.toThrow()
    await expect(adapter.placeOrder(ask)).rejects.toThrow()
    const max = { ...ask, amount: before.account!.maxPay.CKB }
    expect(max.amount).toBe(211299999000n)
    await adapter.placeOrder(max)
    await expect(adapter.placeOrder(max)).rejects.toThrow()
    await expect(adapter.placeOrder(preview(before))).rejects.toThrow()
    const after = await read(adapter)
    expect(after.account?.orders).toHaveLength(3)
    expect(after.book.asks[0].size).toBe(50000000000n + max.amount)
    expect(after.account?.balances.CKB).toBe(0n)
    expect(after.account?.maxPay).toEqual({ CKB: 0n, xUDT: 0n })
  })

  it('rejects invalid orders without changing balances or orders', async () => {
    const adapter = createMockAdapter()
    const initial = await read(adapter)
    const request = preview(initial)
    for (const changes of [
      { address: 'different' },
      { marketId: 'different' },
      { feePermille: 0 },
      { slippageBps: -1 },
      { amount: 0n },
      { price: 0n },
    ]) {
      await expect(adapter.prepareOrder({ ...request, ...changes })).rejects.toThrow()
      await expect(adapter.placeOrder({ ...request, ...changes })).rejects.toThrow()
    }
    expect(await read(adapter)).toEqual(initial)
    expect(() => preview({ ...initial, account: null })).toThrow()
  })

  it('cancels only the selected residual, refunds its remaining budget and preserves fills', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const { orders, balances, address } = before.account!
    const [bid, ask] = orders
    const marketId = before.market.id
    const request = { address, outPoint: bid.outPoint, marketId }
    const plan = await adapter.prepareCancel!(request)
    expect(plan.route).toBe('digest_incompatible')
    expect(plan.timeoutHeight).toBe(bid.confirmationBlock + before.market.timeoutBlocks)
    expect(plan.refund).toEqual({ CKB: bid.capacity - plan.networkFee, xUDT: bid.amount })
    expect(await read(adapter)).toEqual(before)
    const receipt = await adapter.cancelOrder!(plan.request)
    expect(await adapter.getTransactionStatus(receipt.txHash)).toBe('committed')
    const after = await read(adapter)
    expect(after.account?.orders).toEqual([ask])
    expect(after.account?.balances).toEqual({
      CKB: balances.CKB + plan.refund.CKB,
      xUDT: balances.xUDT + bid.amount,
    })
    expect(after.book.bids[1].size).toBe(before.book.bids[1].size - bid.remaining)
    expect(after.book.bids[1].cells).toHaveLength(1)
    expect(after.account?.trades).toEqual(before.account!.trades)
    expect(after.account?.trades[0].history).toEqual(bid.history)
    await expect(adapter.cancelOrder!(request)).rejects.toThrow()
    expect(await read(adapter)).toEqual(after)
    const mature = await adapter.prepareCancel!({ marketId, address, outPoint: ask.outPoint })
    expect(mature.route).toBe('timeout_burn')
    expect(mature.refund).toEqual({ CKB: ask.capacity, xUDT: 0n })
    await adapter.cancelOrder!(mature.request)
    const empty = await read(adapter)
    expect(empty.account?.orders).toHaveLength(0)
    expect(empty.account?.balances.CKB).toBe(
      after.account!.balances.CKB + ask.capacity - mature.networkFee,
    )
    expect(empty.account?.trades).toEqual(before.account!.trades)
  })

  it('does not cancel a public Cell or an order belonging to a different wallet', async () => {
    const adapter = createMockAdapter()
    const before = await read(adapter)
    const { orders, address } = before.account!
    const publicCell = before.book.bids[1].cells.find((cell) => !cell.mine)!
    const valid = { marketId: before.market.id, address, outPoint: orders[0].outPoint }
    for (const request of [
      { ...valid, outPoint: publicCell.outPoint },
      { ...valid, address: 'other' },
      { ...valid, marketId: 'other' },
      { ...valid, route: 'timeout_burn' as const },
      { ...valid, outPoint: { ...orders[0].outPoint, index: 999 } },
    ]) {
      await expect(adapter.prepareCancel!(request)).rejects.toThrow()
      await expect(adapter.cancelOrder!(request)).rejects.toThrow()
    }
    expect(await read(adapter)).toEqual(before)
  })

  it('honors an aborted read without invalidating the next read', async () => {
    const adapter = createMockAdapter()
    const controller = new AbortController()
    controller.abort()
    await expect(adapter.read(controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await read(adapter)).account?.orders).toHaveLength(2)
  })
})
