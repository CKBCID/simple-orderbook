import { World } from './World'
import { Cell } from './cells'
import { Brand, Sprout, Stamp, Type, at, cream, dark, fps, frames, gold, ink } from './kit'

// A wider title frame keeps the play control clear of the Cell and Sprout.
export function Cover() {
  const seconds = Math.floor(frames / fps)
  const duration = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
  const ground = 784
  return (
    <svg viewBox="0 0 1920 864" width="1920" height="864">
      <World frame={53} travel={490} ground={ground} />
      <defs>
        <linearGradient id="skyFade" x2="0" y2="1">
          <stop stopColor="#c3f1ec" />
          <stop offset="1" stopColor="#d9f7ef" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="1920" height="310" fill="url(#skyFade)" />
      <Brand x={424} y={89} s={2.2} />
      <Type x={1046} y={181} size={118} spacing={-4} weight={800}>
        Orderbook × CID
      </Type>
      <Type x={960} y={269} size={55} weight={600} spacing={-1}>
        How a trade settles on CKB
      </Type>
      <Sprout x={394} y={ground} s={22} t={0.83} running leap={56} />
      <ellipse cx={1484} cy={ground} rx={177} ry={19} fill={dark} opacity=".23" />
      <g transform={at(1484, 539, 1.56)}>
        <Cell kind="ask" t={0} showCid />
      </g>
      <g transform={at(960, 514)}>
        <circle cy={12} r={135} fill={dark} />
        <circle r={135} fill={gold} stroke={dark} strokeWidth={10} />
        <circle r={113} fill={ink} stroke={dark} strokeWidth={6} />
        <path d="M-30 -54 L57 0 L-30 54 Z" fill={cream} stroke={cream} strokeWidth={14} strokeLinejoin="round" />
      </g>
      <Stamp x={1800} y={778} w={166} h={78} size={49} text={duration} fill={dark} />
    </svg>
  )
}
