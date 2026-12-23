import { Cell, Engine, SmallLock } from './cells'
import {
  type Point,
  at,
  pose,
  Type,
  Stamp,
  Panel,
  Burst,
  Brand,
  Check,
  Trail,
  between,
  ease,
  arc,
  pop,
  start as s,
  cream,
  mint,
  sky,
  lime,
  ink,
  dark,
  gold,
  lilac,
} from './kit'
import { alice, incoming, sample, quote, rowX, rowY } from './market'

// Same cartridge in SSRI and Verify. The two positions describe who runs it.
function Process({ t }: { t: number }) {
  return (
    <>
      <Panel w={368} h={267} side="#187952" fill="#51ce88" cut={24} depth={17} line={10} />
      <path d="M-140-117H140M-157-96h314" stroke="#0d805e" strokeWidth={9} />
      <path d="M-140 86H141V136H-140Z" fill={dark} />
      {Array.from({ length: 10 }, (_, i) => (
        <rect key={i} x={-125 + 26 * i} y={108} width={14} height={26} fill={gold} />
      ))}
      <Panel w={318} h={163} edge={ink} fill={dark} line={7} depth={7} side="#299f74" />
      <Type y={-12} size={41} fill={cream}>
        Orderbook
      </Type>
      <Type y={45} size={44} fill={lime}>
        Process
      </Type>
      {[-1, 1].map((i) => (
        <rect
          key={i}
          x={i * 160 - 6}
          y={105}
          width={12}
          height={11}
          fill={Math.sin(6 * t) * i > 0 ? lime : ink}
        />
      ))}
    </>
  )
}
function Setup({ t }: { t: number }) {
  const f = t - s.configure
  const enter = pop(f, 0.34, 0.85)
  const slide = ease(t, s.rules - 0.39, 1.03)
  const start = pop(t, s.rules + 0.02, 0.78)
  const leave = ease(t, s.newBid - 0.53, 0.65)
  const [sx, sy] = between([960, 289], [540, 300], slide)
  return (
    <g opacity={1 - leave}>
      <g transform={at(sx, sy, enter * (1 - 0.19 * slide))}>
        <Cell kind="state" t={t} />
        <Stamp text="State Cell" y={182} w={247} h={66} fill={ink} color={lilac} size={38} />
      </g>
      <g opacity={1 - slide}>
        {[-1, 1].map((side, i) => {
          const p = pop(f, 0.85 + i * 0.56, 0.61)
          return (
            <g key={i}>
              <Trail
                a={[960 + side * 154, 289]}
                b={[960 + side * 316, 289]}
                t={t}
                amount={p}
                color="#654599"
              />
              <g transform={at(960 + side * 482, 289, p)}>
                <Panel w={345} h={128} fill={cream} side={lilac} line={6} />
                <Type y={-14} size={28} fill="#685290">
                  {i ? 'Trading fee' : 'Trading pair'}
                </Type>
                <Type y={36} size={44}>
                  {i ? '0.3%' : 'CKB / xUDT'}
                </Type>
              </g>
            </g>
          )
        })}
      </g>
      <g opacity={slide}>
        <Trail t={t} a={[684, 293]} b={[1170, 293]} color={ink} amount={ease(t, s.rules + 0.14, 0.92)} />
        <g transform={at(1343, 304, start)}>
          <Process t={t} />
        </g>
        <g transform={at(933, 292, pop(t, s.rules + 0.65, 0.7))}>
          <Stamp text="Market rules" w={282} h={64} fill={gold} color={ink} size={35} />
        </g>
        <Burst t={t - s.rules - 1.41} x={1352} y={285} r={257} />
      </g>
    </g>
  )
}

