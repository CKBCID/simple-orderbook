import { describe, expect, it } from 'vitest'
import { bestPrice, buildBook, type Liquidity } from './market'

describe('full order book', () => {
  it('groups equal prices and sums every level best-first', () => {
    const rows: Liquidity[] = [3n, 1n, 6n, 2n, 5n, 4n, 6n].map((price) => ({
      side: 'bid',
      price,
      remaining: 1n,
    }))
    const book = buildBook(
      [
        ...rows,
        { side: 'ask', price: 10n, remaining: 4n },
        { side: 'ask', price: 9n, remaining: 2n },
        { side: 'ask', price: 7n, remaining: 0n },
      ],
      7n,
      8n,
    )
    expect(book.bids.map((row) => row.price)).toEqual([6n, 5n, 4n, 3n, 2n, 1n])
    expect(book.bids[0].cells).toEqual([rows[2], rows[6]])
    expect(book.bidPercent).toBe(54)
    expect(book.maxDepth).toBe(7n)
    expect(book.bids.map((row) => row.total)).toEqual([2n, 3n, 4n, 5n, 6n, 7n])
    expect(book.asks.map((row) => row.total)).toEqual([2n, 6n])
    expect(book.spread).toBe(3n)
    expect(book.trend).toBe('down')
    expect(bestPrice(book, 'xUDT')).toBe('0.00000009')
    expect(bestPrice(book, 'CKB')).toBe('0.00000006')
  })

  it('does not synthesize liquidity when a side or the last trade is missing', () => {
    const empty = buildBook([], null, null)
    expect(empty).toMatchObject({ spread: null, bidPercent: null, maxDepth: 0n, last: null })
    expect(bestPrice(empty, 'xUDT')).toBe('')
    const bid = buildBook([{ side: 'bid', price: 100000000n, remaining: 2n ** 80n }], null, null)
    expect(bid).toMatchObject({ spread: null, bidPercent: 100, maxDepth: 2n ** 80n })
    expect(bestPrice(bid, 'CKB')).toBe('1.0000')
    expect(bestPrice(bid, 'xUDT')).toBe('')
  })

  it('orders adjacent prices without losing precision beyond Number.MAX_SAFE_INTEGER', () => {
    const price = 2n ** 70n
    const book = buildBook(
      [
        { side: 'ask', price: price + 1n, remaining: 1n },
        { side: 'ask', price, remaining: 1n },
      ],
      price,
      price,
    )
    expect(book.asks[0].price).toBe(price)
    expect(book.bidPercent).toBe(0)
  })
})
