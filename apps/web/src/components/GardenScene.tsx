import { memo, useId, useLayoutEffect, useRef, useState } from 'react'
import { pixels, sprite, sproutBody } from './gardenArt'
import { gardenFrame, gardenPose, homeX, idle } from './gardenMotion'

function coin(x: number, y: number) {
  return sprite(x, y, 1, [
    '..kkkk..',
    '.kyyyyko',
    'kywwyyko',
    'kywyoyko',
    'kywyoyko',
    'kywyoyko',
    'kywyoyko',
    'kyyyyyko',
    '.kyyyyko',
    '..kkkk..',
  ])
}

const sprout = sproutBody(107, 6, 2)
const snack = coin(-4, -5)
const sparks = [
  [-9, -16],
  [-3, -23],
  [4, -18],
  [11, -24],
  [14, -13],
  [23, -14],
  [18, -5],
  [24, 0],
  [12, 1],
  [4, 7],
  [-4, 3],
  [-12, 2],
]

function CoinBurst({ x, facing, progress }: { x: number; facing: number; progress: number }) {
  const spread = 1 - (1 - progress) ** 2
  return (
    <g
      className="garden-burst"
      transform={`translate(${x} 24) scale(${facing} 1)`}
      opacity={Math.min(1, (1 - progress) * 3)}
    >
      {progress < 0.3 && (
        <path fill="#fffede" d="M-1-6h2v4h1v1h4v2h-4v1h-1v4h-2v-4h-1v-1h-4v-2h4v-1h1z" />
      )}
      {sparks.map(([dx, dy], i) => (
        <g
          key={i}
          transform={`translate(${Math.round((dx + 4) * spread)} ${Math.round(dy * spread + 8 * progress ** 2)})`}
        >
          {i % 3 === 0 && progress < 0.75 ? (
            <>
              <path fill="#ffad19" d="M-1-3h2v2h2v2h-2v2h-2v-2h-2v-2h2z" />
              <path fill="#ffffdf" d="M-1-2h1v1h2v1h-2v2h-1v-2h-1v-1h1z" />
            </>
          ) : (
            <path fill={['#ffac10', '#fffdd0', '#fff123'][i % 3]} d="M-1-1h2v2h-2z" />
          )}
        </g>
      ))}
    </g>
  )
}

// Only the moving sprites update per frame. The landscape and form stay mounted.
function GardenAction({ playing, grass }: { playing: boolean; grass: string }) {
  const cursor = useRef(idle)
  const [time, setTime] = useState(idle)

  useLayoutEffect(() => {
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)')
    let task = 0
    function sync() {
      cancelAnimationFrame(task)
      const start = cursor.current.frame
      const startedAt = performance.now()
      function tick(now: number) {
        const next = motion.matches ? idle : gardenFrame(start, now - startedAt, playing)
        if (cursor.current.frame !== next.frame || cursor.current.returning !== next.returning) {
          cursor.current = next
          setTime(next)
        }
        if (!motion.matches && (playing || next !== idle)) task = requestAnimationFrame(tick)
      }
      tick(startedAt)
    }
    sync()
    motion.addEventListener('change', sync)
    return () => {
      cancelAnimationFrame(task)
      motion.removeEventListener('change', sync)
    }
  }, [playing])

  const { x, facing, step, rise, height, eating, happy, coins, burst } = gardenPose(time)
  return (
    <>
      <path
        className="garden-shadow"
        fill={grass}
        transform={`translate(${x} 42) scale(${1 - rise / 20} 1)`}
        d="M-17-1h35v2h-35z"
      />
      <g
        className="garden-sprout"
        transform={`translate(${x} ${42 - rise}) scale(${facing} ${height / 36}) translate(${-homeX} -42)`}
      >
        <rect x={113 - step} y={40 + Math.min(0, step)} width="4" height="2" fill={pixels.i} />
        <rect x={123 + step} y={40 - Math.max(0, step)} width="4" height="2" fill={pixels.i} />
        {sprout}
        {eating && <path fill={pixels.i} d="M126 30h5v3h-1v1h-3v-1h-1z" />}
        {happy && (
          <>
            <path fill={pixels.l} d="M123 25h12v5h-12z" />
            <path
              fill={pixels.i}
              d="M124 29v-2h1v-1h2v1h1v2h-1v-1h-2v1z M130 29v-2h1v-1h2v1h1v2h-1v-1h-2v1z M127 31h3v1h-3z"
            />
          </>
        )}
      </g>
      {coins.map(
        (coin) =>
          coin.scale > 0 && (
            <g
              className="garden-coin"
              key={coin.id}
              data-coin={coin.id}
              transform={`translate(${coin.x} ${coin.y}) scale(${coin.scale})`}
            >
              {snack}
            </g>
          ),
      )}
      {burst && <CoinBurst {...burst} />}
    </>
  )
}

