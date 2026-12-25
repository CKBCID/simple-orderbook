import { ccc } from '@ckb-ccc/core'
import {
  assembleTable,
  createCidArgs,
  decodeCidArgs,
  disassembleTable,
  encodeCidArgsHex,
  hexToBytes,
  scriptFromJson,
  scriptToJson,
} from '@ckb-cid/intention'
import { beforeEach, expect, it, vi } from 'vitest'
import vectors from '../../../../tests/fixtures/ccc-testnet.txt?raw'
import { point, quantity, scriptHash, type Cell, type Rpc } from './ckb'
import { encodeOrderPayload } from './orderbookCodec'
import { type Transaction } from './residuals'
import { clearSettlementHistoryCache, MAX_HISTORY_ROUNDS, readSettlements } from './settlements'
import { cidCodeHash, deployment } from './testnet'

const hash = (byte: string) => '0x' + byte.repeat(32)
const script = (s: ccc.Script) => ({ code_hash: s.codeHash, hash_type: s.hashType, args: s.args })
const cells: Cell[] = vectors
  .trim()
  .split('\n')
  .map((line, i) => {
    const [bytes, output_data] = line.split(' ')
    const output = ccc.CellOutput.fromBytes(bytes)
    return {
      out_point: { tx_hash: i ? hash(String(i + 10)) : deployment.stateCreationHash, index: '0x0' },
      output_data,
      block_number: ccc.numToHex(1000 + i),
      output: {
        capacity: ccc.numToHex(output.capacity),
        lock: script(output.lock),
        type: output.type ? script(output.type) : null,
      },
    }
  })
const owner = (cell: Cell) =>
  scriptToJson(decodeCidArgs(hexToBytes(cell.output.lock.args)).entry.userLock)
const state = cells[0]
const selected = { txHash: hash('ab'), index: 0 }
const stamp = Date.UTC(2026, 0, 3)
beforeEach(() => clearSettlementHistoryCache())
function fixture(pair = 0) {
  const ask = cells[1 + pair * 2],
    bid = cells[2 + pair * 2]
  const quote = scriptHash(bid.output.type!)
  const txs = new Map<string, Transaction>()
  const status = { status: 'committed', block_number: '0x400', block_hash: hash('ac') }
  for (const cell of [state, ask, bid]) {
    const hash = cell.out_point.tx_hash
    txs.set(hash, {
      tx_status: { ...status, block_number: cell.block_number },
      transaction: {
        hash,
        inputs: [],
        outputs: [cell.output],
        outputs_data: [cell.output_data],
      },
    })
  }
  // Payment layout from the offline Sequencer round using the same CCC
  // vectors as the contract suite. Only CKB fees are collected in this round.
  const transaction = {
    hash: selected.txHash,
    inputs: [state, ask, bid].map((cell) => ({ previous_output: cell.out_point })),
    outputs: [
      { ...state.output, capacity: '0x173699d385' },
      { lock: owner(ask), type: bid.output.type, capacity: '0x34e62ce00' },
      { lock: owner(bid), type: null, capacity: '0x17187ea20' },
    ],
    outputs_data: [state.output_data, bid.output_data, '0x'],
  }
  txs.set(selected.txHash, { tx_status: status, transaction })
  const call = vi.fn(async (method: string, id: string) =>
    method === 'get_header' ? { timestamp: ccc.numToHex(stamp) } : (txs.get(id) ?? null),
  )
  const read = (
    wallet = owner(ask),
    start = selected,
    token = quote,
    progress?: (count: number) => void,
  ) =>
    readSettlements(
      { call } as unknown as Rpc,
      start,
      token,
      wallet,
      deployment,
      cidCodeHash,
      progress,
    )
  return { ask, bid, transaction, call, read, txs }
}

it('reports the settlement rounds actually traversed, excluding State creation', async () => {
  const { read } = fixture()
  const progress = vi.fn()
  await read(undefined, undefined, undefined, progress)
  expect(progress.mock.calls).toEqual([[1]])
})

