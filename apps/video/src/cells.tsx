import type { ReactNode } from 'react'
import {
  ink,
  dark,
  lime,
  cream,
  gold,
  mint,
  sky,
  lilac,
  at,
  pose,
  Panel,
  Type,
  Check,
  Coin,
  arc,
} from './kit'
export type Asset = 'ask' | 'bid' | 'residual' | 'alice' | 'bob' | 'state' | 'fee'
export const material = {
  ask: [mint, '#10aa70', '#007352', '#c4ffe1'],
  residual: [mint, '#10aa70', '#007352', '#c4ffe1'],
  bob: [mint, '#10aa70', '#007352', '#c4ffe1'],
  bid: [sky, '#4889ec', '#2651a9', '#d3edff'],
  alice: [sky, '#4889ec', '#2651a9', '#d3edff'],
  state: [lilac, '#a384dc', '#654599', '#f3e6ff'],
  fee: [gold, '#f7a33e', '#c97312', '#fff3a5'],
}
const slope = 'h12v-9h12v-9h12v-9h12v-9h12v-9'
const back = 'v9h-12v9h-12v9h-12v9h-12v9h-12'
const outline = 'M-140-65' + slope + 'h220v180' + back + 'h-220Z'
export function Spent() {
  return (
    <g stroke="#9ed0bd" fill="none" strokeWidth={6} strokeDasharray="10 12" opacity=".75">
      <path d={outline} />
      <path d={'M-139-65h219v180M80-65' + slope} />
      <path d="M-65-12L5 58M5-12L-65 58" stroke="#ffac82" strokeWidth={11} strokeDasharray="none" />
    </g>
  )
}

export function SmallLock({ open = 0, cid = false }: { open?: number; cid?: boolean }) {
  return (
    <g>
      <path
        d="M-19 4V-25H-12V-32H12V-25H19V4"
        fill="none"
        strokeWidth={11}
        stroke={ink}
        transform={at(0, -open * 13)}
      />
      <g transform={at(0, 14)}>
        <Panel w={cid ? 84 : 64} h={49} cut={6} fill={gold} side="#d98223" depth={5} line={6} />
        {cid ? (
          <Type size={30} weight={900} y={10}>
            CID
          </Type>
        ) : (
          <path d="M-7 -11H7V1H4V12H-4V1H-7Z" fill={ink} />
        )}
      </g>
    </g>
  )
}

// A Cell is a sealed pixel container. Only order Cells carry the brass CID lock.
export function Cell({
  kind,
  t,
  seal = 1,
  scan = -1,
  showCid = false,
  children,
}: {
  kind: Asset
  t: number
  seal?: number
  scan?: number
  showCid?: boolean
  children?: ReactNode
}) {
  const [bright, side, deep, shine] = material[kind]
  const ordered = ['ask', 'bid', 'residual'].includes(kind)
  return (
    <g shapeRendering="geometricPrecision">
      <path d={outline} fill={side} stroke={dark} strokeWidth="9" />
      <path d={'M-140-65' + slope + 'h220' + back + 'Z'} fill={deep} stroke={ink} strokeWidth="6" />
      <path d={'M-140-65h220v180h-220Z'} fill={bright} stroke={dark} strokeWidth="8" />
      <path fill={side} d="M-135 92H75V110H-135Z" />
      <path fill={shine} d="M-132-54h12V82h-12Z" />
      <path d={'M83 85' + slope + 'v24' + back + 'Z'} fill={deep} />
      <path d="M105 -8v38m13-46v38" stroke={deep} strokeWidth={6} />
      <g transform={at(-30, 28)}>
        <Panel w={173} h={116} fill={deep} side={shine} line={5} depth={6} cut={10} />
        {children ??
          (kind === 'state' ? (
            <g>
              {[2, 1, 0].map((i) => (
                <path
                  key={i}
                  transform={at(0, i * 22 - 24)}
                  fill={i ? lilac : cream}
                  stroke="#402c6b"
                  strokeWidth={4}
                  d="M-49-9H49V14H-49ZM-36-2H-27V6H-36Z"
                />
              ))}
            </g>
          ) : kind === 'fee' ? (
            <Type size={77} weight={900} fill={cream} y={26}>
              %
            </Type>
          ) : kind === 'ask' ? (
            [-1, 1].map((i) => (
              <g key={i} transform={at(38 * i, 0, 0.69)}>
                <Coin />
              </g>
            ))
          ) : (
            <g transform={at(0, 0, 0.83)}>
              <Coin label={kind === 'bid' || kind === 'alice' ? 'x' : 'C'} turn={0.19 * Math.sin(3 * t)} />
            </g>
          ))}
      </g>
      <g transform={at(0, -(1 - seal) * 132)}>
        <path
          d={'M-148-77' + slope + 'h236v35' + back + 'h-236Z'}
          stroke={dark}
          strokeWidth={8}
          fill={side}
        />
        <path d={'M-148-77' + slope + 'h236' + back + 'Z'} stroke={dark} strokeWidth={7} fill={shine} />
        <path d="M-144-73H84V-46H-144Z" fill={bright} />
        <path d="M-128-61h34M34-61h31" stroke={shine} strokeWidth={7} />
        <path d={'M-53-79' + slope + 'h41' + back + 'Z'} fill={side} />
        <path fill={deep} d="M-53-73H-12V-45H-53Z" />
      </g>
      {ordered && (
        <g transform={at(74, -45, 0.97 * seal)}>
          <SmallLock open={1 - seal} cid={showCid} />
        </g>
      )}
      {scan >= 0 && scan <= 1 && (
        <g transform={at(0, -105 + 228 * scan)} opacity={arc(scan)}>
          <rect x={-158} y={-17} width={316} height={36} fill={lime} opacity=".46" />
          <path d="M-161 0H161" stroke={cream} strokeWidth={8} />
        </g>
      )}
    </g>
  )
}