// Read-only copies travel upwards. The live row is owned by Market, which
// removes only the matched pair after confirmation.
function Routing({ t }: { t: number }) {
  const discover = t - s.discover
  const batch = t - s.batch
  const priority = t - s.priority
  const proposal = t - s.propose
  const move = ease(batch, -0.68, 1.11)
  const pair = ease(priority, 0.39, 1.85)
  const withdraw = ease(proposal, -0.12, 0.74)
  const commit = ease(proposal, 1.36, 1.33)
  const origin: Point = [960 - 606 * move, 296]
  const engine = pop(discover, -0.12, 0.81)
  const toSequencer = ease(proposal, 0.41, 1.11)
  const fly = ease(proposal, 1.61, 1.18)
  const scan = ease(discover, 0.41, 2.57)
  const read = 1 - ease(batch, -0.6, 0.56)
  const rel = 1 - ease(proposal, 0.3, 0.98)
  const [x1, y1] = between([1568, 296], origin, toSequencer, 83)
  const [tx, ty] = between([x1, y1], [960, 304], fly, 97)
  return (
    <>
      <g opacity={read}>
        <g transform={at(960, 477, pop(discover, 0.36, 0.7))}>
          <Stamp text="CID backend" w={322} h={59} color={dark} fill={gold} size={36} />
        </g>
        <g opacity={arc(scan)}>
          <path d={'M960 426L' + (87 + 1540 * scan) + ' 709h196Z'} fill="#ffcc38" opacity=".33" />
          <path d={'M' + (185 + 1550 * scan) + ' 529v197'} stroke={gold} strokeWidth={13} />
        </g>
        {sample.map((i, j) => {
          const end: Point = [(j < 2 ? 503 : 1417) + (j % 2 === 0 ? -95 : 95), 294]
          const p = ease(discover, 1.91 + j * 0.27, 1.35)
          const [x, y] = between([rowX(i), rowY - 44], end, p, 74)
          return (
            <g key={i}>
              <g transform={at(x, y, 0.48 * p)}>
                <Cell kind={i === 4 || i === incoming ? 'bid' : 'residual'} t={t} />
              </g>
              <g transform={at(x, y + 99, ease(p, 0.81, 0.18))}>
                <Stamp text={quote(i)} w={118} h={50} size={29} />
              </g>
            </g>
          )
        })}
      </g>
      <g opacity={move * rel}>
        <Trail a={[552, 294]} b={[1351, 294]} t={t} color={ink} opacity={0.5 * (1 - pair)} />
        <g transform={at(960, 136, 1 - 0.13 * pair)}>
          <Stamp
            text={priority > 0.2 ? 'Price, then time' : 'Example batch  ·  4 orders'}
            w={priority > 0.2 ? 440 : 563}
            h={67}
            color={dark}
            fill={gold}
            size={38}
          />
        </g>
        {sample.map((id, j) => {
          const p = ease(batch, -0.02 + (3 - j) * 0.34, 1.12)
          const isBuy = id === 4 || id === incoming
          const chosen = id === alice || id === incoming
          const start: Point = [548, 294]
          const end: Point = [660 + 200 * j, 305]
          const [x, y] = between(start, end, p, 40)
          const [xx, yy] = between(
            [x, y],
            chosen ? [isBuy ? 1110 : 810, 300] : [isBuy ? 612 : 1308, 310],
            pair,
            chosen ? (isBuy ? -14 : 14) : 0
          )
          const exit = ease(proposal, -0.56, 0.76)
          const [dx, dy] = between([xx, yy], [1568, 296], exit, 63)
          const weight = chosen ? 1 + 0.23 * pair : 1 - 0.5 * pair
          return (
            <g
              key={id}
              transform={at(dx, dy, p * weight * (1 - exit))}
              opacity={chosen ? 1 : 1 - 0.74 * pair}
            >
              <Panel
                w={171}
                h={140}
                line={6}
                side={isBuy ? '#528ccc' : '#42ab71'}
                fill={isBuy ? sky : mint}
              />
              <Type y={-21} size={29}>
                {isBuy ? 'Buy' : id === alice ? 'Alice' : 'Sell'}
              </Type>
              <Type y={27} size={46}>
                {quote(id)}
              </Type>
              <g opacity={1 - pair}>
                <Type y={129} size={27}>
                  {['Lower bid', 'Earlier', 'New bid', 'Later'][j]}
                </Type>
              </g>
            </g>
          )
        })}
        <g transform={at(960, 299, pop(priority, 2.06, 0.43) * (1 - withdraw))}>
          <Check p={ease(priority, 2.05, 0.39)} color={ink} />
        </g>
        <g transform={at(960, 468, pop(priority, 2.04, 0.41) * (1 - ease(proposal, -0.52, 0.41)))}>
          <Stamp text="Alice’s order matches" w={422} size={34} color={lime} />
        </g>
      </g>
      <g transform={at(...origin, engine * (1 - commit) * (1 - 0.11 * move))}>
        <Engine t={t} showCid />
      </g>
      <g transform={at(1568, 296, pop(batch, -0.4, 0.76) * 0.95 * (1 - ease(proposal, 0.6, 0.88)))}>
        <Process t={t} />
        <Stamp text="Off-chain  ·  SSRI" y={207} color={lime} w={330} h={55} size={32} />
      </g>
      <Burst t={priority - 2.29} x={960} y={295} r={157} />
      <g
        transform={pose(tx, ty, pop(proposal, 0.06, 0.39) * (1 - ease(proposal, 2.56, 0.38)), -6 * arc(fly))}
      >
        <Panel w={328} h={116} fill={cream} side={gold} />
        <Type y={-13} size={27}>
          Proposed
        </Type>
        <Type y={31} size={38}>
          Settlement
        </Type>
      </g>
      <Burst t={proposal - 2.77} x={960} y={304} r={255} />
    </>
  )
}
function OnChain({ t }: { t: number }) {
  const guard = t - s.guard
  const check = t - s.recheck
  const enter = pop(t, s.propose + 2.54, 0.74)
  const release = ease(t, s.refresh - 0.1, 0.9)
  const pass = ease(check, 2.54, 0.52)
  const shift = ease(check, -0.4, 1.17)
  const idCheck = ease(guard, 2.04, 0.6)
  const seen = ease(guard, -0.22, 0.53) * (1 - ease(check, -0.48, 0.68))
  const chip: Point = [960 + 530 * shift, 298]
  return (
    <g opacity={1 - release}>
      {seen > 0 && (
        <g opacity={seen}>
          <g transform={at(960, 93)}>
            <Panel w={357} h={78} line={4} edge={gold} depth={0} fill={dark} />
            <g transform={at(-124, -10, 0.73)}>
              <SmallLock cid />
            </g>
            <Type size={41} x={35} y={13} fill={gold}>
              CID lock
            </Type>
          </g>
          {[-1, 1].map((dir, i) => {
            const p = pop(guard, 0.13 + i * 0.72, 0.71)
            const x = 960 + dir * 566
            const scan = ease(guard, 0.8 + i * 0.67, 0.85)
            return (
              <g key={dir}>
                <Trail t={t} a={[x, 298]} b={[960, 298]} color={gold} opacity={p} amount={scan} />
                <g transform={at(x, 298, p)}>
                  <Type size={39} y={-146} fill={cream}>
                    {i ? 'State out' : 'State in'}
                  </Type>
                  <g transform={at(0, 0, 0.9)}>
                    <Cell kind="state" t={t} scan={scan} />
                  </g>
                  <g transform={at(0, 161)}>
                    <Stamp text="Market A" fill={lilac} color={ink} w={251} size={33} />
                    <g transform={at(164, 0, 0.71)}>
                      <Check p={idCheck} color={lime} />
                    </g>
                  </g>
                </g>
              </g>
            )
          })}
          <g transform={at(960, 485, pop(guard, 2.32, 0.6))}>
            <Stamp text="Same market ID" color={dark} fill={lime} size={34} w={341} h={60} />
          </g>
        </g>
      )}
      {shift > 0 && (
        <g opacity={shift}>
          <g transform={at(492, 252, pop(check, -0.12, 0.79))}>
            <Process t={t} />
            <Stamp y={205} text="On-chain  ·  Verify" color={dark} fill={mint} size={33} w={351} h={58} />
          </g>
          <Trail a={[685, 298]} b={[1326, 298]} t={t} color={gold} amount={ease(check, 0.34, 1.05)} />
          {[0, 1].map((i) => {
            const p = pop(check, 0.8 + i * 0.55, 0.57)
            return (
              <g key={i} transform={at(997, 211 + 172 * i, p)}>
                <Panel w={421} h={105} side={i ? '#2caf75' : '#5896d4'} fill={i ? mint : sky} line={7} />
                <Type size={38} y={14} x={-23}>
                  {i ? 'CKB  →  Buyer' : 'xUDT  →  Alice'}
                </Type>
                <g transform={at(156, 0, 0.69)}>
                  <Check p={ease(check, 2.07 + i * 0.38, 0.39)} />
                </g>
              </g>
            )
          })}
          <Type x={1490} y={510} size={39} fill={lime} alpha={pass}>
            Verified
          </Type>
          <Burst t={check - 2.78} x={1490} y={302} r={244} />
        </g>
      )}
      <g transform={at(...chip, enter * (1 - 0.11 * seen))}>
        <Engine verify t={t} work={ease(check, 0.28, 2.26)} pass={pass} />
      </g>
    </g>
  )
}