const cottage = sprite(158, 18, 1, [
  '.............ii..',
  '.............ib..',
  '......ii.....ib..',
  '.....ikki....ii..',
  '....ikyyki..iii..',
  '...ikybbykiiki...',
  '..ikybbbbykiikii.',
  '.ikybbbbbbyikkkki',
  'ikybbbbbbbbyikkki',
  'iiiiiiiiiiiiiiiii',
  '.iwyywwwwwyyiooi.',
  '.iwiiwwwwwwyiooi.',
  '.iwiiwwiiwwyiooi.',
  '.iwwwwwiiwwyiooi.',
  '.iwwwwwibwwyiooi.',
  '.iwwwwwiiwwyiooi.',
  '.iiioooiiiooiiii.',
])

const firs = [
  [-2, 16, 1.5],
  [8, 22, 1],
  [14, 25, 1],
  [23, 27, 0.7],
  [64, 19, 1],
  [71, 23, 0.8],
  [77, 24, 0.7],
  [154, 22, 0.8],
  [179, 15, 1.2],
  [187, 9, 1.8],
  [197, 3, 2],
]

function hill(base: number, noise: (x: number) => number, step = 3) {
  let path = 'M0 48'
  for (let x = 0; x < 200; x += step) path += 'V' + Math.round(base + noise(x)) + 'h' + step
  return path + 'V48Z'
}

const { sin, cos } = Math
const landscape = [
  hill(25, (x) => sin(x * 0.18) * 2 + cos(x * 0.09) * 4),
  hill(30, (x) => cos(x * 0.2) * 2 + sin(x * 0.08) * 4),
  hill(35, (x) => 3 * sin(x * 0.07)),
  hill(38, (x) => 2 * sin(x * 0.07)),
  hill(41, (x) => 1.3 * sin(x * 0.084) + cos(x * 0.25)),
  hill(44, (x) => sin(x * 0.15)),
  hill(47, (x) => sin(x * 0.33), 4),
]

