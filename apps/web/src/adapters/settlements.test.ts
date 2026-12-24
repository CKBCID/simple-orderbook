import { ccc } from '@ckb-ccc/core'
import { decodeCidArgs, hexToBytes, scriptToJson } from '@ckb-cid/intention'
import { expect, it, vi } from 'vitest'
import vectors from '../../../../tests/fixtures/ccc-testnet.txt?raw'
import { point, scriptHash, type Cell, type Rpc } from './ckb'
import { type Transaction } from './residuals'
import { readSettlements } from './settlements'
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
