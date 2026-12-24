import { hexToBytes } from '@ckb-cid/intention'
import { orderProgress, priorityBlock, type OutPoint, type Trade } from '../domain/market'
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

// The pinned Process has four CKB pairs. Both assets and the price use 8 decimals.
const unit = 100000000n

// One payment per spent order may cover several fills. Replay the bounded
// price-time window (match_engine.rs), then reconcile net payments before
// displaying any execution. A fee Cell is optional for each xUDT.
function settlementFills(
  inputs: Cell[],
  outputs: Cell[],
  state: Cell,
  cid: Script,
  watch: Script,
  quoteHash: string,
) {
  const { quotes, timeoutBlocks, feePermille } = decodeState(state.output_data)
  const markets = quotes.map((q) => marketFor(cid.args, q, timeoutBlocks))
  const orders = inputs.map((input, index) => {
    for (const market of markets) {
      const decoded = decodeOrder(input, market, cid, watch)
      if (decoded)
        return {
          ...decoded,
          index,
          token: market.quoteTypeHash,
          left: decoded.order.amount,
          net: 0n,
          base: 0n,
        }
    }
    throw new Error('Missing settlement order')
  })
  type Participant = (typeof orders)[number]
  const mine = (p: Participant) => p.order.mine && p.token === quoteHash
  if (!orders.some(mine)) return []
  const byTime = (a: Participant, b: Participant) =>
    Number(priorityBlock(a.order) - priorityBlock(b.order)) || a.index - b.index
  const asks = orders
    .filter((p) => p.order.side === 'ask')
    .sort((a, b) => Number(a.order.price - b.order.price) || byTime(a, b))
  const bids = orders
    .filter((p) => p.order.side === 'bid')
    .sort((a, b) => Number(b.order.price - a.order.price) || byTime(a, b))
  const payments = new Map<Participant, Cell>()
  const trades: Omit<Trade, 'confirmedAt'>[] = []
  const fee = (amount: bigint) => (amount * BigInt(feePermille)) / 1000n
  const minimum = (p: Participant, amount: bigint) =>
    (amount * BigInt(10000 - p.order.slippageBps)) / 10000n
  for (const ask of asks) {
    const collect = outputs
      .slice(orders.length)
      .some(
        (cell) => cell.output.lock.code_hash !== cid.code_hash && tokenAmount(cell, ask.token) > 0n,
      )
    for (const bid of bids) {
      if (!ask.left || !bid.left || ask.token !== bid.token || bid.order.price < ask.order.price)
        continue
      const price = byTime(ask, bid) < 0 ? ask.order.price : bid.order.price
      const affordable = (bid.left * unit) / price
      const size = (ask.left < affordable ? ask.left : affordable) || 1n
      // A binding bid delivers its rounding remainder to the seller.
      const quote =
        affordable && ((size + 1n) * price) / unit > bid.left
          ? bid.left
          : (size * price) / unit || 1n
      if (quote > bid.left) continue
      const sellerFee = collect ? fee(quote) : 0n
      const buyerFee = fee(size)
      if (
        quote - sellerFee < minimum(ask, (size * ask.order.price) / unit) ||
        size - buyerFee < minimum(bid, (quote * unit) / bid.order.price)
      )
        continue
      ask.left -= size
      bid.left -= quote
      for (const p of [ask, bid]) {
        if (!payments.has(p)) payments.set(p, outputs[payments.size])
        const payout = payments.get(p)!
        const charge = p === ask ? sellerFee : buyerFee
        p.net += (p === ask ? quote : size) - charge
        p.base += size
        if (mine(p))
          trades.push({
            orderOutPoint: p.order.outPoint,
            originOutPoint: p.order.originOutPoint,
            payoutOutPoint: point(payout.out_point),
            fillIndex: trades.length,
            block: quantity(state.block_number),
            side: p.order.side,
            price,
            size,
            quote,
            fee: charge,
          })
      }
    }
  }
  if (payments.size !== orders.length) throw new Error('Incomplete settlement')
  for (const [p, payout] of payments) {
    if (!payout || !sameScript(p.owner, payout.output.lock))
      throw new Error('Unexpected settlement recipient')
    const amount =
      p.order.side === 'ask'
        ? tokenAmount(payout, p.token)
        : !payout.output.type && payout.output_data === '0x'
          ? quantity(payout.output.capacity) - BigInt(41 + hexToBytes(p.owner.args).length) * unit
          : 0n
    if (amount !== p.net) throw new Error('Settlement payment mismatch')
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
  return trades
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
    progress?.(seen.size)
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
    if (outputs.some((o) => sameScript(o.lock, watch))) {
      const payouts = outputs
        .map((_, i) => {
          const cell = outputAt(result, { tx_hash: hash, index: '0x' + i.toString(16) })
          if (!cell) throw new Error('Missing settlement output')
          return cell
        })
        .filter((_, i) => i !== point(op).index)
      const fills = settlementFills(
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
        const confirmedAt = new Date(Number(quantity(header.timestamp))).toISOString()
        trades.push(...fills.map((fill) => ({ ...fill, confirmedAt })))
      }
    }
    op = parent.out_point
  }
}
