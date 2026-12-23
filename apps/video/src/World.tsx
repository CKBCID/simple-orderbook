import * as React from 'react'

// The map is 240 pixels wide. Round the offset once, before repeating a strip,
// so that adjacent tiles meet exactly even when the camera changes speed.
const unit = 8
const width = 240 * unit
const shift = (distance: number) => ((Math.round(distance) % width) + width) % width

function Strip({ distance, children }: { distance: number; children: React.ReactNode }) {
  const tile = React.useId()
  return (
    <g transform={`translate(${-shift(distance)} 0) scale(${unit})`}>
      <g id={tile}>{children}</g>
      <use href={`#${tile}`} x={240} />
    </g>
  )
}

const clouds = (
  <path
    fill="#ffffed"
    d="M4 25h6v-2h3v-3h3v-2h9v2h3v3h3v-1h4v2h4v2H4Z
       M55 12h5v-2h3V9h5v1h3v2h5v1H55Z M46 31h11v1H46Z
       M142 21h5v-2h3v-2h7v1h3v2h5v1h4v1h-27Z
       M189 16h6v-2h4v-3h4V9h7v2h3v2h2v1h6v2h5v1h-37Z
       M216 26h13v1h-13Z M101 42h7v1h-7Z"
  />
)

const fir =
  'M-1 0v-3h-5v-2h1v-2h2v-2h-2v-1h1v-2h2v-1h-1v-2h1v-2h1v-2h2v2h1v2h1v2H2v1h2v2h1v1H3v2h2v2h1v2H1v3Z'
const trees = [
  [9, 1.4],
  [22, 0.85],
  [40, 0.6],
  [65, 0.85],
  [73, 0.5],
  [129, 0.65],
  [155, 0.55],
  [174, 0.95],
  [183, 0.6],
  [213, 0.9],
  [227, 1.5],
]

const meadow = (
  <>
    <path fill="#91d899" d="M0 0v-9h12v2h17v1h19v1h37v1h27v-2h23v1h23v-2h19v1h29v-2h21v-2h13V0Z" />
    {trees.map(([x, scale]) => (
      <g key={x} transform={`translate(${x} -2) scale(${scale})`}>
        <path fill="#5eb889" d={fir} />
        <path
          fill="#83d595"
          d="M-1-19h2v2H0v2h-1v2h-2v-2h1v-2h1ZM-2-12h2v1h-1v1h-1v1h-3v-1h1v-2ZM-3-7h3v1h-2v1h-2v2h-2v-2h1v-2Z"
        />
      </g>
    ))}
    <path
      fill="#69bf79"
      d="M0 0v-5h6v-2h8v2h4v2h13v-1h9v2h15v1h20v-2h9v1h19v1h22v-1h19v-2h6v-1h4v2h6v1h14v-2h14v2h18v-4h4v-2h7v2h6v2h17v4Z"
    />
    <path fill="#acf18a" d="M6 -7h8v1H6ZM31 -4h7v1h-7ZM76 -3h6v1h-6ZM150 -5h3v1h-3ZM210 -8h7v1h-7Z" />
  </>
)

function Grass({ frame }: { frame: number }) {
  const breeze = Math.sin(frame * 0.087)
  return (
    <>
      <path
        fill="#418e59"
        d="M3 0v-2h2v-1h1v3ZM30 0v-3h1v2h2v1ZM90 0v-1h2v-1h1v2ZM146 0v-2h1v1h2v1ZM213 0v-1h1v-2h1v3ZM235 0v-3h1v1h2v2Z"
      />
      <g transform={`skewX(${breeze * 9})`}>
        <path
          fill="#378b51"
          d="M16 0v-5h1v3h2v1h-2v1ZM23 0v-1h-2v-1h2v-2h1v4ZM59 0v-4h1v2h2v1h-2v1ZM180 0v-2h-1v-1h1v-2h1v5ZM222 0v-3h1v3Z"
        />
        <path fill="#ff9672" d="M15-6h3v2h-3ZM179-6h3v2h-3Z" />
        <path fill="#ffdb51" d="M16-6h1v1h-1ZM22-5h3v2h-3ZM180-6h1v1h-1ZM221-4h3v2h-3Z" />
        <path fill="#fffce5" d="M23-5h1v1h-1ZM58-5h3v2h-3ZM222-4h1v1h-1Z" />
      </g>
    </>
  )
}

