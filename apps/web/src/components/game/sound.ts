type Note = [frequency: number, duration: number, glideTo?: number]

const cues = {
  start: [
    [294, 0.07],
    [440, 0.07],
    [587, 0.15],
  ],
  jump: [[260, 0.14, 640]],
  coin: [
    [784, 0.055],
    [988, 0.13],
  ],
  drop: [
    [392, 0.09, 523],
    [784, 0.17, 880],
  ],
  hit: [[185, 0.16, 65]],
  won: [
    [294, 0.09],
    [370, 0.09],
    [440, 0.09],
    [740, 0.1],
    [587, 0.32],
  ],
  lost: [
    [330, 0.13],
    [277, 0.13],
    [220, 0.28, 147],
  ],
} satisfies Record<string, Note[]>

// Call only from the sound toggle's user gesture.
export function createSound() {
  let context: AudioContext
  try {
    context = new AudioContext()
  } catch {
    return null
  }

  function close() {
    if (context.state !== 'closed') void context.close().catch(() => {})
  }

  if (context.state === 'suspended') void context.resume().catch(close)

  function play(cue: keyof typeof cues) {
    if (context.state === 'closed') return
    let at = context.currentTime
    for (const [frequency, duration, glideTo] of cues[cue]) {
      const tone = context.createOscillator()
      const envelope = context.createGain()
      const end = at + duration
      tone.type = 'triangle'
      tone.frequency.setValueAtTime(frequency, at)
      if (glideTo) tone.frequency.exponentialRampToValueAtTime(glideTo, end)
      envelope.gain.setValueAtTime(0, at)
      envelope.gain.linearRampToValueAtTime(0.075, at + 0.005)
      envelope.gain.exponentialRampToValueAtTime(0.0001, end)
      tone.connect(envelope).connect(context.destination)
      tone.start(at)
      tone.stop(end)
      at = end
    }
  }

  return { play, close }
}
