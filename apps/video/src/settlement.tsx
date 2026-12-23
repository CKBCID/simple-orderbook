import { type Asset, Cell, Engine, material } from './cells'
import {
  Stamp,
  Type,
  Trail,
  at,
  pose,
  ease,
  pop,
  lerp,
  between,
  arc,
  start as s,
  lime,
  cream,
  ink,
  gold,
  Burst,
  sky,
  mint,
  dark,
} from './kit'
import { positions } from './orders'
import trace from './trace.json'

// In the verified transaction output 3 is a new order. The previous order's
// Cell can never be edited back down to 1 CKB, even for a partial fill.
const occupied = trace.inputs[1] - 2 * 1e8
const unfilled = (trace.outputs[3] - occupied) / 1e8
const all: Asset[] = ['state', 'alice', 'bob', 'residual', 'fee']
type Location = [number, number, number]
const fan: Location[] = [
  [1660, 499, 0.55],
  [1253, 247, 0.71],
  [1660, 247, 0.71],
  [1458, 717, 0.59],
  [1253, 499, 0.55],
]
const payment: Location[] = [
  [1361, 668, 0.52],
  [583, 343, 1.21],
  [1337, 343, 1.21],
  [963, 668, 0.51],
  [556, 668, 0.52],
]
const fee: Location[] = [
  [1330, 402, 1.16],
  [233, 252, 0.46],
  [1687, 252, 0.46],
  [960, 660, 0.48],
  [590, 402, 1.12],
]
const spread: Location[] = [
  [1660, 564, 0.52],
  [230, 265, 0.54],
  [1684, 265, 0.54],
  [960, 430, 1.58],
  [258, 567, 0.52],
]

function interpolate(a: Location, b: Location, p: number): Location {
  return [lerp(a[0], b[0], p), lerp(a[1], b[1], p), lerp(a[2], b[2], p)]
}

export function Verifier({ t }: { t: number }) {
  const { hub, settle } = positions(t)
  const done = ease(t, s.verify + 3.16, 0.48)
  const grow = pop(t, s.submit + 1.75, 0.65)
  const impact = t - s.settle - 2.57
  const eject = ease(t, s.pay - 0.67, 0.57)
  const arrive = ease(t, s.submit + 1.78, 0.77)
  if (!grow || eject === 1) return null
  return (
    <g>
      <Burst t={t - s.verify - 3.6} x={hub[0]} y={hub[1]} r={372} color={lime} />
      <Burst t={impact + 0.02} x={hub[0]} y={hub[1]} r={347} />
      <g
        transform={at(
          hub[0],
          lerp(260, hub[1], arrive),
          grow * (1 - eject) * (1.35 - 0.54 * settle + 0.11 * arc(ease(impact, -0.23, 0.51)))
        )}
      >
        <Engine t={t} verify work={ease(t, s.verify + 0.08, 3.12)} pass={done} />
      </g>
      <g transform={at(hub[0], hub[1] + 184, pop(impact, -0.26, 0.53) * (1 - eject))}>
        <Stamp text="1 transaction" fill={lime} color={ink} w={248} size={31} h={55} />
      </g>
    </g>
  )
}

