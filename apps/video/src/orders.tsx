import { Cell, Engine, material, SmallLock, Spent, Wallet } from './cells'
import {
  type Point,
  Type,
  Panel,
  at,
  pose,
  Trail,
  Stamp,
  start as s,
  ease,
  arc,
  lerp,
  between,
  pop,
  ink,
  cream,
  sky,
  gold,
  lime,
  mint,
  dark,
  Coin,
  Burst,
} from './kit'

// The original Cells remain on chain until the verification scene completes.
// Interpolate their world positions through the entire shot, across voice cues.
export function positions(t: number) {
  const bind = ease(t, s.bind - 0.21, 1.51),
    bid = ease(t, s.bid - 0.4, 1.4)
  const read = ease(t, s.read - 0.58, 1.29),
    submit = ease(t, s.submit + 0.74, 2.39)
  const settle = ease(t, s.settle - 0.47, 1.62)
  const ask: Point = [960 - 418 * bind - 128 * bid + 62 * submit, 425 + 149 * read - 372 * submit]
  const buy: Point = [2180 - 674 * bid - 1030 * submit, 425 + 149 * read - 142 * submit]
  const state: Point = [1378 - 418 * bid - 484 * submit, 425 + 165 * read + 84 * submit]
  const hub: Point = [1212 - 260 * settle, 434]
  return { ask, buy, state, hub, read, submit, settle, bind, bid }
}

export function Sign({ t }: { t: number }) {
  const fly = ease(t, s.mint - 0.26, 1.52),
    flight = ease(t, s.mint - 0.12, 1.55)
  const sign = ease(t, 0.52, 1.18)
  return (
    <>
      <g transform={pose(596 - 952 * fly, 477 - 50 * fly + 10 * Math.cos(3 * t), 1.36, -4 - 9 * fly)}>
        <Wallet signed={ease(t, 1.56, 0.32)} />
      </g>
      <g
        opacity={1 - ease(t, s.mint + 1.15, 0.4)}
        transform={pose(
          1320 - 360 * flight,
          422 + 10 * Math.sin(2 * t) - 225 * arc(flight),
          0.2 + 0.97 * (1 - flight) ** 2,
          3 - 12 * arc(flight)
        )}
      >
        <Panel w={449} h={369} fill={cream} cut={14} line={7} side="#b6cb86" />
        <Type y={-116} size={31} fill="#317558" spacing={3}>
          SELL ORDER
        </Type>
        <Type y={-30} size={76} weight={850}>
          2 CKB
        </Type>
        <Type y={25} size={28}>
          1 xUDT per CKB
        </Type>
        <path d="M-185 64H185" stroke="#8dba9a" strokeWidth={3} strokeDasharray="9 9" />
        <g transform={at(0, 125)}>
          <Signature p={sign} />
        </g>
        <Burst x={112} y={121} t={t - 1.65} r={115} />
      </g>
    </>
  )
}
function Signature({ p }: { p: number }) {
  return (
    <path
      d="M-116 25Q-66-84-67-38L-74 28Q-53 15-39-13C-1-83-18-72-35-39Q-70 26-34 5L-16-8Q-31 18-4-2Q-13 13 13 2Q4-10 20-6Q6 21 47-3L90-11M-101 9L-61-4M-18-18l2-3M-58 35Q39 8 108 15"
      fill="none"
      stroke="#08794f"
      strokeWidth={6}
      strokeLinecap="round"
      pathLength="1"
      strokeDasharray="1"
      strokeDashoffset={1 - p}
    />
  )
}
function Creation({ t }: { t: number }) {
  const f = t - s.mint
  return (
    <>
      {[0, 1].map((i) => {
        const u = ease(f, -0.67 + i * 0.39, 1.58),
          target: Point = [858 + 125 * i, 464]
        const [x, y] = between([575 + i * 83, 335], target, u, 238)
        return (
          <g
            key={i}
            transform={pose(
              x,
              y,
              (1.15 + 0.35 * arc(u)) * pop(f, -0.85 + i * 0.26) * (1 - ease(f, 1.46, 0.35))
            )}
          >
            <Coin turn={u * 6.28} />
          </g>
        )
      })}
    </>
  )
}

