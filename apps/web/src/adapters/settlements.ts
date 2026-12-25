import { hexToBytes } from '@ckb-cid/intention'
import {
  orderProgress,
  priorityBlock,
  type OrderCell,
  type OutPoint,
  type Trade,
} from '../domain/market'
import { tokenFor } from '../domain/tokens'
import {
  hash32,
  point,
  quantity,
  sameScript,
  scriptHash,
  type Cell,
  type Rpc,
  type Script,
} from './ckb'
import { decodeOrder, decodeState, marketFor, tokenAmount } from './orderbookCodec'
import { outputAt, transactionReader } from './residuals'

const PRICE_SCALE = 100000000n
// Bound one history read so a long State lineage cannot sit on the 60s RPC timeout.
export const MAX_HISTORY_ROUNDS = 64

type Fill = Omit<Trade, 'confirmedAt'>

interface Participant {
  index: number
  token: string
  owner: Script
  order: OrderCell
  left: bigint
  net: bigint
  base: bigint
  decimals: number
}

interface RoundCache {
  parent: { tx_hash: string; index: string }
  trades: Fill[]
  confirmedAt?: string
}

const roundCache = new Map<string, RoundCache>()

export function clearSettlementHistoryCache() {
  roundCache.clear()
}

function cmpBig(a: bigint, b: bigint) {
  return a < b ? -1 : a > b ? 1 : 0
}

function quoteForBase(base: bigint, price: bigint, quoteDecimals: number) {
  if (!base || !price) return 0n
  return (base * price * 10n ** BigInt(quoteDecimals - 8)) / PRICE_SCALE
}

function baseForQuote(quote: bigint, price: bigint, quoteDecimals: number) {
  if (!quote || !price) return 0n
  return (quote * PRICE_SCALE) / (price * 10n ** BigInt(quoteDecimals - 8))
}

function feeOf(amount: bigint, permille: number) {
  return (amount * BigInt(permille)) / 1000n
}

function withinSlippage(expected: bigint, actual: bigint, bps: number) {
  if (expected === 0n || actual >= expected) return true
  if (bps >= 10000) return actual > 0n
  return actual >= (expected * BigInt(10000 - bps)) / 10000n
}

function isCidLock(cell: Cell, cid: Script) {
  return (
    cell.output.lock.code_hash.toLowerCase() === cid.code_hash.toLowerCase() &&
    cell.output.lock.hash_type === cid.hash_type
  )
}

function paymentAmount(cell: Cell, side: 'ask' | 'bid', token: string, owner: Script) {
  if (side === 'ask') return tokenAmount(cell, token)
  if (cell.output.type || cell.output_data !== '0x') return 0n
  return quantity(cell.output.capacity) - BigInt(41 + hexToBytes(owner.args).length) * 100000000n
}

// Canonical layout after the State recreate: one payment per spent order,
// then CID residuals, then optional xUDT fee Cells. A trader whose user lock
// equals `state.xudt_fee_lock` still receives a payment in the payment
// section; fee Cells are identified by position, not by lock equality.
function classifyOutputs(outputs: Cell[], cid: Script, feeLock: Script, paymentCount: number) {
  const firstResidual = outputs.findIndex((cell) => isCidLock(cell, cid))
  let payments: Cell[]
  let residuals: Cell[]
  let fees: Cell[]
  if (firstResidual >= 0) {
    let end = firstResidual
    while (end < outputs.length && isCidLock(outputs[end], cid)) end++
    payments = outputs.slice(0, firstResidual)
    residuals = outputs.slice(firstResidual, end)
    fees = outputs.slice(end)
  } else {
    if (outputs.length < paymentCount) throw new Error('Incomplete settlement')
    payments = outputs.slice(0, paymentCount)
    fees = outputs.slice(paymentCount)
    residuals = []
  }
  if (
    payments.length !== paymentCount ||
    payments.some((cell) => isCidLock(cell, cid)) ||
    residuals.some((cell) => !isCidLock(cell, cid)) ||
    fees.some((cell) => isCidLock(cell, cid) || !sameScript(cell.output.lock, feeLock))
  )
    throw new Error('Unexpected settlement output')
  return { payments, residuals, fees }
}

