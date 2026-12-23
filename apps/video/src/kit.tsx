import type { ReactNode } from 'react'
import cues from './cues.json'
import { sproutBody } from '../../web/src/components/gardenArt'

export const ink = '#093c32'
export const dark = '#062c28'
export const cream = '#fffce6'
export const lime = '#d0ff55'
export const mint = '#7af6af'
export const gold = '#ffdb68'
export const sans = '"Helvetica Neue", Arial, "PingFang SC", "Noto Sans CJK SC", sans-serif'
export const clamp = (p: number) => Math.min(1, Math.max(0, p))
export const ramp = (t: number, start: number, duration: number) => clamp((t - start) / duration)
export const ease = (t: number, start: number, duration = 0.5) => {
  const u = ramp(t, start, duration)
  return u * u * (3 - 2 * u)
}
export const pop = (t: number, start: number, duration = 0.45) => {
  const u = ramp(t, start, duration) - 1
  return 1 + u * u * (2.38 * u + 1.38)
}
export const jump = (t: number, start: number, duration: number) => {
  const u = ramp(t, start, duration)
  return 4 * u * (1 - u)
}
export const at = (x: number, y: number, s = 1) => `translate(${x} ${y}) scale(${s})`

export function Type({
  x = 0,
  y = 0,
  size = 40,
  fill = ink,
  weight = 700,
  align = 'middle',
  font = sans,
  children,
  spacing = 0,
  alpha = 1,
}: {
  x?: number
  y?: number
  size?: number
  fill?: string
  weight?: number
  font?: string
  align?: 'start' | 'middle' | 'end'
  children: ReactNode
  spacing?: number
  alpha?: number
}) {
  return (
    <text
      x={x}
      y={y}
      fontFamily={font}
      fontSize={size}
      fontWeight={weight}
      fill={fill}
      textAnchor={align}
      letterSpacing={spacing}
      opacity={alpha}
    >
      {children}
    </text>
  )
}

// Pixel-cut corners remain square even on the title's large close-ups.
export function Panel({
  w,
  h,
  fill = cream,
  side = '#92bf91',
  edge = ink,
  depth = 12,
  cut = 12,
  line = 7,
}: {
  w: number
  h: number
  fill?: string
  side?: string
  edge?: string
  depth?: number
  cut?: number
  line?: number
}) {
  const x = w / 2,
    y = h / 2,
    a = x - cut,
    b = y - cut
  const shape = `M${-a} ${-y}H${a}v${cut}h${cut}V${b}h${-cut}v${cut}H${-a}v${-cut}h${-cut}V${-b}h${cut}Z`
  return (
    <g stroke={edge} strokeWidth={line} strokeLinejoin="miter">
      {depth > 0 && <path d={shape} transform={at(0, depth)} fill={side} />}
      <path d={shape} fill={fill} />
    </g>
  )
}

export function Brand({ x, y, s = 1 }: { x: number; y: number; s?: number }) {
  return (
    <g transform={at(x, y, s)}>
      <g transform="matrix(1 0 -.45 1 18 0)">
        <path
          fill={ink}
          d="M0 20C0 8 9 0 21 0H42V11H21Q12 11 12 21V24H0ZM42 19V22C42 35 33 42 21 42H0V31H21Q30 31 30 22V19Z"
        />
        <path fill="#82d930" d="M17 15H46L40 26H11Z" />
      </g>
    </g>
  )
}

export function Check({ p = 1, color = ink }: { p?: number; color?: string }) {
  return (
    <path
      d="M-26 0L-7 19 28 -21"
      pathLength="1"
      strokeDasharray="1"
      strokeDashoffset={1 - clamp(p)}
      fill="none"
      strokeWidth="12"
      stroke={color}
      strokeLinecap="square"
    />
  )
}

export function Burst({
  t,
  x,
  y,
  r = 126,
  color = gold,
}: {
  t: number
  x: number
  y: number
  r?: number
  color?: string
}) {
  if (t < 0 || t > 0.72) return null
  const p = t / 0.72
  return (
    <g transform={at(x, y)} opacity={1 - ease(p, 0.42, 0.58)}>
      {Array.from({ length: 14 }, (_, i) => {
        const a = (i * Math.PI) / 7,
          reach = r * (i % 2 ? 0.7 : 1) * (1 - (1 - p) ** 3)
        const sz = (i % 3 === 1 ? 9 : 14) * (1 - 0.5 * p)
        return (
          <rect
            key={i}
            x={reach * Math.cos(a)}
            y={reach * Math.sin(a) + 80 * p * p}
            width={sz}
            height={sz}
            fill={[color, cream, mint][i % 3]}
          />
        )
      })}
    </g>
  )
}