// The signed ticket slides behind the funds inside the same Cell.
function OrderAndFunds({ t }: { t: number }) {
  const slip = pop(t, s.mint + 1.35, 0.53) * (1 - ease(t, s.bid - 0.65, 0.8))
  return (
    <>
      <g transform={at(0, -26, slip)}>
        <Panel w={136} h={47} cut={5} fill={cream} side="#a1ba8a" line={3} depth={4} />
        <Type y={5} size={21} weight={800}>
          SELL 1.00
        </Type>
      </g>
      {[-1, 1].map((i) => (
        <g key={i} transform={at(38 * i, 21 * slip, 0.69 - 0.19 * slip)}>
          <Coin />
        </g>
      ))}
    </>
  )
}

function MarketBinding({
  t,
  from,
  state,
  start,
  scale,
}: {
  t: number
  from: Point
  state: Point
  start: number
  scale: number
}) {
  const p = ease(t, start, 1.2)
  if (!p) return null
  const y = from[1] - 33
  return (
    <g>
      <path d={`M${from[0]} ${y}H${lerp(from[0], state[0], p)}`} stroke={ink} strokeWidth={9} />
      <Trail a={[from[0], y]} b={[state[0], y]} t={t} amount={p} color={gold} />
      <g transform={at((from[0] + state[0]) / 2, y, pop(t, start + 0.54) * scale)}>
        <Panel w={222} h={75} fill={gold} line={6} depth={6} side="#cb8935" />
        <Type size={43} y={14}>
          CID lock
        </Type>
      </g>
    </g>
  )
}

// Outline the required replacement while the actual inputs are still live.
function StateCheck({ t, state }: { t: number; state: Point }) {
  const f = t - s.inputs
  const visible = ease(f, 0.04, 0.45) * (1 - ease(t, s.settle - 0.45, 0.49))
  if (!visible) return null
  const echo = pop(f, 1.12, 0.55)
  return (
    <g opacity={visible}>
      <Trail
        a={[state[0], state[1] + 38]}
        b={[1660, state[1] + 38]}
        t={t}
        amount={ease(f, 0.25, 1.15)}
        color={gold}
      />
      <g transform={at(1660, state[1], echo)}>
        <rect
          x={-121}
          y={-110}
          width={242}
          height={220}
          fill={dark}
          stroke={gold}
          strokeWidth={5}
          strokeDasharray="15 12"
        />
        <g transform={at(0, -16, 0.54)} opacity={0.86}>
          <Cell kind="state" t={t} />
        </g>
        <Type y={87} size={31} fill={cream}>
          State out
        </Type>
      </g>
      <g transform={at(1110, state[1] + 38, pop(f, 0.49, 0.52))}>
        <Panel w={520} h={84} fill={dark} edge={gold} depth={0} line={5} />
        <g transform={at(-202, -4, 0.8)}>
          <SmallLock cid />
        </g>
        <Type x={43} y={13} fill={gold} size={36}>
          Same market ID
        </Type>
      </g>
    </g>
  )
}