it.each([0, 1, 2, 3])(
  'reads verified payouts and filters the wallet on market %i',
  async (pair) => {
    const { ask, bid, read } = fixture(pair)
    expect(await read()).toMatchObject([
      {
        side: 'ask',
        size: 100000000n,
        quote: 100000000n,
        fee: 0n,
        price: 100000000n,
        orderOutPoint: point(ask.out_point),
        payoutOutPoint: { ...selected, index: 1 },
        confirmedAt: new Date(stamp).toISOString(),
      },
    ])
    expect(await read(owner(bid))).toMatchObject([
      {
        side: 'bid',
        fee: 300000n,
        orderOutPoint: point(bid.out_point),
        payoutOutPoint: { ...selected, index: 2 },
      },
    ])
    expect(await read(state.output.lock)).toEqual([])
    expect(await read(owner(ask), selected, hash('ef'))).toEqual([])
  },
)

it('handles a funded xUDT fee and rejects an uncommitted State', async () => {
  const { read, transaction, txs } = fixture()
  const tokenData = (amount: bigint) => ccc.hexFrom(ccc.numLeToBytes(amount, 16))
  transaction.outputs_data[1] = tokenData(99700000n)
  transaction.outputs.push({
    ...transaction.outputs[1],
    lock: { ...transaction.outputs[1].lock, args: '0x940f04ace4ba9f2e59ef1a1af6f99d9eea25ca8d' },
  })
  transaction.outputs_data.push(tokenData(300000n))
  expect(await read()).toMatchObject([{ fee: 300000n, quote: 100000000n }])
  txs.get(selected.txHash)!.tx_status.status = 'pending'
  await expect(read()).rejects.toThrow('Missing committed State')
})

it('fails the history read on a broken State lineage instead of returning partial rows', async () => {
  const { read, txs } = fixture()
  txs.get(deployment.stateCreationHash)!.transaction.outputs_data[0] = '0x'
  await expect(read()).rejects.toThrow('Broken State lineage')
})

it('distinguishes a State with no settlements from incomplete history or a mismatched payment', async () => {
  const { read, call, transaction, txs, bid } = fixture()
  expect(await read(undefined, point(state.out_point))).toEqual([])
  expect(call).toHaveBeenCalledTimes(1)
  transaction.outputs[2].capacity = '0x1'
  await expect(read()).rejects.toThrow()
  txs.delete(bid.out_point.tx_hash)
  await expect(read()).rejects.toThrow()
})

const tokenData = (amount: bigint) => ccc.hexFrom(ccc.numLeToBytes(amount, 16))
const occupied = (cell: Pick<Cell, 'output' | 'output_data'>) => {
  const typeBytes = cell.output.type ? 33 + hexToBytes(cell.output.type.args).length : 0
  return (
    BigInt(8 + 33 + hexToBytes(cell.output.lock.args).length + typeBytes + hexToBytes(cell.output_data).length) *
    100000000n
  )
}

const feeLock = {
  code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8',
  hash_type: 'type' as const,
  args: '0x940f04ace4ba9f2e59ef1a1af6f99d9eea25ca8d',
}
const feeUserLock = scriptFromJson(feeLock)

function rewriteOrder(
  cell: Cell,
  amount: bigint,
  out: string,
  residualSeq = 0n,
  orderTime = 0n,
  userLock?: ReturnType<typeof decodeCidArgs>['entry']['userLock'],
) {
  const decoded = decodeCidArgs(hexToBytes(cell.output.lock.args))
  const side = cell.output.type ? 'xUDT' : 'CKB'
  const payload = encodeOrderPayload(
    { pay: side, price: 100000000n, slippageBps: 50 },
    scriptHash(cell.output.type ?? cells[2].output.type!),
  )
  const fields = disassembleTable(payload)
  const seq = new Uint8Array(8)
  const time = new Uint8Array(8)
  new DataView(seq.buffer).setBigUint64(0, residualSeq, true)
  new DataView(time.buffer).setBigUint64(0, orderTime, true)
  const args = encodeCidArgsHex(
    createCidArgs({
      processTypeHash: decoded.processTypeHash,
      userLock: userLock ?? decoded.entry.userLock,
      payloadData: assembleTable([fields[0], fields[1], fields[2], fields[3], seq, time]),
    }),
  )
  const next: Cell = {
    ...cell,
    out_point: { tx_hash: out, index: '0x0' },
    output: { ...cell.output, lock: { ...cell.output.lock, args } },
    output_data: cell.output.type ? tokenData(amount) : '0x',
  }
  if (!cell.output.type) next.output.capacity = ccc.numToHex(occupied(next) + amount)
  else next.output.capacity = cell.output.capacity
  return next
}