export function Coin({ label = 'C', turn = 0 }: { label?: string; turn?: number }) {
  const w = 0.19 + 0.81 * Math.abs(Math.cos(turn))
  const token = label === 'x'
  return (
    <g transform={`scale(${w} 1)`}>
      <path
        fill={token ? '#132e70' : '#006345'}
        d="M-24-58H24V-51H39V-39H51V-23H59V23H51V39H39V51H24V59H-24V51H-39V39H-51V23H-59V-23H-51V-39H-39V-51H-24Z"
      />
      <path
        fill={token ? '#72caff' : '#9cffbf'}
        d="M-21-50H21V-43H35V-32H44V-20H51V20H44V32H35V43H21V51H-21V43H-35V32H-44V20H-51V-20H-44V-32H-35V-43H-21Z"
      />
      <path
        fill={token ? cream : '#edfffa'}
        d="M-21-50H21V-41H-14V-31H-28V-19H-38V1H-51V-20H-44V-32H-35V-43H-21Z"
      />
      <Type size={55} weight={900} y={20} fill={token ? '#163b6e' : '#006345'}>
        {label}
      </Type>
    </g>
  )
}

const body = sproutBody(-8, -17, 1)
export function Sprout({
  x,
  y,
  t,
  s = 9,
  face = 1,
  running = false,
  leap = 0,
  happy = false,
}: {
  x: number
  y: number
  t: number
  s?: number
  face?: number
  running?: boolean
  leap?: number
  happy?: boolean
}) {
  const walk = Math.sin(17 * t),
    step = running ? walk : 0
  const bob = running ? Math.abs(step) * 1.2 : 0.34 * Math.sin(t * 4)
  const blink = t % 3.25 > 3.07 || happy
  return (
    <g transform={at(x, y, s)} shapeRendering="crispEdges">
      <ellipse rx={Math.max(3, 7 - leap / 65)} ry="1" fill={dark} opacity=".31" />
      <g transform={`translate(0 ${-leap / s}) scale(${face} 1)`}>
        {[-1, 1].map((i) => (
          <path
            key={i}
            d="M-1 -4H1V-1H2V0H-1Z"
            fill={dark}
            transform={at(i * (3 + step * 1.8), -Math.max(0, i * step * 1.6))}
          />
        ))}
        <g transform={`translate(0 ${-2 - bob}) rotate(${running ? 6 : 2 * Math.sin(t * 3)})`}>
          {body}
          {blink && (
            <g fill={lime}>
              <path d="M1-7h4v2H1z" />
              <path
                d={happy ? 'M1-6h1v-1h1v1h-1v1H1zM3-6h1v-1h1v1H4v1H3z' : 'M1-6h1v1H1zM3-6h1v1H3z'}
                fill={ink}
              />
            </g>
          )}
          <path d="M-6-6h2v1h1v2h-3z" fill="#86e42e" />
          {happy && <path d="M1-4h3v1H1z" fill={ink} />}
        </g>
      </g>
    </g>
  )
}

export const fps = 30
export const frames = cues.at(-1)!.start + cues.at(-1)!.frames
export const start = Object.fromEntries(cues.map((c) => [c.scene, c.start / fps]))
export const lerp = (a: number, b: number, p: number) => a + (b - a) * p
export const arc = (p: number) => 4 * p * (1 - p)
export const pose = (x: number, y: number, s = 1, r = 0) => at(x, y, s) + ' rotate(' + r + ')'
export const sky = '#8fcfff',
  lilac = '#d6bbff'
export type Point = [number, number]
export const between = (a: Point, b: Point, p: number, lift = 0): Point => [
  lerp(a[0], b[0], p),
  lerp(a[1], b[1], p) - arc(p) * lift,
]

export function Trail({
  a,
  b,
  amount = 1,
  color = ink,
  t,
  opacity = 1,
  lift = 0,
}: {
  a: Point
  b: Point
  amount?: number
  color?: string
  t: number
  opacity?: number
  lift?: number
}) {
  if (opacity <= 0 || amount <= 0) return null
  const n = Math.max(1, Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) / 24))
  return (
    <g opacity={opacity} fill={color}>
      {Array.from({ length: n }, (_, i) => {
        const p = (i + ((t * 1.91) % 1)) / n
        if (p > amount) return null
        const [x, y] = between(a, b, p, lift)
        const d = 8 + 6 * Math.max(0, Math.cos(7 * p - 4 * t)) ** 6
        return <rect key={i} x={x - d / 2} y={y - d / 2} width={d} height={d} />
      })}
    </g>
  )
}

export function Stamp({
  x = 0,
  y = 0,
  text,
  w = 260,
  h = 62,
  fill = ink,
  color = cream,
  size = 34,
}: {
  x?: number
  y?: number
  text: string
  w?: number
  h?: number
  fill?: string
  color?: string
  size?: number
}) {
  return (
    <g transform={at(x, y)}>
      <Panel w={w} h={h} depth={0} cut={9} fill={fill} line={0} />
      <Type fill={color} size={size} y={size * 0.34}>
        {text}
      </Type>
    </g>
  )
}