function Butterfly({ frame, x, y }: { frame: number; x: number; y: number }) {
  const t = frame / 30
  const dx = 68 * Math.sin(t * 1.49) + 25 * Math.sin(t * 3.15)
  const dy = 29 * Math.sin(t * 2.3) + 14 * Math.cos(t * 3.9)
  const folded = Math.sin(t * 25) < 0
  return (
    <g transform={`translate(${Math.round(x + dx)} ${Math.round(y + dy)}) scale(5)`}>
      <path fill="#32674c" d="M-1-1h2v3h-2Z" />
      <path
        fill="#f08a51"
        d={folded ? 'M-2-3h1v4h-1ZM1-3h1v4H1Z' : 'M-5-2h3v1h1v3h-3V1h-1ZM2-2h3v3H4v1H1v-3h1Z'}
      />
      <path fill="#ffdf75" d={folded ? 'M-1-3h2v1h-2Z' : 'M-4-1h2v2h-2ZM2-1h2v2H2Z'} />
    </g>
  )
}

const cavern = (
  <>
    <path
      fill="#17483e"
      d="M0 0v-27h5v4h3v5h3v6h16v3h20v-6h4v-7h3v-3h2v10h4v4h13v4h22v-3h23v-5h4v-6h4v10h9v2h24v3h25v-6h19v-7h5v-9h3v9h3v6h8v3h14v-8h4V0Z"
    />
    <path
      fill="#0c302d"
      d="M0 0v-9h12v2h19v3h19v1h19v-3h9v-4h6v-1h7v4h11v3h28v1h10v-2h18v-3h9v-1h5v4h16v2h23v-4h5v-3h8v-3h8v4h8V0Z"
    />
    <path fill="#245b4b" d="M0-9h10v1H0ZM78-10h6v1h-6ZM85-11h6v1h-6ZM159-8h7v1h-7ZM224-13h8v1h-8Z" />
  </>
)

const vault = (
  <>
    <path
      fill="#0c302c"
      d="M0 0h240v10h-8v7h-2v-4h-3v-4h-13v4h-5v-3h-6v-3h-17v3h-4V6h-24v-2h-21v3h-7V5H95v2h-8V5H65v2H49v3h-4V7H29v5h-5v-2h-6v7h-3v5h-2v-7h-3v-5H0Z"
    />
    <path
      fill="#082622"
      d="M0 0h240v5h-4v6h-2V6h-12v3h-3V6h-9v1h-9V4h-24v2h-7V3h-31v1h-9V2H80v2H65v1H50v-2H36v4h-4V5H21v2h-7v4H9V7H0Z"
    />
  </>
)

const crystals = [
  [15, 1.6],
  [29, 0.65],
  [72, 0.75],
  [151, 0.5],
  [194, 0.8],
  [218, 1.7],
  [231, 0.6],
]

function Gems({ frame }: { frame: number }) {
  return crystals.map(([x, size], i) => (
    <g key={x} transform={`translate(${x} 0) scale(${size})`}>
      <path fill="#155648" d="M-6 0v-5h1v-1h1v1h1v-5h1v-1h1v-1h1v1h1v1h1v6h1v-3h1v-1h1v1h1v7Z" />
      <path fill="#299776" d="M-3 -3v-7h1v-1h1v-1h1v7h-1v1h-1v1ZM3-1v-6h1v-1h1v6H4v1ZM-6-2v-3h1v-1h1v4Z" />
      <path fill="#6be5a4" d="M-3 -8v-2h1v-1h1v-1h1v2h-1v1h-1v1ZM3 -6v-1h1v-1h1v1H4v1ZM-6-4v-1h1v1Z" />
      <path
        fill="#c8ffe4"
        opacity={Math.max(0, Math.sin(frame * 0.09 + i * 4) * 4 - 3)}
        d="M-2 -10h2v1h-2ZM3-7h1v1H3Z"
      />
    </g>
  ))
}

function Floor({ dark }: { dark: boolean }) {
  return (
    <>
      <rect width={240} height={140} fill={dark ? '#092524' : '#173d33'} />
      <rect width={240} height={5} fill={dark ? '#1e655a' : '#539e59'} />
      <rect width={240} height={2} fill={dark ? '#379483' : '#9cdd5f'} />
      <rect width={240} height={1} fill={dark ? '#54b39a' : '#d3f765'} />
      <path
        fill={dark ? '#12433e' : '#317254'}
        d="M0 4h12v1h9v-2h6v1h16v1h19v-1h18v1h22V4h9V3h12v2h27V4h6v1h32V3h5v1h15v1h19V4h13v4h-11V7h-9V6h-18v2h-7v1h-6V7h-11V6h-25v1h-17v1h-20V6h-15v1H89v2H76V7H64V6H51v1H37V6H27v2H16V7H0Z"
      />
      <path
        fill={dark ? '#0f3531' : '#214e40'}
        d="M4 7h10v2H9v2H4ZM16 12h4v2h-4ZM58 10h6v2h-6ZM72 14h3v1h-3ZM105 7h14v2h-5v2h-9ZM155 10h5v1h-5ZM182 7h6v3h-6ZM214 12h8v2h-8ZM232 8h8v3h-8Z"
      />
    </>
  )
}

