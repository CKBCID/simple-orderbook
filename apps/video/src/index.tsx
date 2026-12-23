import {
  AbsoluteFill,
  Audio,
  Composition,
  registerRoot,
  Sequence,
  Still,
  staticFile,
  useCurrentFrame,
} from 'remotion'
import cues from './cues.json'
import {
  Brand,
  Sprout,
  Type,
  dark,
  ink,
  cream,
  mint,
  start as s,
  frames,
  fps,
  ease,
  jump,
  lerp,
  at,
  Stamp,
  gold,
} from './kit'
import { World } from './World'
import { Sources, Sign, Propose } from './orders'
import { Replacements, Verifier } from './settlement'
import { Market } from './market'
import { Workshop } from './workshop'
import { Cover } from './Cover'

function Guide({ t }: { t: number }) {
  // Keep the sprout on the ground and clear of the order's path.
  const stops = [
    [0, 147],
    [1.6, 310],
    [s.mint + 0.3, 310],
    [s.mint + 2.49, 625],
    [s.bind + 1, 817],
    [s.bid, 817],
    [s.bid + 1.78, 1250],
    [s.read + 0.48, 1250],
    [s.match + 1.45, 1220],
    [s.submit - 0.25, 1220],
    [s.submit + 2.37, 822],
    [s.verify + 2.6, 822],
    [s.inputs + 2, 711],
    [s.pay - 0.24, 711],
    [s.pay + 1, 759],
    [s.fees - 0.37, 759],
    [s.fees + 0.72, 747],
    [s.remainder - 0.2, 747],
    [s.remainder + 1.09, 591],
    [s.open, 591],
    [s.open + 2.45, 642],
    [s.wide, 642],
    [s.wide + 1.82, 961],
    [s.levels - 0.45, 961],
    [s.levels + 1.31, 655],
    [s.depth, 655],
    [s.depth + 1.9, 1220],
    [s.configure - 0.24, 1220],
    [s.configure + 1.5, 901],
    [s.rules, 901],
    [s.rules + 1.71, 1136],
    [s.discover - 0.4, 1136],
    [s.discover + 2.81, 1389],
    [s.batch - 0.14, 1389],
    [s.batch + 2.24, 924],
    [s.propose, 924],
    [s.propose + 2.71, 978],
    [s.refresh + 0.66, 978],
    [s.refresh + 2.69, 1320],
    [s.outro, 1320],
    [s.outro + 3.23, 960],
  ]
  const k = stops.findLastIndex(([when]) => when <= t)
  const [from, x] = stops[k],
    [to, target] = stops[k + 1] ?? [from + 1, x]
  const p = ease(t, from, to - from)
  const run = Math.abs(target - x) > 37 && p > 0.008 && p < 0.992
  const leap =
    78 * jump(t, s.mint + 1.85, 0.66) +
    75 * jump(t, s.bind + 1.44, 0.6) +
    82 * jump(t, s.submit + 2.49, 0.83) +
    48 * jump(t, s.verify + 3.31, 0.63) +
    86 * jump(t, s.open + 1.83, 0.66) +
    63 * jump(t, s.wide + 0.48, 0.81) +
    80 * jump(t, s.outro + 3.61, 0.85)
  const flip = run ? target < x : (t > s.bid + 1.43 && t < s.submit + 1.23) || (t >= s.wide && x > 1000)
  return (
    <Sprout
      t={t}
      s={7.35}
      x={lerp(x, target, p)}
      y={866}
      running={run}
      leap={leap}
      happy={(t > s.open + 1.87 && t < s.wide) || t > s.outro + 3.61}
      face={flip ? -1 : 1}
    />
  )
}

