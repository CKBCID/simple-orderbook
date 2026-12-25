import { afterEach, expect, it, vi } from 'vitest'
import { marketCache } from './marketCache'
import { createMockAdapter } from './mock'
import { marketFor } from './orderbookCodec'
import { deployment } from './testnet'

const state = deployment.stateTypeHash
const quote = '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4'
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('persists public market data only, bounds its age and rejects unrelated keys', async () => {
  const data = await createMockAdapter().read(new AbortController().signal)
  data.market = marketFor(state, quote, 25n)
  data.markets = [data.market]
  const setItem = vi.fn()
  vi.stubGlobal('sessionStorage', { setItem })
  const cache = marketCache('test', state, quote)
  cache.save(data)
  const value = setItem.mock.calls[0][1]
  expect(value).not.toContain(data.account!.address)
  expect(value).not.toMatch(/mine|balances|cancelRoute|history|wallet|pendingOrder/)
  const stored = cache.load()
  expect(stored?.snapshot.book.bidPercent).toBe(data.book.bidPercent)
  expect(stored?.snapshot.market).toEqual(data.market)
  expect(stored?.snapshot.account).toBeNull()
  expect(stored?.snapshot.walletEnabled).toBeUndefined()
  expect(marketCache('test', state, 'different').load()).toBeUndefined()
  vi.useFakeTimers()
  vi.setSystemTime(stored!.savedAt + 300001)
  expect(cache.load()).toBeUndefined()
})

it('ignores corrupt or inaccessible cache data', () => {
  const getItem = vi
    .fn()
    .mockReturnValueOnce('broken')
    .mockReturnValueOnce(
      JSON.stringify({
        savedAt: Date.now(),
        pair: quote,
        quotes: [quote],
        timeout: '25',
        tip: '30',
        feePermille: 3,
        rows: [{}],
      }),
    )
    .mockImplementation(() => {
      throw new Error('blocked')
    })
  vi.stubGlobal('sessionStorage', { getItem })
  const cache = marketCache('other', state, quote)
  for (let i = 0; i < 3; i++) expect(cache.load()).toBeUndefined()
})