// Replay the spent window with the same BigInt price-time rules as
// match_engine.rs, then require every payment, residual and fee Cell to
// match the committed outputs. Per-fill rows come from that replay; the
// chain stores one aggregated payment per spent order.
function settlementFills(
  inputs: Cell[],
  outputs: Cell[],
  state: Cell,
  cid: Script,
  watch: Script,
  quoteHash: string,
) {
  const { quotes, timeoutBlocks, feePermille, feeLock } = decodeState(state.output_data)
  const markets = quotes.map((q) => marketFor(cid.args, q, timeoutBlocks))
  const orders: Participant[] = inputs.map((input, index) => {
    for (const market of markets) {
      const decoded = decodeOrder(input, market, cid, watch)
      if (decoded)
        return {
          index,
          token: market.quoteTypeHash,
          owner: decoded.owner,
          order: decoded.order,
          left: decoded.order.amount,
          net: 0n,
          base: 0n,
          decimals: tokenFor(market.quoteTypeHash).decimals,
        }
    }
    throw new Error('Missing settlement order')
  })
  const mine = (p: Participant) => p.order.mine && p.token === quoteHash
  if (!orders.some(mine)) return []

  const byTime = (a: Participant, b: Participant) =>
    cmpBig(priorityBlock(a.order), priorityBlock(b.order)) || a.index - b.index
  const asks = orders
    .filter((p) => p.order.side === 'ask')
    .sort((a, b) => cmpBig(a.order.price, b.order.price) || byTime(a, b))
  const bids = orders
    .filter((p) => p.order.side === 'bid')
    .sort((a, b) => cmpBig(b.order.price, a.order.price) || byTime(a, b))

  const { payments, residuals, fees } = classifyOutputs(outputs, cid, feeLock, orders.length)
  const collectQuote = (token: string) => fees.some((cell) => tokenAmount(cell, token) > 0n)
  const trades: Fill[] = []
  const paid = new Map<Participant, Cell>()
  const unusedPayments = [...payments]
  const quoteFees = new Map<string, bigint>()

  for (const ask of asks) {
    const quoteCollected = collectQuote(ask.token)
    for (const bid of bids) {
      if (!ask.left || !bid.left || ask.token !== bid.token || bid.order.price < ask.order.price)
        continue
      const price = byTime(ask, bid) <= 0 ? ask.order.price : bid.order.price
      const decimals = ask.decimals
      let baseAmt = ask.left
      const affordable = baseForQuote(bid.left, price, decimals)
      if (affordable < baseAmt) baseAmt = affordable
      let quoteAmt = quoteForBase(baseAmt, price, decimals)
      if (quoteAmt > bid.left) {
        baseAmt = baseForQuote(bid.left, price, decimals)
        quoteAmt = quoteForBase(baseAmt, price, decimals)
      }
      const nextNeeds = quoteForBase(baseAmt + 1n, price, decimals)
      const bidBinding = baseAmt > 0n && nextNeeds > bid.left
      if (bidBinding && quoteAmt < bid.left) quoteAmt = bid.left
      if (baseAmt === 0n || quoteAmt === 0n) {
        const bumpedBase = baseAmt > 1n ? baseAmt : 1n
        const bumpedQuote = quoteForBase(bumpedBase, price, decimals) || 1n
        if (bumpedBase > ask.left || bumpedQuote > bid.left) continue
        baseAmt = bumpedBase
        quoteAmt = bumpedQuote
      }
      const askFee = quoteCollected ? feeOf(quoteAmt, feePermille) : 0n
      const bidFee = feeOf(baseAmt, feePermille)
      if (
        !withinSlippage(
          quoteForBase(baseAmt, ask.order.price, decimals),
          quoteAmt - askFee,
          ask.order.slippageBps,
        ) ||
        !withinSlippage(
          baseForQuote(quoteAmt, bid.order.price, decimals),
          baseAmt - bidFee,
          bid.order.slippageBps,
        )
      )
        continue
      ask.left -= baseAmt
      bid.left -= quoteAmt
      if (askFee) quoteFees.set(ask.token, (quoteFees.get(ask.token) ?? 0n) + askFee)
      for (const [p, charge, received] of [
        [ask, askFee, quoteAmt],
        [bid, bidFee, baseAmt],
      ] as const) {
        p.net += received - charge
        p.base += baseAmt
        if (!paid.has(p)) {
          const index = unusedPayments.findIndex((cell) => sameScript(cell.output.lock, p.owner))
          if (index < 0) throw new Error('Unexpected settlement recipient')
          paid.set(p, unusedPayments.splice(index, 1)[0])
        }
        if (mine(p))
          trades.push({
            orderOutPoint: p.order.outPoint,
            originOutPoint: p.order.originOutPoint,
            payoutOutPoint: point(paid.get(p)!.out_point),
            fillIndex: trades.length,
            block: quantity(state.block_number),
            side: p.order.side,
            price,
            size: baseAmt,
            quote: quoteAmt,
            fee: charge,
          })
      }
    }
  }

  if (paid.size !== orders.length || unusedPayments.length)
    throw new Error('Incomplete settlement')

  const unusedResiduals = [...residuals]
  for (const p of orders) {
    const payout = paid.get(p)
    if (!payout || !sameScript(p.owner, payout.output.lock))
      throw new Error('Unexpected settlement recipient')
    if (paymentAmount(payout, p.order.side, p.token, p.owner) !== p.net)
      throw new Error('Settlement payment mismatch')
    const residualIndex = unusedResiduals.findIndex((cell) => {
      const decoded = decodeOrder(cell, marketFor(cid.args, p.token, timeoutBlocks), cid, watch)
      return (
        !!decoded &&
        sameScript(decoded.owner, p.owner) &&
        decoded.order.side === p.order.side &&
        decoded.order.amount === p.left
      )
    })
    if (p.left > 0n) {
      if (residualIndex < 0) throw new Error('Missing settlement residual')
      unusedResiduals.splice(residualIndex, 1)
    } else if (residualIndex >= 0) {
      throw new Error('Settlement residual mismatch')
    }
    if (!mine(p) || p.order.residualSeq) continue
    for (const trade of trades) {
      if (trade.orderOutPoint === p.order.outPoint)
        trade.history = orderProgress({
          payAsset: p.order.side === 'ask' ? 'CKB' : 'xUDT',
          limitPrice: p.order.price,
          originalInput: p.order.amount,
          remainingInput: p.left,
          filledBase: p.base,
        })
    }
  }
  if (unusedResiduals.length) throw new Error('Settlement residual mismatch')

  const unusedFees = [...fees]
  for (const [token, amount] of quoteFees) {
    const index = unusedFees.findIndex((cell) => tokenAmount(cell, token) === amount)
    if (index < 0) throw new Error('Settlement fee mismatch')
    unusedFees.splice(index, 1)
  }
  if (unusedFees.length) throw new Error('Settlement fee mismatch')
  return trades
}

