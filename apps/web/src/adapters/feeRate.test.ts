import { afterEach, expect, it, vi } from 'vitest'
import { createFeeRateCache } from './feeRate'
afterEach(() => {
  vi.useRealTimers()
})

it('preloads a rate, shares the in-flight request and stops polling when the page closes', async () => {
  vi.useFakeTimers()
  const getFeeRate = vi.fn().mockResolvedValueOnce(1000n).mockResolvedValue(2000n)
  const rates = createFeeRateCache({ getFeeRate })
  const stop = rates.start()
  expect(getFeeRate).toHaveBeenCalledOnce()
  expect(await Promise.all([rates.get(), rates.get()])).toEqual([1000n, 1000n])
  expect(getFeeRate).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(30000)
  expect(await rates.get()).toBe(2000n)
  stop()
  await vi.advanceTimersByTimeAsync(60000)
  expect(getFeeRate).toHaveBeenCalledTimes(2)
})

it('tolerates a missed poll, expires stale rates and allows a retry', async () => {
  vi.useFakeTimers()
  const getFeeRate = vi.fn().mockResolvedValueOnce(1000n).mockRejectedValue(new Error('offline'))
  const rates = createFeeRateCache({ getFeeRate })
  const stop = rates.start()
  expect(await rates.get()).toBe(1000n)
  await vi.advanceTimersByTimeAsync(30000)
  expect(await rates.get()).toBe(1000n)
  stop()
  await vi.advanceTimersByTimeAsync(30000)
  await expect(rates.get()).rejects.toThrow('offline')
  getFeeRate.mockResolvedValueOnce(3000n)
  expect(await rates.get()).toBe(3000n)
})
