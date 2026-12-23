import { Cell } from './cells'
import {
  type Point,
  at,
  between,
  pose,
  lerp,
  ease,
  pop,
  arc,
  start as s,
  Stamp,
  Type,
  Burst,
  ink,
  dark,
  sky,
  mint,
  lime,
  gold,
  cream,
} from './kit'

// Illustrative market after the first fill. Every Cell represents 1 CKB of
// open size. The buy side holds its corresponding xUDT budget. The green
// boxes are sell orders, as in the trader's view. Prices are in cents.
const prices = [94, 94, 96, 96, 98, 100, 100, 102, 104, 104, 100]
export const alice = 5
export const incoming = 10
export const sample = [4, alice, incoming, 6]
export const quote = (i: number) => (prices[i] / 100).toFixed(2)
const bid = (i: number) => i < alice || i === incoming
export const rowX = (i: number) => 960 + (i === incoming ? 0 : i < alice ? i - 5 : i - 4) * 155
export const rowY = 647
const scattered: Point[] = [
  [320, 336],
  [690, 576],
  [1420, 330],
  [225, 587],
  [1205, 611],
  [960, 391],
  [1580, 588],
  [608, 326],
  [1708, 339],
  [454, 566],
]
const chartX = (i: number) => 960 + (i - 2.5) * 257
const base = 637
const unit = 77
const matched = (i: number) => i === alice || i === incoming

// Price levels are always derived from individual live orders. Only the two
// spent orders leave the market. Each remaining sprite keeps its identity.
function book(after: boolean) {
  const levels = [94, 96, 98, 100, 102, 104].map((price, k) => {
    const ids = prices.flatMap((p, i) => (p === price && i !== incoming && !(after && matched(i)) ? [i] : []))
    const better = prices.filter(
      (p, i) =>
        i !== incoming && !(after && matched(i)) && (k < 3 ? bid(i) && p > price : !bid(i) && p < price)
    ).length
    return { ids, price, better }
  })
  return levels
}
const initial = book(false)
const updated = book(true)

function Depth({ t, after, amount, group }: { t: number; after: boolean; amount: number; group: number }) {
  const data = after ? updated : initial
  const label = after ? 'Updated depth' : amount > 0.5 ? 'Market depth' : 'Orders by price'
  const focus = ease(t, s.depth - 0.06, 0.62)
  const u = after ? 1 : focus
  return (
    <g opacity={group}>
      <Type x={960} y={153} size={58}>
        {label}
      </Type>
      <g transform={at(960, 202)}>
        <Type size={30} fill="#276c5a">
          CKB / xUDT
        </Type>
      </g>
      <Stamp x={320} y={157} text="Buy" fill={sky} color={ink} w={170} h={56} size={33} />
      <Stamp x={1600} y={157} text="Sell" fill={mint} color={ink} w={170} h={56} size={33} />
      {[0, 1, 2, 3, 4, 5].map((n) => (
        <path
          key={n}
          d={'M160 ' + (base - unit * n) + 'H1760'}
          stroke="#337d66"
          strokeWidth={n ? 2 : 5}
          strokeDasharray={n ? '5 11' : undefined}
          opacity={n ? 0.24 : 0.74}
        />
      ))}
      {[0, 1].map((side) => {
        const points = data
          .slice(side * 3, side * 3 + 3)
          .map(({ ids, better }) => base - unit * (ids.length + amount * better))
        const left = chartX(side * 3) - 128.5 + (side ? 16 : 0)
        const d =
          'M' +
          left +
          ' ' +
          base +
          'V' +
          points[0] +
          'H' +
          (left + (side ? 241 : 257)) +
          'V' +
          points[1] +
          'h257V' +
          points[2] +
          'h' +
          (side ? 257 : 241) +
          'V' +
          base
        return (
          <g key={side}>
            <path d={d + 'Z'} fill={side ? '#34c77f' : '#469dea'} opacity={0.19 + 0.21 * u} />
            <path d={d} stroke={side ? '#04865a' : '#2059a4'} fill="none" strokeWidth={8} />
          </g>
        )
      })}
      {data.map(({ price, ids, better }, i) => {
        const x = chartX(i)
        const size = ids.length + better * amount
        return (
          <g key={price}>
            <Type x={x} y={base - unit * size - 24} size={35}>
              {Math.round(size)} CKB
            </Type>
            <Stamp
              x={x}
              y={base + 43}
              w={138}
              h={53}
              text={(price / 100).toFixed(2)}
              color={cream}
              size={31}
            />
          </g>
        )
      })}
    </g>
  )
}

