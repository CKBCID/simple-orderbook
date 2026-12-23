import { butterfly, drop, folded, leaves, sprout } from '../sproutArt'
import { FINISH, GROUND, PLAYER_X, type Runner } from './runner'

const ink: Record<string, string> = {
  o: '#073c2a',
  g: '#138f40',
  l: '#d4ff50',
  h: '#84dc10',
  d: '#233124',
  w: '#fffde5',
  y: '#ffeb46',
  a: '#ffa32e',
  b: '#ff7a36',
  r: '#a04919',
  q: '#ef4660',
  k: '#0d5384',
  s: '#5accff',
  x: '#672636',
  p: '#ff5352',
}

const coin = [
  '..rrrr..',
  '.ryyyyr.',
  'rywwyyar',
  'rywyayar',
  'rywyayar',
  'ryyyayar',
  '.ryyaar.',
  '..rrrr..',
]
const spike = [
  '......x......',
  '..x..xpx..x..',
  '..xxxpppxxx..',
  '..xppbppppx..',
  '.xpbwppppppx.',
  '.xppxxpppxxx.',
  'xpppwxxpxxwpx',
  '.xppwwxpxwwx.',
  '.xqpppppppqx.',
  '..xqqppppqx..',
  '..xxxqqqxxx..',
  '..x..xxx..x..',
]
const house = [
  '............oo...',
  '............or...',
  '......ooo...oo...',
  '.....oyaao..oo...',
  '....oybaaaoooo...',
  '...oybbbbbaaoo...',
  '..oybbbbbbbbao...',
  '.oybbbbbbbbbbao..',
  'oyyyyyyyyyyyyyao.',
  'oooooooooooooooo.',
  '.owwwwwwwwwwwwo..',
  '.owooowwooowwwo..',
  '.owoyowworaowwo..',
  '.owooowworrowwo..',
  '.owwwwwworyowwo..',
  '.owwwwwworrowwo..',
  '.oooooooooooooo..',
]

const glyphs: Record<string, number[]> = {
  S: [15, 16, 16, 14, 1, 1, 30],
  P: [30, 17, 17, 30, 16, 16, 16],
  R: [30, 17, 17, 30, 20, 18, 17],
  O: [14, 17, 17, 17, 17, 17, 14],
  U: [17, 17, 17, 17, 17, 17, 14],
  T: [31, 4, 4, 4, 4, 4, 4],
  N: [17, 25, 25, 21, 19, 19, 17],
}