export function Replacements({ t }: { t: number }) {
  const { hub } = positions(t)
  const fire = t - s.settle - 2.52
  if (fire < 0) return null
  const pay = ease(t, s.pay - 0.51, 1.2)
  const fees = ease(t, s.fees - 0.34, 1.03)
  const pick = ease(t, s.remainder - 0.28, 1.48)
  const focus = ease(t, s.remainder + 0.24, 1.45)
  const fresh = ease(t, s.newOrder - 0.4, 1.31)
  const last = ease(t, s.open - 0.35, 1.27)
  const enter = ease(fire, 0, 1.12)
  const title = 1 - ease(t, s.pay - 0.42, 0.72)
  const names = ['State', 'To Alice', 'To Bob', 'New order', 'Fee']
  const visibility = 1 - ease(t, s.newOrder - 0.47, 1.02)
  return (
    <>
      <Type x={1464} y={100} size={46} fill={lime} alpha={title * ease(fire, 0, 0.45)}>
        {all.length} new Cells
      </Type>
      {all.map((kind, i) => {
        const [x, y] = interpolate(
          interpolate(interpolate(fan[i], payment[i], pay), fee[i], fees),
          spread[i],
          pick
        )
        const [cx, cy] = between(hub, [x, y], enter, [38, 110, 150, -93, 12][i])
        return (
          <Trail
            key={kind}
            t={t}
            a={hub}
            b={[cx, cy]}
            color={material[kind][0]}
            opacity={0.89 * (1 - ease(fire, 0.94, 0.51))}
          />
        )
      })}
      {all.map((kind, i) => {
        const [x, y, size] = interpolate(
          interpolate(interpolate(fan[i], payment[i], pay), fee[i], fees),
          spread[i],
          pick
        )
        const [cx, cy] = between(hub, [x, y], enter, [38, 110, 150, -93, 12][i])
        const isPay = i === 1 || i === 2
        const isLeft = i === 3
        const isFee = i === 4 || i === 0
        const alpha = lerp(1, lerp(isPay ? 1 : 0.24, isFee ? 1 : 0.16, fees), pay)
        const label = ease(fire, 1, 0.45) * (isPay ? 1 - ease(t, s.fees - 0.52, 0.55) : title)
        const visible = isLeft ? lerp(alpha, 1, focus) : alpha * (1 - focus * 0.73) * visibility
        const cue = [s.fees + 3.1, s.pay + 1.12, s.pay + 3.07, s.remainder + 1.86, s.fees + 1.18][i]
        const scale = size * (1 + 0.102 * arc(ease(t, cue - 0.32, 0.64))) * pop(fire, 0.04, 1)
        const offset = 5 * Math.sin(2.44 * t + i * 2)
        return (
          <g key={kind} opacity={visible}>
            <g transform={pose(cx, cy + offset, scale, -16 * arc(enter))}>
              <Cell t={t} kind={kind} showCid={isLeft} />
            </g>
            <g transform={at(cx, cy + size * 132 + 31)} opacity={label}>
              <Type fill={cream} size={33}>
                {names[i]}
              </Type>
            </g>
            {isPay && (
              <g transform={at(cx, cy - 214, pop(t, cue - 1.08, 0.57) * (1 - ease(t, s.fees - 0.52, 0.55)))}>
                <Stamp
                  w={301}
                  h={63}
                  text={i === 1 ? 'xUDT' : 'CKB'}
                  fill={i === 1 ? sky : mint}
                  color={dark}
                  size={40}
                />
              </g>
            )}
            {isFee && (
              <g
                transform={at(
                  cx,
                  cy + 213,
                  pop(t, cue - 0.95, 0.58) * (1 - ease(t, s.remainder - 0.66, 0.54))
                )}
              >
                <Stamp
                  w={357}
                  h={66}
                  text={i === 4 ? 'xUDT fee' : 'New State Cell'}
                  fill={material[kind][0]}
                  color={dark}
                  size={39}
                />
              </g>
            )}
            <Burst x={cx} y={cy} color={material[kind][0]} t={fire - 0.97} r={128} />
            <Burst x={cx} y={cy - 27} color={material[kind][0]} t={t - cue} r={250} />
          </g>
        )
      })}
      <g opacity={ease(t, s.pay + 0.22, 0.5) * (1 - ease(t, s.fees - 0.62, 0.62))}>
        <Type x={960} y={105} fill={cream} size={45}>
          After fees
        </Type>
      </g>
      <g transform={at(960, 137, focus * (1 - ease(t, s.wide - 0.51, 0.5)))}>
        <Stamp
          text={fresh < 0.5 ? 'Alice’s remaining order' : 'New Intention Cell'}
          fill={ink}
          color={lime}
          size={42}
          h={80}
          w={557}
        />
      </g>
      <g transform={at(960, 716, focus * (1 - ease(t, s.wide - 0.51, 0.5)))}>
        <Stamp
          text={unfilled + ' CKB' + (last > 0.84 ? '  ·  Still open' : '')}
          fill={lime}
          color={dark}
          size={49}
          w={258 + 221 * last}
          h={84}
        />
      </g>
      {[-1, 1].map((dir, i) => {
        const slide = ease(t, s.newOrder + 0.56 + i * 0.32, 0.83) * (1 - ease(t, s.open - 0.61, 0.64))
        return (
          <g key={dir}>
            <Trail
              t={t}
              a={[960 + dir * 250, 425]}
              b={[960 + dir * 393, 425]}
              amount={slide}
              color="#207553"
            />
            <g transform={at(960 + dir * 549, 425, slide)}>
              <Stamp
                text={i ? 'Same priority' : 'Same limit'}
                h={72}
                w={318}
                fill={ink}
                color={cream}
                size={37}
              />
            </g>
          </g>
        )
      })}
      <g opacity={last}>
        <Burst x={960} y={438} t={t - s.open - 2.16} r={383} color={gold} />
      </g>
    </>
  )
}