function Film() {
  const frame = useCurrentFrame()
  const t = frame / fps
  const night =
    ease(t, s.submit + 0.26, 2.7) * (1 - ease(t, s.remainder + 0.64, 2.3)) +
    ease(t, s.propose + 1.22, 1.63) * (1 - ease(t, s.refresh + 0.28, 1.48))
  const dev = t >= s.wide
  const travel =
    22 * t +
    495 * ease(t, 1.1, 5.5) +
    198 * ease(t, s.bid - 0.7, 1.92) +
    546 * ease(t, s.submit, 3.05) +
    527 * ease(t, s.remainder, 2.85) +
    550 * ease(t, s.wide, 2.42) +
    412 * ease(t, s.configure, 2.38) +
    543 * ease(t, s.propose, 2.74) +
    421 * ease(t, s.refresh, 2.12)
  return (
    <AbsoluteFill style={{ backgroundColor: dark }}>
      <Audio src={staticFile('narration.wav')} />
      {/* Paint the world and its Cells together for every frame. Reusing the
          background can leave gaps where a moving Cell crosses a raster tile. */}
      <svg key={frame} width={1920} height={1080} viewBox="0 0 1920 1080">
        <World frame={frame} ground={866} travel={travel} night={night} />
        <g transform={at(63, 43)} opacity={(1 - night) * (1 - ease(t, s.outro - 0.31, 0.56))}>
          <Brand x={0} y={-3} s={1.05} />
          <Type x={88} y={33} size={40} align="start" fill={ink}>
            Orderbook × CID
          </Type>
        </g>
        <g
          transform={at(1680, 62)}
          opacity={
            (dev ? 1 : 1 - night) *
            (1 - ease(t, s.outro - 0.38, 0.56)) *
            (1 - ease(t, s.wide - 0.38, 0.37) + ease(t, s.wide, 0.48))
          }
        >
          <Stamp
            w={dev ? 340 : 270}
            h={57}
            size={31}
            text={dev ? '02   Developer view' : '01   Trader view'}
            fill={dev ? gold : ink}
            color={dev ? dark : cream}
          />
        </g>
        <g opacity={1 - ease(t, s.mint - 0.42, 0.5)}>
          <Type x={960} y={122} size={68} spacing={-1.6}>
            One order, two CKB
          </Type>
        </g>
        {t < s.mint + 1.9 && <Sign t={t} />}
        {t < s.verify + 0.42 && <Propose t={t} />}
        {t < s.pay + 1.2 && <Sources t={t} />}
        {!dev && <Replacements t={t} />}
        {t > s.submit + 1.65 && t < s.pay + 1 && <Verifier t={t} />}
        {dev && <Market t={t} />}
        {t > s.configure - 0.5 && <Workshop t={t} />}
      </svg>
      <svg width={1920} height={1080} viewBox="0 0 1920 1080" style={{ position: 'absolute', inset: 0 }}>
        <rect y={909} width={1920} height={171} fill={dark} />
        {cues.map((c) => (
          <Sequence key={c.scene} layout="none" name={c.en} from={c.start} durationInFrames={c.frames}>
            <Type x={960} y={979} fill={cream} size={48} weight={650}>
              {c.zh}
            </Type>
            <Type x={960} y={1041} fill={mint} size={39} weight={550}>
              {c.en}
            </Type>
          </Sequence>
        ))}
      </svg>
      {/* Isolate the sprite from the moving SVG background so Chrome repaints
          it reliably when the scene changes from daylight to the cave. */}
      <svg
        width={1920}
        height={909}
        viewBox="0 0 1920 909"
        style={{ position: 'absolute', inset: 0, transform: 'translateZ(0)', pointerEvents: 'none' }}
      >
        <Guide key={frame} t={t} />
      </svg>
    </AbsoluteFill>
  )
}
const Root = () => (
  <>
    <Composition
      id="OrderbookCID"
      component={Film}
      durationInFrames={frames}
      fps={fps}
      width={1920}
      height={1080}
    />
    <Still id="OrderbookCover" component={Cover} width={1920} height={864} />
  </>
)
registerRoot(Root)