function Signature({ t }: { t: number }) {
  const f = t - s.outro
  const phase = ease(f, 0.64, 1.36) + ease(f, 2.41, 1.41)
  const check = ease(f, 3.94, 0.59)
  return (
    <>
      <g transform={at(960, 152, pop(f, 0.12, 0.87))}>
        <Brand x={-350} y={-60} s={1.89} />
        <Type size={91} x={54} y={16}>
          Orderbook
        </Type>
        <g transform={at(0, 94)}>
          <Panel w={433} h={86} cut={15} fill={gold} side="#db9533" line={7} depth={8} />
          <Type y={17} size={50}>
            Built with CID
          </Type>
        </g>
      </g>
      <g opacity={ease(f, 0.38, 0.62)}>
        <Trail t={t} a={[400, 477]} b={[1520, 477]} amount={phase * 0.5} color={ink} />
        {phase > 0 && phase < 2 && (
          <g transform={at(400 + 560 * phase, 477 - 56 * Math.abs(Math.sin(phase * Math.PI)), 0.43)}>
            <Cell t={t} kind={phase < 1 ? 'bid' : 'residual'} />
          </g>
        )}
      </g>
      {[0, 1, 2].map((i) => {
        const time = [0.35, 1.84, 3.46][i]
        return (
          <g key={i} transform={at(400 + 560 * i, 477, pop(f, time, 0.66))}>
            {i === 0 ? (
              <g transform={at(0, 0, 0.89)}>
                <Engine t={t} showCid />
              </g>
            ) : i === 1 ? (
              <g transform={at(0, 0, 0.98)}>
                <Process t={t} />
              </g>
            ) : (
              <g transform={at(0, 0, 0.89)}>
                <Engine t={t} verify work={ease(f, 3.66, 0.57)} pass={check} />
              </g>
            )}
            <Stamp
              y={201}
              w={321}
              h={59}
              text={['Dispatch', 'Trading rules', 'Settlement'][i]}
              size={33}
              color={i === 0 ? gold : i === 1 ? mint : lime}
            />
            <Burst x={0} y={0} r={211} t={f - time - 0.46} color={gold} />
          </g>
        )
      })}
    </>
  )
}

export function Workshop({ t }: { t: number }) {
  return (
    <>
      {t < s.newBid + 0.33 && <Setup t={t} />}
      {t > s.discover - 0.48 && t < s.propose + 3.6 && <Routing t={t} />}
      {t > s.propose + 2.4 && t < s.refresh + 1.18 && <OnChain t={t} />}
      {t >= s.outro && <Signature t={t} />}
    </>
  )
}
