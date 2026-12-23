// The SVG uses a 200 × 48 pixel grid. All movement is sampled at 30 fps.
export const homeX = 123
export const cycle = 156
const halfJump = 10
const stops = [
  { id: 'near', x: 144, y: 18, bite: 16, takeoff: homeX, land: 142 },
  { id: 'right', x: 168, y: 12, bite: 56, takeoff: 147, land: 164 },
  { id: 'left', x: 97, y: 21, bite: 120, takeoff: 118, land: 100 },
]

const clamp = (n: number) => Math.min(1, Math.max(0, n))
const mix = (a: number, b: number, t: number) => Math.round(a + (b - a) * t)
const direction = (stop: (typeof stops)[number]) => Math.sign(stop.land - stop.takeoff)
const catchX = (stop: (typeof stops)[number]) => stop.x - 4 * direction(stop)

export interface GardenTime {
  frame: number
  returning: number
}

export const idle: GardenTime = { frame: 0, returning: 0 }

export function gardenFrame(start: number, elapsedMs: number, playing: boolean): GardenTime {
  const ticks = Math.floor((Math.max(0, elapsedMs) * 30) / 1000)
  if (playing) return { frame: (start + ticks) % cycle, returning: 0 }
  if (!start) return idle

  // Complete only a jump already in flight. Reserve eight frames to run home
  // so even the longest landing and return fit the ticket's 620 ms close.
  const jump = stops.find(({ bite }) => Math.abs(start - bite) < halfJump)
  const landing = jump ? jump.bite + halfJump : start
  const airTicks = Math.min(9, landing - start)
  if (ticks < airTicks) {
    return { frame: mix(start, landing, ticks / airTicks), returning: 0 }
  }
  const returning = (ticks - airTicks) / 8
  return returning >= 1 ? idle : { frame: landing, returning }
}

function run(from: number, to: number, progress: number) {
  const x = mix(from, to, progress)
  const stride = Math.abs(x - from)
  const step = x === from || x === to ? 0 : Math.round(2 * Math.sin((stride * Math.PI) / 7))
  return {
    x,
    facing: Math.sign(to - from) || 1,
    step,
    rise: 0,
    height: 36 - Math.abs(step),
    eating: false,
    happy: false,
  }
}

function sproutPose(frame: number) {
  let from = homeX
  let depart = 0
  for (const stop of stops) {
    const relative = frame - stop.bite
    if (relative < -14) return run(from, stop.takeoff, (frame - depart) / (stop.bite - 14 - depart))
    if (relative <= 18) {
      const facing = direction(stop)
      const airborne = clamp(1 - Math.abs(relative) / halfJump)
      const lift = airborne * (2 - airborne)
      const crouch = clamp(1 - Math.abs(Math.abs(relative) - 12) / 2)
      const apex = catchX(stop) - 5 * facing
      const base = relative < 0 ? stop.takeoff : stop.land
      return {
        x: mix(base, apex, airborne),
        facing,
        step: 0,
        rise: Math.round(8 * lift),
        height: 36 - Math.round(4 * lift + 5 * crouch),
        eating: relative >= -5 && relative <= 2,
        happy: relative > 2 && relative < 17,
      }
    }
    from = stop.land
    depart = stop.bite + 18
  }
  return run(from, homeX, (frame - depart) / (cycle - depart))
}

export function gardenPose({ frame, returning }: GardenTime) {
  const pose = sproutPose(frame)
  const sprout = returning ? run(pose.x, homeX, returning) : pose
  const coins = stops.map((stop, index) => {
    const pull = clamp((frame - stop.bite + 5) / 5)
    // Stagger the refill after the third catch. When closing, restore the
    // original coin only as the sprout clears its spot on the way home.
    const refill = Math.max(clamp((frame - 136 - index * 5) / 8), clamp(4 * returning - 3))
    const scale = Math.max(1 - pull, refill)
    const arc = direction(stop) * Math.round(4 * Math.sin(Math.PI * pull))
    const float = Math.round(Math.sin((frame * Math.PI) / 26 + index * Math.PI) * (1 - pull))
    return {
      id: stop.id,
      x: mix(stop.x, catchX(stop), pull * (1 - refill)) + arc,
      y: mix(stop.y, 24, pull * (1 - refill)) + float,
      scale,
    }
  })
  const impact = stops.find(({ bite }) => frame >= bite && frame < bite + 14)
  const progress = impact ? (frame - impact.bite + returning * 8) / 14 : 1
  const burst =
    impact && progress < 1 ? { x: catchX(impact), facing: direction(impact), progress } : null
  return { ...sprout, coins, burst }
}