// A deliberately low-resolution drawing buffer keeps pixels square at every screen size.
export function drawGame(
  c: CanvasRenderingContext2D,
  run: Runner,
  night: boolean,
  intro: number | null,
) {
  const { sin, cos, round, floor } = Math
  const t = intro ?? run.time
  const distance = run.distance
  const rect = (x: number, y: number, w: number, h: number, color: string) => {
    c.fillStyle = color
    c.fillRect(round(x), round(y), w, h)
  }
  function sprite(x: number, y: number, rows: string[], scale = 1) {
    rows.forEach((row, j) => {
      for (let i = 0; i < row.length; i++)
        if (row[i] !== '.') rect(x + i * scale, y + j * scale, scale, scale, ink[row[i]])
    })
  }
  function sparkle(x: number, y: number, color: string, size = 1) {
    rect(x - size, y, 2 * size + 1, 1, color)
    rect(x, y - size, 1, 2 * size + 1, color)
    rect(x, y, 1, 1, ink.w)
  }
  function repeat(length: number, shift: number, paint: (x: number) => void) {
    for (let x = (-round(shift) % length) - length; x < 256; x += length) paint(x)
  }
  const sky = c.createLinearGradient(0, 0, 0, 80)
  sky.addColorStop(0, night ? '#223575' : '#55c6ce')
  sky.addColorStop(0.78, night ? '#a992c7' : '#e4ffda')
  c.fillStyle = sky
  c.fillRect(0, 0, 256, 112)
  for (let i = 0; i < 6; i++) {
    const r = [4, 7, 9, 10, 11, 12][i]
    rect(232 - r, 12 + i * 2, r * 2, 24 - i * 4, night ? '#fff9d6' : '#fffbb8')
  }
  for (let i = 0; i < 26; i++) {
    const x = (23 + i * 93) % 256,
      y = (8 + i * 39) % 58
    if (night || i % 4 === 0) sparkle(x, y, ink.w, sin(t * 3 + i) > 0.52 ? 1 : 0)
  }
  const cloud = night ? '#928cbd' : '#fffdeb'
  repeat(144, distance * 0.07 + t * 2, (x) => {
    for (const [left, y, w] of [
      [2, 28, 48],
      [61, 11, 24],
      [104, 38, 36],
    ]) {
      const a = x + left
      rect(a, y, w, 2, cloud)
      rect(a + 5, y - 3, w - 10, 3, cloud)
      rect(a + 9, y - 6, w - 18, 3, cloud)
      if (w > 30) {
        rect(a + 11, y - 9, 12, 3, cloud)
        rect(a + 13, y - 11, 7, 2, cloud)
      }
      rect(a - 6, y + 1, 4, 1, cloud)
      rect(a + w + 3, y - 1, 7, 1, cloud)
    }
  })

  // Distant rolling hills, a pine wood, then the meadow beside the path.
  for (const [speed, y, color] of [
    [0.13, 57, night ? '#706eab' : '#87d6be'],
    [0.22, 65, night ? '#50568b' : '#4eb49b'],
    [0.33, 73, night ? '#373f70' : '#288876'],
  ] as const) {
    const scroll = round(distance * speed)
    for (let i = -(scroll % 3); i < 256; i += 3) {
      const u = i + scroll + y * 8
      const top = round(y + 7 * cos(u * 0.052) + 2 * sin(0.14 * u))
      rect(i, top, 3, 90 - top, color)
    }
  }
  function pine(x: number, y: number, height: number) {
    const left = night ? '#29556b' : '#328463'
    const right = night ? '#1c3a55' : '#1e694c'
    rect(x - 1, y - 7, 3, 7, right)
    for (let row = 0; row < height - 4; row += 2) {
      const w = 1 + floor(row * 0.27 + (row % 8) * 0.3)
      rect(x - w, y - height + row, w, 2, left)
      rect(x, y - height + row, w, 2, right)
    }
  }
  repeat(154, distance * 0.4, (x) => {
    for (const [i, h] of [
      [1, 25],
      [11, 40],
      [22, 29],
      [30, 18],
      [66, 13],
      [73, 19],
      [119, 16],
      [127, 11],
    ])
      pine(x + i, 78, h)
  })
  rect(0, 76, 256, 18, night ? '#44746c' : '#93d85c')
  rect(0, 76, 256, 3, night ? '#74a77f' : '#caee78')
  repeat(330, distance * 0.4, (x) => {
    sprite(x + 198, 59, house)
    for (let j = 0; j < 3; j++) {
      const rise = (t * 6 + j * 5) % 15
      rect(x + 210 - floor(rise / 3), 58 - rise, 3, 2, cloud)
    }
  })
  repeat(79, distance * 0.72 + 8, (x) => {
    rect(x + 3, 81, 35, 2, '#b8814b')
    rect(x + 3, 81, 35, 1, '#ffe194')
    for (let i = 5; i < 38; i += 10) {
      rect(x + i, 79, 2, 8, '#ad6634')
      rect(x + i, 79, 1, 7, '#ffe493')
    }
    for (let j = 0; j < 4; j++) {
      const a = x + j * 19
      const y = 85 + ((j * 3) % 6)
      rect(a, y, 7, 1, night ? '#306451' : '#67b855')
      rect(a + 8, y - 1, 3, 1, night ? '#68a672' : '#caf567')
      rect(a + 12, y - 3, 1, 4, '#398b55')
      sparkle(a + 12, y - 3, j % 2 ? '#ff9861' : '#ffea63')
    }
  })
  // The finish cottage enters the actual play field just before the trail ends.
  const home = PLAYER_X + FINISH - distance + 12
  if (home < 256) {
    sprite(home, 60, house, 2)
    sprite(home + 9, 51 + sin(t * 4), ['.qq.qq.', 'qqqqqqq', '.qqqqq.', '..qqq..', '...q...'])
  }
  rect(0, GROUND, 256, 18, '#663c31')
  rect(0, GROUND, 256, 2, '#164b33')
  rect(0, GROUND + 1, 256, 2, '#c1f453')
  rect(0, GROUND + 3, 256, 2, '#77c338')
  rect(0, GROUND + 5, 256, 2, '#2d7239')
  rect(0, GROUND + 8, 256, 8, '#a76442')
  repeat(32, distance, (x) => {
    rect(x, 92, 2, 2, '#2d7239')
    rect(x + 3, 91, 1, 3, '#2d7239')
    rect(x + 8, 96, 4, 2, '#8dcc3b')
    rect(x + 21, 97, 6, 2, '#b6eb50')
    for (let i = 0; i < 4; i++) {
      const y = i % 2
      rect(x + i * 8, 99, 4, 3 + y, '#2d7239')
      rect(x + i * 8 + 4, 103 + 3 * y, 3, 2, '#77432f')
      rect(x + i * 8, 106 - 2 * y, 3, 1, '#d59356')
    }
  })
  if (intro === null) rect(0, 110, round((256 * distance) / FINISH), 2, ink.l)

  for (const { kind, x, y } of run.items) {
    if (kind === 'spike') sprite(x - 6, y - 6, spike)
    else {
      const top = y - 4 + sin(t * 5 + x * 0.08)
      if (kind === 'drop') sprite(x - 3, top, drop)
      else if (cos(t * 7 + x * 0.03) > 0.75)
        sprite(x - 2, top, ['.rr.', 'ryar', 'rwyr', 'ryar', 'ryar', 'ryar', 'ryar', '.rr.'])
      else sprite(x - 4, top, coin)
      sparkle(x + 5, top - 1, ink.w, sin(t * 6 + x) > 0 ? 1 : 0)
    }
  }
  const stride = floor(t * 12) % 4
  const gait = run.jumps ? 2 : intro !== null ? 0 : [0, 1, 0, -1][stride]
  const bounce = intro !== null ? round(sin(t * 5)) : run.jumps ? 0 : stride % 2
  const x = PLAYER_X,
    y = round(run.y)
  rect(x - 7, GROUND, 14, 1, ink.o)
  if (run.hurt > 0 && floor(run.hurt * 10) % 2) c.globalAlpha = 0.48
  rect(x - 4 - gait, y - 2, 3, 2, ink.o)
  rect(x + 1 + gait, y - 2, 3, 2, ink.o)
  sprite(x - 7, y - 12 - bounce, sprout(t % 4 > 3.84, run.status === 'won'))
  sprite(x - 4 + round(sin(t * 10)), y - 14 - bounce, leaves)
  c.globalAlpha = 1
  for (const effect of run.effects) {
    const f = effect.age / 0.45
    const dust = effect.kind === 'jump' || effect.kind === 'land'
    const color = effect.kind === 'hit' ? ink.q : effect.kind === 'drop' ? ink.s : ink.y
    c.globalAlpha = 1 - f * f
    for (let i = 0; i < 7; i++) {
      const r = 3 + f * 15
      const a = effect.x + r * cos(i * 0.9)
      const b = effect.y + r * sin(i * 0.9) * 0.65 - 5 * f
      if (dust) rect(a, effect.y - (r * i) / 30, 2, 1, ink.w)
      else sparkle(a, b, color, i % 2)
    }
  }
  c.globalAlpha = 1

  if (intro !== null) {
    const wings = sin(t * 14) > 0 ? folded : butterfly
    sprite(55 + sin(t * 2) * 4 - wings[0].length / 2, 66 + sin(t * 4) * 2, wings)
    const top = 17 + round(sin(t * 2))
    // Three passes draw the shadow, keyline and two-tone face of the title.
    for (const pad of [3, 2, 0]) {
      let left = 45
      for (const letter of 'SPROUT RUN') {
        if (letter === ' ') {
          left += 7
          continue
        }
        glyphs[letter].forEach((bits, row) => {
          for (let i = 0; i < 5; i++) {
            if (!(bits & (16 >> i))) continue
            const color =
              left < 153 ? (row < 4 ? '#ffffe5' : '#caff75') : row < 4 ? '#ffef52' : '#ffb635'
            rect(
              left + i * 3 - pad,
              top + row * 3 - pad + (pad === 3 ? 2 : 0),
              3 + pad * 2,
              3 + pad * 2,
              pad ? ink.o : color,
            )
          }
        })
        left += 18
      }
    }
    rect(98, top - 5, 2, 5, ink.g)
    sprite(90, top - 8, leaves, 2)
    for (const [i, j] of [
      [34, 0],
      [26, 11],
      [222, 22],
      [217, 7],
    ])
      sparkle(i, top + j, ink.w, 2 + round(sin(t * 3 + i)))
  }
}