function cacheKey(hash: string, quote: string, watch: Script) {
  return [hash32(hash), hash32(quote), scriptHash(watch)].join(':')
}

// Only committed settlements spend and recreate this State. Walk back to
// its known creation, so a refund or an unrelated wallet transfer cannot
// appear as a trade. Missing data is an error, not an empty trade history.
export async function readSettlements(
  rpc: Rpc,
  state: OutPoint,
  quote: string,
  watch: Script,
  deployment: { stateTypeHash: string; stateCreationHash: string },
  cidCodeHash: string,
  progress?: (rounds: number) => void,
): Promise<Trade[]> {
  const load = transactionReader(rpc)
  const cid: Script = { code_hash: cidCodeHash, hash_type: 'type', args: deployment.stateTypeHash }
  const seen = new Set<string>()
  const trades: Trade[] = []
  let op = { tx_hash: state.txHash, index: '0x' + state.index.toString(16) }
  for (;;) {
    if (seen.has(op.tx_hash)) throw new Error('Cyclic State history')
    seen.add(op.tx_hash)
    const result = await load(op)
    const current = outputAt(result, op)
    if (
      !result ||
      !current?.output.type ||
      scriptHash(current.output.type) !== deployment.stateTypeHash
    )
      throw new Error('Missing committed State')
    if (op.tx_hash === deployment.stateCreationHash && point(op).index === 0) return trades
    if (seen.size > MAX_HISTORY_ROUNDS) throw new Error('State history exceeds bound')
    progress?.(seen.size)

    const cached = roundCache.get(cacheKey(result.transaction.hash, quote, watch))
    if (cached) {
      if (cached.trades.length && cached.confirmedAt)
        trades.push(...cached.trades.map((fill) => ({ ...fill, confirmedAt: cached.confirmedAt! })))
      op = cached.parent
      continue
    }

    const { inputs, outputs, hash } = result.transaction
    if (inputs.length < 3 || inputs.length > 5) throw new Error('Invalid settlement inputs')
    const cells = await Promise.all(
      inputs.map(async ({ previous_output: prev }) => {
        const cell = outputAt(await load(prev), prev)
        if (!cell) throw new Error('Missing settlement input')
        return cell
      }),
    )
    const parents = cells.filter(
      (cell) => cell.output.type && sameScript(cell.output.type, current.output.type!),
    )
    const parent = parents[0]
    if (
      parents.length !== 1 ||
      !sameScript(parent.output.lock, current.output.lock) ||
      parent.output_data !== current.output_data
    )
      throw new Error('Broken State lineage')

    let fills: Fill[] = []
    let confirmedAt: string | undefined
    if (outputs.some((o) => sameScript(o.lock, watch))) {
      const payouts = outputs
        .map((_, i) => {
          const cell = outputAt(result, { tx_hash: hash, index: '0x' + i.toString(16) })
          if (!cell) throw new Error('Missing settlement output')
          return cell
        })
        .filter((_, i) => i !== point(op).index)
      fills = settlementFills(
        cells.filter((c) => c !== parent),
        payouts,
        current,
        cid,
        watch,
        quote,
      )
      if (fills.length) {
        const header = await rpc.call<{ timestamp: string }>(
          'get_header',
          hash32(result.tx_status.block_hash),
        )
        confirmedAt = new Date(Number(quantity(header.timestamp))).toISOString()
        trades.push(...fills.map((fill) => ({ ...fill, confirmedAt: confirmedAt! })))
      }
    }
    roundCache.set(cacheKey(hash, quote, watch), {
      parent: parent.out_point,
      trades: fills,
      confirmedAt,
    })
    op = parent.out_point
  }
}