function paymentCell(order: Cell, amount: bigint, hash: string, index: number): Cell {
  const owner = scriptToJson(decodeCidArgs(hexToBytes(order.output.lock.args)).entry.userLock)
  const ask = !order.output.type
  const output = {
    lock: owner,
    type: ask ? order.output.type ?? cells[2].output.type : null,
    capacity: '0x0',
  }
  const output_data = ask ? tokenData(amount) : '0x'
  const cell: Cell = {
    out_point: { tx_hash: hash, index: '0x' + index.toString(16) },
    block_number: '0x400',
    output,
    output_data,
  }
  cell.output.capacity = ccc.numToHex(occupied(cell) + (ask ? 0n : amount))
  return cell
}

it('reads every fill when one ask matches two bids', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const wideAsk = rewriteOrder(ask, 200000000n, hash('c1'))
  const firstBid = rewriteOrder(bid, 100000000n, hash('c2'))
  const secondBid = rewriteOrder(bid, 100000000n, hash('c3'))
  for (const cell of [wideAsk, firstBid, secondBid]) {
    txs.set(cell.out_point.tx_hash, {
      tx_status: { status: 'committed', block_number: cell.block_number, block_hash: hash('ac') },
      transaction: { hash: cell.out_point.tx_hash, inputs: [], outputs: [cell.output], outputs_data: [cell.output_data] },
    })
  }
  const askPay = paymentCell(wideAsk, 200000000n, selected.txHash, 1)
  const bidPay1 = paymentCell(firstBid, 99700000n, selected.txHash, 2)
  const bidPay2 = paymentCell(secondBid, 99700000n, selected.txHash, 3)
  txs.set(selected.txHash, {
    tx_status: { status: 'committed', block_number: '0x400', block_hash: hash('ac') },
    transaction: {
      hash: selected.txHash,
      inputs: [state, wideAsk, firstBid, secondBid].map((cell) => ({ previous_output: cell.out_point })),
      outputs: [state.output, askPay.output, bidPay1.output, bidPay2.output],
      outputs_data: [state.output_data, askPay.output_data, bidPay1.output_data, bidPay2.output_data],
    },
  })
  const fills = await read(owner(wideAsk), selected, quote)
  expect(fills).toHaveLength(2)
  expect(fills.map((fill) => fill.size)).toEqual([100000000n, 100000000n])
  expect(fills.every((fill) => fill.quote === 100000000n && fill.fee === 0n)).toBe(true)
})

