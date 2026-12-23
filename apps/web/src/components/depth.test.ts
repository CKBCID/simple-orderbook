import { describe, expect, it } from 'vitest'
import { buildBook, type Liquidity } from '../domain/market'
import { depthGeometry } from './depth'

const chartFor = (rows: Liquidity[]) => depthGeometry(buildBook(rows, null, null))

describe('order book depth chart', () => {
  it('uses cumulative sizes from the same grouped price levels as the order book', () => {
    const chart = chartFor([
      { side: 'bid', price: 99n, remaining: 200n },
      { side: 'bid', price: 98n, remaining: 250n },
      { side: 'bid', price: 98n, remaining: 50n },
      { side: 'ask', price: 102n, remaining: 100n },
      { side: 'ask', price: 101n, remaining: 400n },
    ])!
    expect(chart.points.map((p) => p.price)).toEqual([98n, 99n, 101n, 102n])
    expect(chart.points.map((p) => p.total)).toEqual([500n, 200n, 400n, 500n])
    expect(chart.points[0].cells).toHaveLength(2)
    expect(chart.points[0].y).toBe(chart.points[3].y)
    expect(chart.points[0].y).toBeLessThan(chart.points[1].y)
    expect(chart.points[2].y).toBeLessThan(chart.points[1].y)
    expect(chart.bids.line.endsWith('H0')).toBe(true)
    expect(chart.asks.line.endsWith('H100')).toBe(true)
    expect(chart.volumes.map((tick) => tick.value)).toEqual([0n, 100n, 200n, 300n, 400n, 500n])
  })

  it('handles an empty book and a lone price without a synthetic counterparty', () => {
    expect(chartFor([])).toBeNull()
    const chart = chartFor([{ side: 'ask', price: 1n, remaining: 1n }])!
    expect(chart.bids.line).toBe('')
    expect(chart.prices).toEqual([{ value: 1n, x: 50 }])
    expect(chart.points[0]).toMatchObject({ left: 0, right: 100, x: 50 })
    expect(chart.volumes.map((tick) => tick.value)).toEqual([0n, 1n])
    expect(chart.last).toBeNull()
  })

  it('places the last trade on the actual price axis without changing live depth', () => {
    const rows: Liquidity[] = [
      { side: 'bid', price: 98n, remaining: 20n },
      { side: 'ask', price: 106n, remaining: 10n },
    ]
    const { last, points } = depthGeometry(buildBook(rows, 100n, null))!
    expect(last?.x).toBe(points[0].x + (points[1].x - points[0].x) / 4)
    const outside = depthGeometry(buildBook(rows, 110n, null))!
    expect(outside.last!.x).toBeGreaterThan(outside.points[1].x)
    expect(outside.points.map(({ total }) => total)).toEqual([20n, 10n])
    expect(outside.prices.find(({ value }) => value === 110n)?.x).toBe(outside.last!.x)
  })

  it('keeps equal bid and ask prices separately selectable', () => {
    const { points } = chartFor([
      { side: 'ask', price: 100n, remaining: 10n },
      { side: 'bid', price: 100n, remaining: 20n },
    ])!
    expect(points[0]).toMatchObject({ side: 'bids', x: 50, left: 0, right: 50 })
    expect(points[1]).toMatchObject({ side: 'asks', x: 50, left: 50, right: 100 })
  })

  it('scales actual price differences without rounding adjacent BigInt prices together', () => {
    const origin = 2n ** 70n
    const { points } = chartFor([
      { side: 'bid', price: origin, remaining: 3n },
      { side: 'bid', price: origin + 1n, remaining: 2n },
      { side: 'ask', price: origin + 4n, remaining: 1n },
    ])!
    expect(points[2].x - points[1].x).toBe(3 * (points[1].x - points[0].x))
    expect(points[0].right).toBe(points[1].left)
    expect(points[1].right).toBe(points[2].left)
  })
})
