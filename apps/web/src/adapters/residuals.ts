import { orderProgress, priorityBlock, type Market } from '../domain/market'
import { point, sameScript, type Cell, type Output, type Point, type Rpc, type Script } from './ckb'
import { decodeOrder, type DecodedOrder } from './orderbookCodec'

export interface Transaction {
  tx_status: { status: string; block_number: string; block_hash: string }
  transaction: {
    hash: string
    inputs: { previous_output: Point }[]
    outputs: Output[]
    outputs_data: string[]
  }
}

export function outputAt(result: Transaction | null, op: Point): Cell | null {
  if (!result || result.tx_status.status !== 'committed') return null
  const tx = result.transaction
  const { index, txHash } = point(op)
  if (tx.hash !== txHash || !tx.outputs[index] || !tx.outputs_data[index]) return null
  return {
    out_point: op,
    block_number: result.tx_status.block_number,
    output: tx.outputs[index],
    output_data: tx.outputs_data[index],
  }
}

export function transactionReader(rpc: Rpc) {
  const cache = new Map<string, Promise<Transaction | null>>()
  function load(op: Point) {
    const { txHash } = point(op)
    const cached = cache.get(txHash)
    if (cached) return cached
    const result = rpc.call<Transaction | null>('get_transaction', txHash)
    if (cache.size >= 64) cache.delete(cache.keys().next().value!)
    cache.set(txHash, result)
    return result
  }

  return load
}

function matchesParent(child: DecodedOrder, parent: DecodedOrder) {
  const a = child.order
  const b = parent.order
  return (
    sameScript(child.owner, parent.owner) &&
    a.side === b.side &&
    a.price === b.price &&
    a.slippageBps === b.slippageBps &&
    a.residualSeq === b.residualSeq + 1n &&
    a.orderTime === priorityBlock(b) &&
    a.confirmationBlock >= b.confirmationBlock &&
    a.amount < b.amount
  )
}

// A CID lock can be created by anyone. Never trust the priority of a residual
// unless its creating transaction spent this State Cell and a matching parent.
export function residualReader(rpc: Rpc, market: Market, cid: Script, state: Cell) {
  const load = transactionReader(rpc)
  return async (live: DecodedOrder) => {
    let child = live
    // decodeOrder bounds sequence at 64 and matchesParent requires a decrement.
    while (child.order.residualSeq > 0n) {
      const op = child.cell.out_point
      const result = await load(op)
      const created = outputAt(result, op)
      if (
        !result ||
        !created ||
        created.block_number !== child.cell.block_number ||
        !sameScript(created.output.lock, child.cell.output.lock) ||
        created.output.capacity !== child.cell.output.capacity ||
        created.output_data !== child.cell.output_data ||
        !decodeOrder(created, market, cid)
      )
        return null
      const inputs = result.transaction.inputs
      // Verify accepts only the state input and up to four matched orders.
      if (inputs.length > 5) return null
      const cells = await Promise.all(
        inputs.map(async ({ previous_output: prev }) => outputAt(await load(prev), prev)),
      )
      let spendsState = false
      let parent: DecodedOrder | undefined
      for (const cell of cells) {
        if (!cell) continue
        if (
          cell.output.type &&
          state.output.type &&
          sameScript(cell.output.type, state.output.type) &&
          sameScript(cell.output.lock, state.output.lock)
        ) {
          spendsState = true
          continue
        }
        const candidate = decodeOrder(cell, market, cid)
        if (candidate && matchesParent(child, candidate)) parent = candidate
      }
      if (!spendsState || !parent) return null
      child = parent
    }
    const order = live.order
    order.originOutPoint = child.order.outPoint
    // For bids, the spent xUDT budget alone cannot recover gross CKB fills.
    if (order.side === 'ask') {
      order.history = orderProgress({
        payAsset: 'CKB',
        limitPrice: order.price,
        originalInput: child.order.amount,
        remainingInput: order.amount,
        filledBase: child.order.amount - order.amount,
      })
    }
    return order
  }
}