it('reconciles a residual remainder and a collected fee Cell', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const wideAsk = rewriteOrder(ask, 200000000n, hash('d1'))
  const oneBid = rewriteOrder(bid, 100000000n, hash('d2'))
  for (const cell of [wideAsk, oneBid]) {
    txs.set(cell.out_point.tx_hash, {
      tx_status: { status: 'committed', block_number: cell.block_number, block_hash: hash('ac') },
      transaction: { hash: cell.out_point.tx_hash, inputs: [], outputs: [cell.output], outputs_data: [cell.output_data] },
    })
  }
  const residual = rewriteOrder(wideAsk, 100000000n, selected.txHash, 1n, quantity(wideAsk.block_number))
  residual.out_point = { tx_hash: selected.txHash, index: '0x3' }
  residual.block_number = '0x400'
  const askPay = paymentCell(wideAsk, 99700000n, selected.txHash, 1)
  const bidPay = paymentCell(oneBid, 99700000n, selected.txHash, 2)
  const fee: Cell = {
    out_point: { tx_hash: selected.txHash, index: '0x4' },
    block_number: '0x400',
    output: { lock: feeLock, type: bid.output.type, capacity: '0x0' },
    output_data: tokenData(300000n),
  }
  fee.output.capacity = ccc.numToHex(occupied(fee))
  txs.set(selected.txHash, {
    tx_status: { status: 'committed', block_number: '0x400', block_hash: hash('ac') },
    transaction: {
      hash: selected.txHash,
      inputs: [state, wideAsk, oneBid].map((cell) => ({ previous_output: cell.out_point })),
      outputs: [state.output, askPay.output, bidPay.output, residual.output, fee.output],
      outputs_data: [
        state.output_data,
        askPay.output_data,
        bidPay.output_data,
        residual.output_data,
        fee.output_data,
      ],
    },
  })
  expect(await read(owner(wideAsk), selected, quote)).toMatchObject([
    { side: 'ask', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
})

function seedOrder(txs: Map<string, Transaction>, cell: Cell) {
  txs.set(cell.out_point.tx_hash, {
    tx_status: { status: 'committed', block_number: cell.block_number, block_hash: hash('ac') },
    transaction: {
      hash: cell.out_point.tx_hash,
      inputs: [],
      outputs: [cell.output],
      outputs_data: [cell.output_data],
    },
  })
}

function commitSettlement(
  txs: Map<string, Transaction>,
  inputs: Cell[],
  outputs: Cell[],
) {
  txs.set(selected.txHash, {
    tx_status: { status: 'committed', block_number: '0x400', block_hash: hash('ac') },
    transaction: {
      hash: selected.txHash,
      inputs: inputs.map((cell) => ({ previous_output: cell.out_point })),
      outputs: outputs.map((cell) => cell.output),
      outputs_data: outputs.map((cell) => cell.output_data),
    },
  })
}

function feeCell(token: Cell['output']['type'], amount: bigint, index: number): Cell {
  const cell: Cell = {
    out_point: { tx_hash: selected.txHash, index: '0x' + index.toString(16) },
    block_number: '0x400',
    output: { lock: feeLock, type: token, capacity: '0x0' },
    output_data: tokenData(amount),
  }
  cell.output.capacity = ccc.numToHex(occupied(cell))
  return cell
}

it('reads a fee-lock trader fill with no residual and no fee Cell', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const feeAsk = rewriteOrder(ask, 100000000n, hash('e1'), 0n, 0n, feeUserLock)
  const oneBid = rewriteOrder(bid, 100000000n, hash('e2'))
  seedOrder(txs, feeAsk)
  seedOrder(txs, oneBid)
  const askPay = paymentCell(feeAsk, 100000000n, selected.txHash, 1)
  const bidPay = paymentCell(oneBid, 99700000n, selected.txHash, 2)
  commitSettlement(txs, [state, feeAsk, oneBid], [state, askPay, bidPay])
  expect(await read(feeLock, selected, quote)).toMatchObject([
    { side: 'ask', size: 100000000n, quote: 100000000n, fee: 0n, payoutOutPoint: { ...selected, index: 1 } },
  ])
  expect(await read(owner(oneBid), selected, quote)).toMatchObject([
    { side: 'bid', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
})

it('reads a fee-lock trader fill that leaves a CID residual', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const feeAsk = rewriteOrder(ask, 200000000n, hash('e3'), 0n, 0n, feeUserLock)
  const oneBid = rewriteOrder(bid, 100000000n, hash('e4'))
  seedOrder(txs, feeAsk)
  seedOrder(txs, oneBid)
  const residual = rewriteOrder(feeAsk, 100000000n, selected.txHash, 1n, quantity(feeAsk.block_number), feeUserLock)
  residual.out_point = { tx_hash: selected.txHash, index: '0x3' }
  residual.block_number = '0x400'
  const askPay = paymentCell(feeAsk, 100000000n, selected.txHash, 1)
  const bidPay = paymentCell(oneBid, 99700000n, selected.txHash, 2)
  commitSettlement(txs, [state, feeAsk, oneBid], [state, askPay, bidPay, residual])
  expect(await read(feeLock, selected, quote)).toMatchObject([
    { side: 'ask', size: 100000000n, quote: 100000000n, fee: 0n },
  ])
  expect(await read(owner(oneBid), selected, quote)).toMatchObject([{ side: 'bid', fee: 300000n }])
})

it('reads a fee-lock trader fill that also collects a trailing fee Cell', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const feeAsk = rewriteOrder(ask, 100000000n, hash('e5'), 0n, 0n, feeUserLock)
  const oneBid = rewriteOrder(bid, 100000000n, hash('e6'))
  seedOrder(txs, feeAsk)
  seedOrder(txs, oneBid)
  const askPay = paymentCell(feeAsk, 99700000n, selected.txHash, 1)
  const bidPay = paymentCell(oneBid, 99700000n, selected.txHash, 2)
  const fee = feeCell(bid.output.type, 300000n, 3)
  commitSettlement(txs, [state, feeAsk, oneBid], [state, askPay, bidPay, fee])
  expect(await read(feeLock, selected, quote)).toMatchObject([
    { side: 'ask', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
  expect(await read(owner(oneBid), selected, quote)).toMatchObject([{ side: 'bid', fee: 300000n }])
})

it('reads mixed traders when one payment uses the fee lock', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const wideAsk = rewriteOrder(ask, 200000000n, hash('e7'))
  const feeBid = rewriteOrder(bid, 100000000n, hash('e8'), 0n, 0n, feeUserLock)
  const otherBid = rewriteOrder(bid, 100000000n, hash('e9'))
  seedOrder(txs, wideAsk)
  seedOrder(txs, feeBid)
  seedOrder(txs, otherBid)
  const askPay = paymentCell(wideAsk, 200000000n, selected.txHash, 1)
  const feeBidPay = paymentCell(feeBid, 99700000n, selected.txHash, 2)
  const otherBidPay = paymentCell(otherBid, 99700000n, selected.txHash, 3)
  commitSettlement(txs, [state, wideAsk, feeBid, otherBid], [state, askPay, feeBidPay, otherBidPay])
  expect(await read(owner(wideAsk), selected, quote)).toHaveLength(2)
  expect(await read(feeLock, selected, quote)).toMatchObject([
    { side: 'bid', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
  expect(await read(owner(otherBid), selected, quote)).toMatchObject([
    { side: 'bid', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
})

it('reads a fee-lock residual fill that also collects a trailing fee Cell', async () => {
  const { ask, bid, txs, read } = fixture()
  const quote = scriptHash(bid.output.type!)
  const feeAsk = rewriteOrder(ask, 200000000n, hash('ea'), 0n, 0n, feeUserLock)
  const oneBid = rewriteOrder(bid, 100000000n, hash('eb'))
  seedOrder(txs, feeAsk)
  seedOrder(txs, oneBid)
  const residual = rewriteOrder(feeAsk, 100000000n, selected.txHash, 1n, quantity(feeAsk.block_number), feeUserLock)
  residual.out_point = { tx_hash: selected.txHash, index: '0x3' }
  residual.block_number = '0x400'
  const askPay = paymentCell(feeAsk, 99700000n, selected.txHash, 1)
  const bidPay = paymentCell(oneBid, 99700000n, selected.txHash, 2)
  const fee = feeCell(bid.output.type, 300000n, 4)
  commitSettlement(txs, [state, feeAsk, oneBid], [state, askPay, bidPay, residual, fee])
  expect(await read(feeLock, selected, quote)).toMatchObject([
    { side: 'ask', size: 100000000n, quote: 100000000n, fee: 300000n },
  ])
  expect(await read(owner(oneBid), selected, quote)).toMatchObject([{ side: 'bid', fee: 300000n }])
})

it('stops a State lineage walk that exceeds the bounded round cap', async () => {
  const { txs, read } = fixture()
  let parent = state
  for (let i = 0; i < MAX_HISTORY_ROUNDS + 1; i++) {
    const hashId = '0x' + (0xa0 + i).toString(16).padStart(64, '0')
    const next = { ...state, out_point: { tx_hash: hashId, index: '0x0' } }
    txs.set(hashId, {
      tx_status: { status: 'committed', block_number: '0x400', block_hash: hash('ac') },
      transaction: {
        hash: hashId,
        inputs: [parent, cells[1], cells[2]].map((cell) => ({ previous_output: cell.out_point })),
        outputs: [state.output],
        outputs_data: [state.output_data],
      },
    })
    parent = next
  }
  await expect(read(undefined, point(parent.out_point))).rejects.toThrow('State history exceeds bound')
})