export const GardenScene = memo(function GardenScene({ dusk = false }: { dusk?: boolean }) {
  const sky = useId()
  const [zenith, horizon, cloud, far, near, pine, lawn, green, grass, bush] = dusk
    ? [
        '#ffbc97',
        '#ffdf9f',
        '#fff6bc',
        '#f7a479',
        '#cf8162',
        '#a1634e',
        '#ffdb77',
        '#ec984e',
        '#ab6549',
        '#743e38',
      ]
    : [
        '#86dcd0',
        '#ccf6df',
        '#ffffe6',
        '#80ccb0',
        '#45b88d',
        '#268563',
        '#c8f76a',
        '#88d452',
        '#40934e',
        '#245b38',
      ]

  return (
    <svg
      className="garden"
      aria-hidden="true"
      shapeRendering="crispEdges"
      viewBox="0 0 200 48"
      preserveAspectRatio="none"
    >
      <defs>
        <linearGradient id={sky} x2="0%" y2="100%">
          <stop stopColor={zenith} />
          <stop offset=".7" stopColor={horizon} />
        </linearGradient>
      </defs>
      <rect width="200" height="48" fill={'url(#' + sky + ')'} />
      <path
        fill={cloud}
        transform="translate(79 5)"
        d="M3 0h7v1h2v2h1v7h-1v2h-2v1h-7v-1h-2v-2h-1v-7h1v-2h2z"
      />
      <path
        className="garden-clouds"
        fill={cloud}
        d="M-2 21H7V18H12V16H20V18H25V20H33V22H-2ZM48 15H55V11H61V8H70V11H73V14H80V16H48ZM140 10H147V7H152V5H162V8H166V10H174V12H140ZM174 14H181V11H191V15H174Z"
      />
      <path fill={far} d={landscape[0]} />
      <path fill={near} d={landscape[1]} />
      {firs.map(([x, y, size]) => (
        <Pine key={x} x={x} y={y} size={size} color={pine} />
      ))}
      {cottage}
      <path fill={lawn} d={landscape[2]} />
      <path fill={green} d={landscape[3]} />
      {Array.from({ length: 12 }, (_, i) => (
        <Pine
          key={i}
          x={181 + ((i * 4) % 26)}
          y={18 + (i % 3) * 5}
          size={1.25}
          color={i > 5 ? bush : grass}
        />
      ))}
      {[52, 166].map((x) => (
        <g key={x} transform={'translate(' + x + ' 30)'}>
          <path
            fill="#b2703c"
            d="M0 2H25V4H0ZM0 6H25V8H0ZM2 0H4V10H2ZM11 0H13V10H11ZM20 0H22V10H20Z"
          />
          <path
            fill="#ffdda1"
            d="M0 2H25V3H0ZM0 6H25V7H0ZM2 0H3V10H2ZM11 0H12V10H11ZM20 0H21V10H20Z"
          />
        </g>
      ))}
      <path fill={lawn} d={landscape[4]} />
      <path fill={green} d={landscape[5]} />
      <path fill={grass} d={landscape[6]} />
      {Array.from({ length: 42 }, (_, i) => (
        <rect
          key={i}
          fill={i % 2 ? grass : lawn}
          x={(i * 37) % 200}
          y={40 + ((i * 11) % 6)}
          width="2"
          height="1"
        />
      ))}
      {[6, 15, 21, 38, 47, 81, 88, 100, 150, 158, 184, 193].map((x, i) => (
        <g key={x} transform={'translate(' + x + ' ' + (37 + (i % 3)) + ')'}>
          <path fill="#238349" d="M0 0v6h1v-3h2v-1h-2v-2z" />
          <path
            fill={['#ffdc48', '#ff9863', '#fffced'][i % 3]}
            d="M0 0h-2v-2h2v-2h2v2h2v2h-2v2h-2z"
          />
          <path fill="#ffa434" d="M0 0v-2h2v2z" />
        </g>
      ))}
      <path
        className="garden-sparkle"
        fill="#fffef2"
        d="M134 6h1v2h2v1h-2v2h-1v-2h-2v-1h2z M152 16h1v2h2v1h-2v2h-1v-2h-2v-1h2z M98 22h1v2h2v1h-2v2h-1v-2h-2v-1h2z M76 3h1v2h2v1h-2v2h-1v-2h-2v-1h2z"
      />
      <GardenAction playing={dusk} grass={grass} />
    </svg>
  )
})

function Pine({ x, y, size, color }: { x: number; y: number; size: number; color: string }) {
  return (
    <path
      transform={'translate(' + x + ' ' + y + ') scale(' + size + ')'}
      fill={color}
      d="M0 0h2v2h1v2h1v2h-1v1h1v2h1v2h-2v1h1v1h1v2h1v2h-10v-2h1v-2h1v-1h1v-1h-2v-2h1v-2h1v-1h-1v-2h1v-2h1z"
    />
  )
}