export function Market({ t }: { t: number }) {
  const zoom = ease(t, s.wide, 1.89)
  const sort = ease(t, s.levels - 0.23, 1.74)
  const collapse = ease(t, s.configure - 0.28, 1.32)
  const spawn = ease(t, s.newBid, 1.08)
  const dim = ease(t, s.batch - 0.32, 0.83)
  const pick = ease(t, s.priority + 0.52, 1.46)
  const spent = ease(t, s.refresh + 0.34, 0.72)
  const refresh = ease(t, s.refresh + 0.94, 1.42)
  const close = ease(t, s.outro - 0.44, 1.18)
  const after = t >= s.refresh
  const amount = after ? 1 : ease(t, s.depth + 0.14, 1.6)
  const chart = after ? refresh * (1 - close) : ease(sort, 0.79, 0.21) * (1 - ease(collapse, 0, 0.37))
  const levels = after ? updated : initial
  const title = ease(t, s.wide + 0.44, 0.65) * (1 - ease(t, s.levels - 0.24, 0.55))
  const showing = ease(t, s.live - 0.18, 0.48)
  const header = ease(t, s.wide + 0.5, 0.56) * (1 - ease(t, s.live - 0.38, 0.55))
  const focus = ease(t, s.newBid - 0.23, 0.62) * (1 - ease(t, s.discover - 0.13, 0.64))
  const row = ease(t, s.configure + 0.64, 0.41) * (1 - ease(t, s.refresh + 0.86, 0.56))
  return (
    <>
      <g opacity={header} transform={at(960, 160)}>
        <Type size={67} y={5}>
          Built with CID
        </Type>
        <Type size={36} y={60} fill="#226452">
          Common Intention Dispatch
        </Type>
      </g>
      <g opacity={title * showing} transform={at(960, 164)}>
        <Type size={55}>10 orders on CKB</Type>
        <Type size={32} fill="#226452" y={51}>
          1 CKB per order
        </Type>
      </g>
      {chart > 0 && <Depth t={t} after={after} amount={amount} group={chart} />}
      <g opacity={row}>
        <rect x={103} y={560} width={1714} height={161} fill={dark} opacity={0.86} rx={22} />
        <path d="M124 568H1796M124 713H1796" stroke="#6bd699" strokeWidth={3} opacity=".47" />
        <Stamp x={296} y={534} text="CKB  ·  Live orders" fill={ink} color={cream} size={29} w={322} h={55} />
      </g>
      {prices.map((_, i) => {
        if (i === incoming && (!spawn || spent === 1)) return null
        if (i === alice && spent === 1) return null
        const first = i === alice
        const fresh = i === incoming
        const k = levels.findIndex((l) => l.ids.includes(i))
        const level = levels[k]
        const stack = level ? level.ids.indexOf(i) + amount * level.better : 0
        const slot: Point = [chartX(k), base - (stack + 0.5) * unit]
        const down: Point = [rowX(i), rowY]
        const [lx, ly] = scattered[i] ?? down
        const rest: Point = [lx, ly + 9 * Math.sin(t * 2.1 + i)]
        const pos = first ? between([960, 430 + 5 * Math.sin(t * 2.44 + 6)], rest, zoom) : rest
        const intro = first ? 1 : pop(t, s.wide + 0.64 + Math.abs(5 - i) * 0.186, 0.74)
        const p = between(pos, slot, sort, 51 + 22 * (i % 3))
        const b = between(p, down, collapse, 60)
        const [x, y] = fresh ? between([960, 211], down, spawn) : after ? between(down, slot, refresh, 65) : b
        const baseSize = first ? lerp(1.58, 0.87, zoom) : 0.54
        const size = fresh
          ? 0.421 + 0.21 * (1 - spawn)
          : lerp(lerp(baseSize, 0.293, sort), 0.416, collapse) - 0.123 * refresh
        const gone = matched(i) ? spent : 0
        const active = sample.includes(i)
        const alpha = (active ? 1 : 1 - 0.58 * dim) * (matched(i) ? 1 : 1 - 0.38 * pick)
        const opacity = lerp(alpha, 1, refresh) * (1 - close)
        const highlight =
          (first ? title : 0) + row * (matched(i) ? Math.max(focus, dim) : active ? dim * (1 - pick) : 0)
        const tilt = first ? 0 : -12 * arc(Math.min(intro, 1))
        const stretch = 1 + 0.07 * arc(ease(t, s.live + 0.1 + i * 0.16, 0.52))
        const scan = ease(t, s.discover + 0.4 + ((rowX(i) - 185) / 1550) * 2.13, 0.45)
        return (
          <g key={i} opacity={opacity}>
            <g transform={pose(x, y - gone * 78, size * intro * (1 - gone) * stretch, tilt - 18 * gone)}>
              <g opacity={Math.min(1, highlight)}>
                <rect
                  x={-165}
                  y={-149}
                  width={330}
                  height={292}
                  rx={27}
                  fill={gold}
                  stroke={ink}
                  strokeWidth={9}
                />
              </g>
              <Cell kind={bid(i) ? 'bid' : 'residual'} t={t} scan={scan} showCid={first && sort < 0.25} />
            </g>
            {first && (
              <g opacity={title}>
                <Stamp
                  x={x}
                  y={y + 164}
                  text="Alice  ·  1 CKB"
                  w={256}
                  h={53}
                  fill={ink}
                  color={lime}
                  size={31}
                />
              </g>
            )}
            {matched(i) && <Burst x={rowX(i)} y={rowY - 34} t={t - s.refresh - 0.81} r={139} color={gold} />}
          </g>
        )
      })}
      <g opacity={focus}>
        <Burst x={960} y={627} t={t - s.newBid - 1.08} r={171} />
        <g transform={at(960, 293, ease(t, s.newBid + 0.69, 0.57))}>
          <Type y={-75} size={53}>
            A new buyer
          </Type>
          <Stamp x={-193} y={26} text="Buy   1.00" w={320} h={94} fill={sky} color={ink} size={44} />
          <Stamp x={193} y={26} text="Alice   1.00" w={320} h={94} fill={mint} color={ink} size={44} />
          <Type y={40} size={37}>
            =
          </Type>
          <path
            d="M-194 90v32H0v121M194 90v32H155v121"
            fill="none"
            stroke={ink}
            strokeWidth={5}
            strokeDasharray="10 9"
          />
        </g>
      </g>
    </>
  )
}
