import { describe, expect, it } from 'vitest'
import { cycle, gardenFrame, gardenPose, homeX, idle } from './gardenMotion'

describe('swap banner', () => {
  const poses = Array.from({ length: cycle }, (_, frame) => gardenPose({ frame, returning: 0 }))
  const home = gardenPose(idle)

  it('runs both ways and eats each coin once, with sparks at the mouth', () => {
    const catches = []
    for (const [index, pose] of poses.entries()) {
      expect(42 - pose.rise - pose.height).toBeGreaterThanOrEqual(0)
      expect(pose.x).toBeGreaterThanOrEqual(16)
      expect(pose.x).toBeLessThanOrEqual(184)
      if (pose.burst?.progress !== 0) continue

      const hit = pose.coins.findIndex(
        (coin, i) => coin.scale === 0 && poses[index - 1].coins[i].scale > 0,
      )
      const coin = pose.coins[hit]
      expect(pose).toMatchObject({ eating: true, rise: 8 })
      expect(coin).toMatchObject({ x: pose.x + 5 * pose.facing, y: 24 })
      expect(pose.burst).toMatchObject({ x: coin.x, facing: pose.facing })
      catches.push(coin.id)
    }
    expect(catches).toEqual(['near', 'right', 'left'])
    expect(poses.some((p) => p.x < homeX && p.facing === -1)).toBe(true)
    expect(poses.some((p) => p.x > homeX && p.facing === 1)).toBe(true)
    expect(poses.some((p) => p.coins.every((coin) => !coin.scale))).toBe(true)
    expect(gardenPose(gardenFrame(0, (cycle * 1000) / 30, true))).toEqual(home)
  })

  it('lands before running home and stops before the card closes from every frame', () => {
    poses.forEach((pose, start) => {
      const closing = (ms: number) => gardenPose(gardenFrame(start, ms, false))
      expect(closing(0)).toEqual(pose)
      let grounded = !pose.rise
      let previous = pose
      for (let ms = 34; ms <= 620; ms += 34) {
        const next = closing(ms)
        if (grounded) {
          expect(next.rise).toBe(0)
          expect(Math.abs(next.x - homeX)).toBeLessThanOrEqual(Math.abs(previous.x - homeX))
        }
        expect(Math.abs(next.x - previous.x)).toBeLessThanOrEqual(6)
        grounded = !next.rise
        previous = next
      }
      expect(closing(600)).toEqual(home)
      expect(closing(3000)).toEqual(home)
    })
  })
})
