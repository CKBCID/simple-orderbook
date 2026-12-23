import type { buildBook } from '../domain/market'

type Depth = Pick<ReturnType<typeof buildBook>, 'asks' | 'bids' | 'maxDepth' | 'last'>
export type LevelSelection = { side: 'asks' | 'bids'; price: bigint }

// Convert bounded ratios to screen coordinates only after subtracting the price origin.
const ratio = (value: bigint, range: bigint) => Number((value * 1000000n) / range) / 1000000

// Align both axes to round decimal values even when a new order shifts the range.
function axisTicks(min: bigint, max: bigint, divisions: bigint) {
  if (min === max) return [min]
  const target = (max - min + divisions - 1n) / divisions
  const scale = 10n ** BigInt(target.toString().length - 1)
  const step = [1n, 2n, 5n, 10n].map((n) => n * scale).find((n) => n >= target)!
  const ticks: bigint[] = []
  for (let n = ((min + step - 1n) / step) * step; n <= max; n += step) ticks.push(n)
  return ticks
}

export function depthGeometry(book: Depth) {
  const levels = [...book.bids, ...book.asks]
  if (!levels.length || !book.maxDepth) return null
  // A fill can occur outside the remaining live levels. Include its price in the
  // same axis without adding a level, liquidity or a selectable order.
  const origin = book.last ?? levels[0].price
  const min = levels.reduce((p, level) => (level.price < p ? level.price : p), origin)
  const max = levels.reduce((p, level) => (level.price > p ? level.price : p), origin)
  const x = (price: bigint) => (max === min ? 50 : 6 + 88 * ratio(price - min, max - min))
  const y = (total: bigint) => 100 - 91 * ratio(total, book.maxDepth)

  // Walk from the best price outwards. Each step adds just that level's unfilled size.
  function curve(side: LevelSelection['side']) {
    const points = book[side].map((level) => ({
      ...level,
      side,
      x: x(level.price),
      y: y(level.total),
    }))
    const end = side === 'bids' ? 0 : 100
    const line = points.length
      ? 'M' +
        points[0].x +
        ' 100' +
        points.map((p) => ' H' + p.x + ' V' + p.y).join('') +
        ' H' +
        end
      : ''
    return { points, line, area: line ? line + ' V100 Z' : '' }
  }

  const bids = curve('bids')
  const asks = curve('asks')
  const ordered = [...bids.points, ...asks.points].sort((a, b) => a.x - b.x)
  // Each interactive strip reaches halfway to its neighbours. Equal bid and ask
  // prices share a coordinate but can be inspected from opposite sides.
  const points = ordered.map((point, i) => ({
    ...point,
    left: i === 0 ? 0 : (ordered[i - 1].x + point.x) / 2,
    right: i === ordered.length - 1 ? 100 : (point.x + ordered[i + 1].x) / 2,
  }))

  return {
    bids,
    asks,
    points,
    last: book.last === null ? null : { price: book.last, x: x(book.last) },
    prices: axisTicks(min, max, 10n).map((value) => ({ value, x: x(value) })),
    volumes: axisTicks(0n, book.maxDepth, 8n).map((value) => ({ value, y: y(value) })),
  }
}