export function Engine({
  t,
  verify = false,
  showCid = false,
  pass = 0,
  work = 0,
}: {
  t: number
  verify?: boolean
  showCid?: boolean
  pass?: number
  work?: number
}) {
  return (
    <>
      {[0, 90, 180, 270].map((angle) => (
        <g key={angle} transform={'rotate(' + angle + ')'}>
          {Array.from({ length: 6 }, (_, i) => (
            <rect
              key={i}
              x={-103 + i * 38}
              y={-151}
              width={18}
              height={45}
              stroke={dark}
              strokeWidth={5}
              fill={gold}
            />
          ))}
        </g>
      ))}
      <Panel
        w={264}
        h={264}
        cut={23}
        fill={verify ? '#46997b' : '#4988c9'}
        edge={dark}
        line={9}
        side="#183e3a"
        depth={14}
      />
      <Panel w={220} h={218} cut={17} depth={0} fill={dark} edge={ink} />
      {showCid && !verify && (
        <Type size={38} fill={gold} y={-60}>
          CID
        </Type>
      )}
      <Type size={verify ? 41 : 31} fill={verify ? lime : cream} y={showCid && !verify ? -23 : -47}>
        {verify ? 'CKB' : 'Sequencer'}
      </Type>
      {!verify ? (
        <g transform={showCid ? at(0, 33, 0.82) : at(0, 18)} strokeWidth={11} fill="none">
          <path d="M-68-17H55l-20-21m20 21L35 4" stroke={mint} transform={at(10 * Math.sin(t * 5), 0)} />
          <path d="M68 20H-55l20-21m-20 21 20 21" stroke={sky} transform={at(-10 * Math.sin(t * 5), 0)} />
        </g>
      ) : (
        <g transform={at(0, 14, 1.5)}>
          <path
            d="M-26-21L0-29 26-21V4L18 20 0 31 -18 20 -26 4Z"
            stroke={mint}
            strokeWidth={4}
            fill="#155543"
          />
          <g transform={at(0, 0, 0.6)}>
            <Check color={lime} p={pass} />
          </g>
        </g>
      )}
      {Array.from({ length: 9 }, (_, i) => (
        <rect
          x={-84 + i * 19}
          y={78}
          width={14}
          height={9}
          fill={verify ? (work * 9 > i ? lime : '#396955') : i === Math.floor(t * 7) % 9 ? cream : sky}
          key={i}
        />
      ))}
    </>
  )
}

export function Wallet({ signed }: { signed: number }) {
  return (
    <>
      <Panel w={370} h={254} fill="#199863" side={ink} cut={22} line={10} />
      <g transform={pose(-17, -96, 0.93, -9)}>
        <Panel w={308} h={162} fill={gold} depth={0} />
        <path d="M-150-35H150" stroke="#996334" strokeWidth={15} />
      </g>
      <g transform={at(0, 38)}>
        <Panel w={376} h={201} fill="#0e704d" side="#114733" depth={14} cut={16} line={9} />
        <path
          d="M-163 -73H160V74H-163Z"
          stroke="#7adb99"
          fill="none"
          strokeWidth={4}
          strokeDasharray="11 11"
        />
        <Type x={-47} y={15} fill={cream} size={58}>
          Alice
        </Type>
        <g transform={at(151, 0)}>
          <Panel w={115} h={75} fill={signed ? lime : mint} cut={8} line={7} depth={6} />
          {signed ? (
            <g transform={at(0, 0, 0.7)}>
              <Check p={signed} />
            </g>
          ) : (
            <circle r={14} fill={ink} />
          )}
        </g>
      </g>
    </>
  )
}
