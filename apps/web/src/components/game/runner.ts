export const GROUND = 94
export const PLAYER_X = 44
export const MAX_LIVES = 3
const duration = 35
const gravity = 450
const jumpSpeed = 172

// Place pickups in time, so their spacing follows the acceleration from 72 to 110 px/s.
const distanceAt = (time: number) => 72 * time + (19 * time * time) / duration
export const FINISH = distanceAt(duration)

export type Item = { kind: 'coin' | 'spike' | 'drop'; x: number; y: number }
export type Effect = {
  kind: 'coin' | 'drop' | 'hit' | 'jump' | 'land'
  x: number
  y: number
  age: number
}
export interface Runner {
  distance: number
  time: number
  y: number
  vy: number
  jumps: number
  buffer: number
  lives: number
  coins: number
  drops: number
  score: number
  hurt: number
  status: 'running' | 'won' | 'lost'
  items: Item[]
  nextItem: number
  effects: Effect[]
}

function makeCourse() {
  const items: Item[] = []
  function add(kind: Item['kind'], time: number, height: number) {
    items.push({ kind, x: PLAYER_X + distanceAt(time), y: GROUND - height })
  }
  function arc(time: number, height: number) {
    for (const offset of [-0.2, 0, 0.2]) {
      add('coin', time + offset, height - (gravity * offset ** 2) / 2)
    }
  }

  arc(0.72, 40)
  add('spike', 1.525, 6)
  for (const time of [
    3.6, 5.4, 7.1, 11.25, 13, 17, 18.4, 20.6, 23.48, 25.2, 28.54, 30, 31.38, 32.6,
  ]) {
    add('spike', time, 6)
    arc(time, 40)
  }
  // A single well-timed jump clears a pair. A second jump reaches the high coins.
  for (const time of [9.55, 15.3, 22.15, 27.3, 34.1]) {
    add('spike', time - 0.12, 6)
    add('spike', time + 0.12, 6)
    arc(time, 71)
  }
  for (const time of [2.2, 8.23, 14, 19.5, 26.3, 30.7]) add('drop', time, 10)
  return items.sort((a, b) => a.x - b.x)
}

const course = makeCourse()

function spawn(run: Runner) {
  while (run.nextItem < course.length && course[run.nextItem].x <= run.distance + 264) {
    const item = course[run.nextItem++]
    run.items.push({ ...item, x: item.x - run.distance })
  }
}

export function createRunner(): Runner {
  const run: Runner = {
    distance: 0,
    time: 0,
    y: GROUND,
    vy: 0,
    jumps: 0,
    buffer: 0,
    lives: MAX_LIVES,
    coins: 0,
    drops: 0,
    score: 0,
    hurt: 0,
    status: 'running',
    items: [],
    nextItem: 0,
    effects: [],
  }
  spawn(run)
  return run
}

export function jump(run: Runner) {
  if (run.status !== 'running') return
  if (run.jumps === 2) {
    run.buffer = 0.1
    return
  }
  run.buffer = 0
  run.jumps++
  run.vy = -jumpSpeed
  run.effects.push({ kind: 'jump', x: PLAYER_X, y: run.y, age: 0 })
}

function collect(run: Runner, { kind, x, y }: Item) {
  if (kind === 'spike') {
    if (run.hurt > 0) return
    run.lives--
    run.hurt = 1
    if (!run.lives) run.status = 'lost'
    run.effects.push({ kind: 'hit', x: PLAYER_X, y: run.y - 8, age: 0 })
  } else {
    if (kind === 'coin') {
      run.coins++
      run.score += 10
    } else {
      run.drops++
      run.score += 50
      run.lives = Math.min(MAX_LIVES, run.lives + 1)
    }
    run.effects.push({ kind, x, y, age: 0 })
  }
}

// Called at a fixed 120 Hz. The UI owns pause, replay and the wall clock.
export function step(run: Runner, dt: number) {
  if (run.status !== 'running') return
  run.time = Math.min(duration, run.time + dt)
  const distance = distanceAt(run.time)
  const dx = distance - run.distance
  run.distance = distance
  run.hurt = Math.max(0, run.hurt - dt)
  run.buffer = Math.max(0, run.buffer - dt)
  run.effects = run.effects.filter((effect) => {
    effect.x -= dx
    effect.age += dt
    return effect.age < 0.45
  })

  if (run.jumps) {
    run.y += run.vy * dt + (gravity * dt * dt) / 2
    run.vy += gravity * dt
    if (run.y >= GROUND) {
      run.y = GROUND
      run.vy = run.jumps = 0
      run.effects.push({ kind: 'land', x: PLAYER_X, y: GROUND, age: 0 })
      if (run.buffer) jump(run)
    }
  }

  run.items = run.items.filter((item) => {
    item.x -= dx
    const radius = item.kind === 'spike' ? 10 : 11
    if ((item.x - PLAYER_X) ** 2 + (item.y - (run.y - 7)) ** 2 < radius ** 2) {
      collect(run, item)
      return false
    }
    return item.x >= -8
  })
  spawn(run)
  if (run.distance === FINISH && run.lives) {
    run.status = 'won'
    run.score += 100
  }
}
