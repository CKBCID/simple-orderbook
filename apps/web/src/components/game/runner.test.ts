import { describe, expect, it } from 'vitest'
import { createRunner, FINISH, GROUND, jump, PLAYER_X, step, type Runner } from './runner'

function advance(run: Runner, frames: number) {
  for (let i = 0; i < frames; i++) step(run, 1 / 120)
}

describe('sprout runner', () => {
  it('allows a second jump, rejects a third midair jump and buffers input near landing', () => {
    const run = createRunner()
    jump(run)
    advance(run, 46)
    expect(GROUND - run.y).toBeCloseTo(33, 0)
    jump(run)
    advance(run, 46)
    expect(GROUND - run.y).toBeCloseTo(66, 0)
    const { vy } = run
    jump(run)
    expect(run.vy).toBe(vy)
    advance(run, 60)
    expect(run.buffer).toBe(0)
    expect(run.jumps).toBe(2)
    jump(run)
    advance(run, 8)
    expect(run.jumps).toBe(1)
    expect(run.vy).toBeLessThan(0)
    expect(run.effects.some((effect) => effect.kind === 'land')).toBe(true)
  })

  it('consumes each pickup once, restores lost hearts and caps them at three', () => {
    const run = createRunner()
    run.lives = 2
    const pickup = { x: PLAYER_X, y: GROUND - 7 }
    run.items = [
      { kind: 'coin', ...pickup },
      { kind: 'drop', ...pickup },
      { kind: 'drop', ...pickup },
    ]
    advance(run, 10)
    expect(run).toMatchObject({ coins: 1, drops: 2, score: 110, lives: 3 })
    expect(run.effects).toHaveLength(3)
    advance(run, 50)
    expect(run.effects).toHaveLength(0)
  })

  it('protects against paired spikes, ends idle runs and starts each round fresh', () => {
    const run = createRunner()
    const spike = { kind: 'spike', x: PLAYER_X, y: GROUND - 6 } as const
    run.items = [{ ...spike }, { ...spike, x: PLAYER_X + 20 }]
    advance(run, 60)
    expect(run.lives).toBe(2)
    expect(run.hurt).toBeGreaterThan(0)
    const idle = createRunner()
    advance(idle, 120 * 10)
    expect(idle).toMatchObject({ status: 'lost', lives: 0 })
    const finished = structuredClone(idle)
    jump(idle)
    advance(idle, 120)
    expect(idle).toEqual(finished)
    expect(createRunner().items[0].x).toBeGreaterThan(75)
  })

  it('can finish the actual course without taking a hit, including every double spike', () => {
    const run = createRunner()
    for (let frame = 0; frame < 36 * 120; frame++) {
      const spike = run.items.find((item) => item.kind === 'spike' && item.x > PLAYER_X)
      if (run.y === GROUND && spike && spike.x - PLAYER_X < 27) jump(run)
      step(run, 1 / 120)
      if (run.hurt > 0) throw new Error('Unexpected hit at ' + run.time)
    }
    expect(run).toMatchObject({ distance: FINISH, status: 'won', lives: 3 })
    expect(run.coins).toBeGreaterThan(20)
    expect(run.score).toBe(run.coins * 10 + run.drops * 50 + 100)
  })
})