export function Sources({ t }: { t: number }) {
  const { ask, buy, state, hub, read, submit, bind, bid } = positions(t)
  const clock = t - s.settle
  const spent = ease(clock, 1.4, 1.15)
  const old = 1 - ease(t, s.pay - 0.42, 1.09)
  const verify = ease(t, s.verify - 0.45, 0.59)
  const seal = ease(t, s.mint + 1.44, 0.71)
  return (
    <g opacity={old}>
      <g opacity={bind * (1 - read)}>
        <MarketBinding t={t} from={ask} state={state} start={s.bind + 0.22} scale={lerp(1, 0.81, bid)} />
        <MarketBinding t={t} from={buy} state={state} start={s.bid + 0.17} scale={0.81} />
        <g transform={at(state[0], state[1] - 160, pop(t, s.bind + 1.45))}>
          <Type size={37}>CKB / xUDT</Type>
        </g>
      </g>
      <StateCheck t={t} state={state} />
      <Type x={379} y={100} size={46} fill={lime} alpha={ease(clock, 1.96, 0.63)}>
        3 spent Cells
      </Type>
      {([ask, buy, state] as const).map((pos, i) => {
        const early = [pop(t, s.mint + 0.1, 0.79), pop(t, s.bid - 0.28, 0.73), pop(t, s.bind + 0.39, 0.87)][i]
        if (early <= 0) return null
        const small = [
          1.46 + 0.15 * seal - 0.48 * bind - 0.1 * bid - 0.14 * read,
          1.03 - 0.14 * read,
          0.83 - 0.11 * bid - 0.09 * read,
        ][i]
        const size = lerp(small, 0.708, submit) * early
        const lift = 7 * Math.sin(t * 2.05 + 2 * i)
        const [x, y] = between(pos, hub, spent, 85 - 85 * i)
        const kind = (['ask', 'bid', 'state'] as const)[i]
        const color = material[kind][0]
        const input = t - s.inputs
        const focus = ease(input, 0.18 + i * 0.69, 0.44)
        const highlight = arc(focus)
        const scan = ease(t, s.verify + 0.19 + i * 0.67, 0.85)
        const intro = 1 - ease(t, s.bind - 0.28, 1)
        return (
          <g key={i}>
            {submit > 0.01 && (
              <Trail
                t={t}
                a={pos}
                b={hub}
                color={color}
                opacity={submit * (1 - ease(clock, 2.5, 0.74))}
                amount={ease(t, s.verify - 0.45 + 0.21 * i, 0.77)}
              />
            )}
            <g transform={at(pos[0], pos[1] + lift, size)} opacity={ease(clock, 1.46, 0.55)}>
              <Spent />
            </g>
            <Burst t={clock - 1.69} x={pos[0]} y={pos[1]} r={112} color={color} />
            {spent < 1 && (
              <g
                transform={pose(
                  x,
                  y + lift,
                  size * (1 - spent) * (1 + 0.12 * highlight),
                  arc(spent) * (i - 1) * 21
                )}
              >
                <Cell t={t} kind={kind} seal={i === 0 ? seal : 1} scan={scan} showCid>
                  {i === 0 && t < s.mint + 1.58 ? (
                    <g />
                  ) : i === 0 && t < s.bid + 0.2 ? (
                    <OrderAndFunds t={t} />
                  ) : undefined}
                </Cell>
              </g>
            )}
            <g
              opacity={
                (1 - ease(t, s.submit + 0.24, 0.68)) * early * (i === 0 ? ease(t, s.mint + 1.35, 0.45) : 1)
              }
            >
              <g transform={at(pos[0], pos[1] + size * 143 + 37)}>
                <Stamp
                  w={[338 + 116 * intro, 318, 300][i]}
                  size={35}
                  h={64}
                  color={i === 0 && intro > 0.3 ? gold : cream}
                  text={
                    i === 0
                      ? intro > 0.3
                        ? 'CID Intention Cell'
                        : 'Alice  ·  2 CKB'
                      : i === 1
                        ? 'Bob  ·  1 xUDT'
                        : 'State Cell'
                  }
                />
              </g>
            </g>
            <g opacity={verify * (1 - 0.34 * spent)}>
              <Type x={309} y={pos[1] - 5} size={45} fill={color} align="end">
                {['Alice', 'Bob', t > s.inputs && clock < 0 ? 'State in' : 'State'][i]}
              </Type>
              <Type x={309} y={pos[1] + 41} size={31} fill={cream} align="end">
                {['2 CKB', '1 xUDT', 'Orderbook'][i]}
              </Type>
            </g>
          </g>
        )
      })}
      {t < s.mint + 1.82 && <Creation t={t} />}
      <Burst t={t - s.mint - 2.15} x={1087} y={352} r={182} />
      <Burst t={t - s.bind - 1.75} x={960} y={410} r={147} />
      <Burst t={t - s.bid - 1.3} x={1508} y={413} r={179} color={sky} />
      {verify > 0 && (
        <g opacity={verify * (1 - ease(clock, 1.1, 0.74))}>
          <Type x={hub[0]} y={166} fill={cream} size={55} alpha={1 - ease(t, s.verify + 3.21, 0.33)}>
            Orderbook Process
          </Type>
          <Type x={hub[0]} y={166} fill={lime} size={55} alpha={ease(t, s.verify + 3.55, 0.28)}>
            Verified
          </Type>
        </g>
      )}
    </g>
  )
}