function Lights({ frame, ground, dark }: { frame: number; ground: number; dark: boolean }) {
  return Array.from({ length: dark ? 17 : 8 }, (_, i) => {
    const t = frame / 30 + i * 12
    const twinkle = Math.max(0, Math.sin(t * 2.1))
    const dx = 50 + ((i * 151) % 304) + 40 * Math.cos(t * 0.89)
    const x = Math.round(i % 2 ? width - dx : dx)
    const y = Math.round(ground - 138 - ((i * 179) % 520) + 29 * Math.sin(t))
    return (
      <g key={i} transform={`translate(${x} ${y})`} opacity={dark ? 0.3 + 0.6 * twinkle : twinkle * 0.65}>
        {dark && <rect x={-10} y={-10} width={20} height={20} fill="#c1fb7e" opacity={0.15} />}
        <path
          fill={dark ? '#e5ff96' : '#5db892'}
          d={twinkle > 0.89 ? 'M-3-10h6v7h7v6H3v7h-6V3h-7v-6h7Z' : 'M-3-3h6v6h-6Z'}
        />
      </g>
    )
  })
}

type WorldProps = { frame: number; night?: number; travel?: number; ground?: number }

export const World = ({ frame, night = 0, travel = 0, ground = 866 }: WorldProps) => {
  const sky = React.useId()
  const cave = React.useId()
  return (
    <g shapeRendering="crispEdges">
      <defs>
        <linearGradient id={sky} x2="0" y2="1">
          <stop stopColor="#c3f1ec" />
          <stop offset=".48" stopColor="#e5faf0" />
          <stop offset=".8" stopColor="#f7f9d5" />
        </linearGradient>
        <linearGradient id={cave} x2="0" y2="1">
          <stop stopColor="#0b2728" />
          <stop offset=".53" stopColor="#10362f" />
          <stop offset=".9" stopColor="#1c5845" />
        </linearGradient>
      </defs>
      {night < 1 && (
        <g>
          <rect width={width} height={1080} fill={`url(#${sky})`} />
          <Strip distance={travel * 0.07 - frame * 0.48}>{clouds}</Strip>
          <g transform={`translate(0 ${ground})`}>
            <Strip distance={travel * 0.15}>
              <path
                fill="#c0ebcc"
                d="M0 0v-29h6v-3h7v-2h10v3h7v4h6v4h7v2h9v4h21v-4h10v-2h13v3h7v3h9v2h12v-1h16v-3h12v-2h10v-3h13v3h10v3h17v-4h6v-3h5v-3h7v-4h8v2h8v1h4V0Z"
              />
            </Strip>
            <Strip distance={travel * 0.3}>
              <path
                fill="#a7dfb7"
                d="M0 0v-13h16v-2h10v-2h7v-2h15v2h8v3h20v4h18v-2h15v-1h9v-3h11v-3h12v2h8v3h12v2h20v-4h13v-2h14v-2h8v2h12v5h12V0Z"
              />
            </Strip>
            <Strip distance={travel * 0.52}>{meadow}</Strip>
            <Strip distance={travel}>
              <Grass frame={frame} />
              <Floor dark={false} />
            </Strip>
          </g>
          <Butterfly frame={frame} x={200} y={ground - 143} />
          <Butterfly frame={frame + 72} x={1690} y={ground - 184} />
          <Lights frame={frame} ground={ground} dark={false} />
        </g>
      )}
      {night > 0 && (
        <g opacity={night}>
          <rect width={width} height={1080} fill={`url(#${cave})`} />
          <Strip distance={travel * 0.18}>{vault}</Strip>
          <g transform={`translate(0 ${ground})`}>
            <Strip distance={travel * 0.35}>{cavern}</Strip>
            <Strip distance={travel}>
              <Gems frame={frame} />
              <Floor dark />
            </Strip>
          </g>
          <Lights frame={frame} ground={ground} dark />
        </g>
      )}
    </g>
  )
}