export function Propose({ t }: { t: number }) {
  const { ask, buy, read, submit } = positions(t)
  const f = t - s.match,
    send = t - s.submit
  const pair = ease(f, 0.19, 1.93)
  const depart = ease(send, 0.1, 1.72)
  const machine: Point = [960, 244]
  const fade = 1 - ease(f, 1.48, 0.45)
  const surface = read * (1 - submit)
  return (
    <>
      <g opacity={surface}>
        <path d="M85 408H1835" stroke="#478678" strokeDasharray="14 15" strokeWidth="4" />
        <Type x={86} y={380} size={31} fill={ink} align="start">
          Off-chain
        </Type>
        <Type x={86} y={458} size={31} fill={ink} align="start">
          On-chain
        </Type>
      </g>
      <g opacity={fade}>
        {[ask, buy].map((pos, i) => {
          const p = ease(t, s.read - 0.05 + i * 0.53, 1.52)
          const end: Point = [636 + 648 * i, 253]
          const [x, y] = between(pos, end, p, 136)
          const x2 = lerp(x, 771 + 378 * i, pair)
          return (
            <g key={i}>
              <Trail
                t={t}
                a={pos}
                b={end}
                lift={136}
                color={i ? '#2762bc' : '#168960'}
                amount={p}
                opacity={read * (1 - pair * 0.7)}
              />
              <g transform={pose(x2, y - arc(pair) * 51, p * (1 - pair * 0.3))}>
                <Panel w={295} h={109} fill={i ? sky : mint} line={7} depth={9} cut={13} />
                <Type y={16} size={44}>
                  {i ? 'Buy 1 CKB' : 'Sell 2 CKB'}
                </Type>
              </g>
            </g>
          )
        })}
      </g>
      <g transform={at(...machine, read * 0.89 * (1 - ease(f, 1.6, 0.45)))}>
        <Engine t={t} showCid />
      </g>
      <g
        transform={pose(
          lerp(960, 1212, depart),
          lerp(240, 260, depart) - arc(depart) * 74,
          pop(f, 1.8, 0.47) * (1 - ease(send, 1.56, 0.45)),
          arc(depart) * -9
        )}
      >
        <g opacity={1 - ease(send, 0.28, 0.7)}>
          <Stamp text="Orderbook Process" y={-116} w={469} h={63} fill={lime} color={dark} size={41} />
        </g>
        <Panel w={630} h={142} depth={12} line={9} fill={cream} side={gold} />
        <g transform={at(-252, 0, 0.72)}>
          <Coin />
        </g>
        <Type y={15} size={40}>
          1 CKB ⇄ 1 xUDT
        </Type>
        <g transform={at(252, 0, 0.72)}>
          <Coin label="x" />
        </g>
      </g>
      <Burst t={f - 2.12} x={960} y={227} r={318} />
      <Burst t={send - 1.82} x={1212} y={260} r={214} />
    </>
  )
}
