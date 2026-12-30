import { ccc } from '@ckb-ccc/core'
import { bytesToHex, decodeCidArgs, hexToBytes, TYPE_ID_CODE_HASH } from '@ckb-cid/intention'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createTestnetAdapterFromEnv, deployment, cidCodeHash } from './testnet'
import { createFeeRateCache } from './feeRate'
import { createTradingWallet, cidLockDep, testnetGenesis } from './wallet'
import { resolveTransactionStatus } from '../hooks/useOrderbook'
import { testnetTypeScript } from '../domain/tokens'
import { disconnectedSnapshot, type OrderRequest } from '../domain/market'
import type { Cell } from './ckb'
import { decodeState, encodeOrderPayload } from './orderbookCodec'

const hash = (byte: string) => '0x' + byte.repeat(32)
const typeId = (args: string) => ({
  code_hash: bytesToHex(TYPE_ID_CODE_HASH),
  hash_type: 'type' as const,
  args,
})
const state: Cell = {
  out_point: {
    tx_hash: '0x3666ac9581e62687fbd5e69bfcc7baa7b46d379d1b98036a5c99b39c3bf58492',
    index: '0x0',
  },
  block_number: '0x1',
  output: {
    capacity: '0xdc2a26f00',
    lock: {
      args: '0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad3260182b081fcaf10f169342ab4706d43504d',
      code_hash: '0x2147ad4526f95e2a2a0545355c0882f99835d18b30bfb0cb2d314c1af2165943',
      hash_type: 'type',
    },
    type: {
      args: '0x979a69d6528b0825c792308096a34b1b98aac2bb2281663f14efa947178dae32',
      code_hash: '0x00000000000000000000000000000000000000000000000000545950455f4944',
      hash_type: 'type',
    },
  },
  output_data:
    '0xaa010000140000001c00000065000000a90100001900000000000000490000001000000030000000310000009bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce80114000000940f04ace4ba9f2e59ef1a1af6f99d9eea25ca8d440100001400000060000000ac000000f80000004c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000c4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d44c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000d7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f4c0000000c0000002c00000000000000000000000000000000000000000000000000000000000000000000004836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c4c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000c6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a03',
}
const quote = '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4'
const script = (s: Cell['output']['lock']) =>
  ccc.Script.from({ codeHash: s.code_hash, hashType: s.hash_type, args: s.args })
const toCell = (cell: Cell) =>
  ccc.Cell.from({
    outPoint: { txHash: cell.out_point.tx_hash, index: cell.out_point.index },
    cellOutput: {
      capacity: cell.output.capacity,
      lock: script(cell.output.lock),
      type: cell.output.type ? script(cell.output.type) : undefined,
    },
    outputData: cell.output_data,
  })
function rpcScript(s: ccc.Script) {
  return { code_hash: s.codeHash, hash_type: s.hashType, args: s.args }
}
beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// Real CCC input collection, fee completion and SDK transaction construction.
// Only RPC responses, the signature prompt and the actual broadcast are replaced.
async function fixture(pay: OrderRequest['pay'], token = quote) {
  const owner = ccc.ClientPublicTestnet.open({ urls: ['http://127.0.0.1:1'] })
  const client = owner.value
  const signer = new ccc.SignerCkbPublicKey(
    client,
    '0x02' + (pay === 'CKB' ? '33' : '44').repeat(32),
  )
  const address = await signer.getRecommendedAddressObj()
  const lock = rpcScript(address.script)
  const capacity: Cell = {
    out_point: { tx_hash: hash('12'), index: '0x0' },
    block_number: '0x2',
    output: { capacity: ccc.numToHex(1000_00000000n), lock, type: null },
    output_data: '0x',
  }
  const udt: Cell = {
    out_point: { tx_hash: hash('13'), index: '0x0' },
    block_number: '0x2',
    output: { capacity: ccc.numToHex(142_00000000n), lock, type: testnetTypeScript(token)! },
    output_data: ccc.hexFrom(ccc.numLeToBytes(10_00000000n, 16)),
  }
  const code: Cell = {
    ...capacity,
    out_point: { tx_hash: cidLockDep.outPoint.txHash, index: '0x0' },
    output: {
      ...capacity.output,
      type: typeId('0xdfe0a1416c7373e8aaae5257445e940b6ff08e9cbc62ebca8541d28997370f25'),
    },
  }
  const orders: Cell[] = []
  const chain = { tip: 40n, genesis: testnetGenesis, active: true, feeRate: 1000n, live: true }
  const walletCells = [capacity, udt]
  const find = async (point: ccc.OutPointLike) =>
    [state, code, ...walletCells, ...(chain.live ? orders : [])]
      .map(toCell)
      .find((c) => c.outPoint.eq(point))
  const sign = vi.fn(async (tx: ccc.Transaction) => tx)
  const broadcast = vi.fn(async (tx: ccc.Transaction) => tx.hash())
  Object.assign(client, {
    getCellLive: find,
    getCell: find,
    getHeaderByNumberNoCache: async () => ({ hash: chain.genesis }),
    getFeeRate: async () => chain.feeRate,
    findSingletonCellByType: async () => undefined,
    findCellsByLock: async function* () {
      yield toCell(capacity)
    },
    findCells: async function* (key: ccc.ClientIndexerSearchKeyLike) {
      for (const cell of walletCells.map(toCell)) {
        if (!!key.filter?.script === !!cell.cellOutput.type) yield cell
      }
    },
    getTransaction: async () => ({ status: 'committed', blockNumber: 40n }),
    getTipHeader: async () => ({ number: chain.tip, hash: hash('ee') }),
    sendTransaction: broadcast,
  })
  Object.assign(client.requestor, {
    request: async (method: string) => {
      if (method !== 'get_transaction') throw new Error(method)
      return { tx_status: { status: 'committed', block_number: '0x28', block_hash: hash('dd') } }
    },
  })
  Object.assign(signer, { getAddressObjs: async () => [address], signTransaction: sign })
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body))
    const script = params?.[0]?.script
    const result =
      method === 'get_blockchain_info'
        ? { chain: 'ckb_testnet' }
        : method === 'get_live_cell'
          ? {
              status: 'live',
              cell: {
                output: {
                  type: typeId(
                    '0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5',
                  ),
                },
              },
            }
          : method === 'get_indexer_tip'
            ? { block_number: ccc.numToHex(chain.tip), block_hash: hash('ee') }
            : method === 'get_tip_header'
              ? { number: ccc.numToHex(chain.tip), hash: hash('ee') }
              : {
                objects:
                  params?.[0]?.script_type === 'type'
                    ? [
                        {
                          block_number: '0x1',
                          out_point: {
                            tx_hash:
                              '0x87272eeae98e3d8b6d5ffcb505c82db7cfd82b6785fd7ba9ba637615052a2bfb',
                            index: '0x0',
                          },
                          output: {
                            lock: {
                              code_hash: hash('00'),
                              hash_type: 'type',
                              args: '0x',
                            },
                            capacity: '0x174876e800',
                            type: typeId(
                              '0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5',
                            ),
                          },
                          output_data: '0x',
                        },
                      ]
                    : script.code_hash === deployment.codeHash
                    ? [state]
                    : script.code_hash === cidCodeHash
                      ? orders
                      : walletCells,
                last_cursor: '0x',
              }
    return Response.json({ id, result, jsonrpc: '2.0' })
  })
  const feeRates = createFeeRateCache(client)
  await feeRates.get()
  const wallet = await createTradingWallet(signer, () => chain.active, feeRates)
  const adapter = createTestnetAdapterFromEnv({ VITE_XUDT_TYPE_HASH: token }, wallet)
  const read = () => adapter.read(new AbortController().signal)
  const snapshot = await read()
  const request: OrderRequest = {
    address: address.toString(),
    marketId: snapshot.market.id,
    amount: 100000000n,
    pay,
    price: 100000000n,
    feePermille: 3,
    slippageBps: 50,
  }
  function confirm(tx: ccc.Transaction) {
    const output = tx.outputs[0]
    orders.push({
      out_point: { tx_hash: tx.hash(), index: '0x0' },
      block_number: '0x28',
      output: {
        lock: rpcScript(output.lock),
        type: output.type ? rpcScript(output.type) : null,
        capacity: ccc.numToHex(output.capacity),
      },
      output_data: tx.outputsData[0],
    })
    return {
      address: request.address,
      marketId: request.marketId,
      route: 'timeout_burn' as const,
      outPoint: { txHash: tx.hash(), index: 0 },
    }
  }
  return { adapter, request, sign, broadcast, confirm, read, chain, owner, address }
}

it('uses the cached market, capacity and network fee rate for previews, then validates afresh before signing', async () => {
  const { adapter, request, read, owner, sign } = await fixture('xUDT')
  const snapshot = await read()
  const calls = vi.spyOn(globalThis, 'fetch')
  const network = vi.spyOn(owner.value, 'getHeaderByNumberNoCache')
  const rate = vi.spyOn(owner.value, 'getFeeRate')
  const collect = vi.spyOn(owner.value, 'findCells')
  const prepared = await adapter.prepareOrder(request)
  expect(calls).not.toHaveBeenCalled()
  expect(network).not.toHaveBeenCalled()
  expect(rate).not.toHaveBeenCalled()
  expect(collect).toHaveBeenCalled()
  expect(snapshot.account?.orderCapacity?.xUDT).toBe(prepared.occupiedCapacity)
  expect(snapshot.account?.orderCapacity?.CKB).toBe(28000000000n)
  expect(sign).not.toHaveBeenCalled()
  await adapter.placeOrder(prepared.request)
  expect(calls).toHaveBeenCalled()
  expect(network).toHaveBeenCalled()
  expect(rate).toHaveBeenCalled()
  await owner.dispose()
})

it('loads only balances on connection and removes all wallet decorations locally on disconnect', async () => {
  const { adapter, request, confirm, broadcast, read, owner } = await fixture('CKB')
  await adapter.prepareOrder(request)
  await adapter.placeOrder(request)
  confirm(broadcast.mock.calls[0][0])
  const live = await read()
  expect(live.account?.orders[0].blocksUntilCancel).toBe(25n)
  const calls = vi.spyOn(globalThis, 'fetch')
  const guest = disconnectedSnapshot(live)
  expect(calls).not.toHaveBeenCalled()
  expect(guest.account).toBeNull()
  expect(guest.readOnly).toBe(true)
  expect(guest.book.asks[0].cells[0].mine).toBe(false)
  expect(guest.book.asks[0].cells[0].blocksUntilCancel).toBeUndefined()
  expect(live.book.asks[0].cells[0].mine).toBe(true)
  const { signal } = new AbortController()
  const stages: string[] = []
  const connected = await adapter.readWallet!(guest, signal, (step) => stages.push(step))
  expect(stages).toEqual(['balance', 'verify'])
  expect(connected.account?.balances).toEqual(live.account?.balances)
  expect(connected.account?.ordersStatus).toBe('loading')
  expect(connected.account?.historyStatus).toBe('loading')
  expect(connected.book).toEqual(guest.book)
  const requests = calls.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))
  expect(
    requests.filter((r) => r.method === 'get_cells').map((r) => r.params[0].script_search_mode),
  ).toEqual(['exact'])
  expect(requests.some((r) => r.method === 'get_transaction')).toBe(false)
  calls.mockClear()
  const complete = await adapter.read(signal, (step) => stages.push(step))
  expect(stages.slice(2)).toEqual(['network', 'market', 'orders', 'verify', 'depth'])
  const cache = createTestnetAdapterFromEnv({ VITE_XUDT_TYPE_HASH: quote }).cachedMarket?.()
  expect(cache?.snapshot.readOnly).toBe(true)
  expect(cache?.snapshot.account).toBeNull()
  expect(cache?.snapshot.book.asks[0].cells[0].mine).toBe(false)
  expect(cache?.snapshot.book.asks[0].cells[0].blocksUntilCancel).toBeUndefined()
  expect(cache?.snapshot.book.asks[0].price).toBe(live.book.asks[0].price)
  expect(
    createTestnetAdapterFromEnv({
      VITE_XUDT_TYPE_HASH: quote,
      VITE_CKB_RPC_URL: 'https://other.invalid',
    }).cachedMarket?.(),
  ).toBeUndefined()
  expect(complete.account?.ordersStatus).toBe('ready')
  expect(complete.account?.orders).toEqual(live.account?.orders)
  expect(complete.account?.balances).toEqual(connected.account?.balances)
  expect(
    calls.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)))
      .filter((r) => r.method === 'get_cells' && r.params[0].script_search_mode === 'exact')
      .every((r) => r.params[0].script_type === 'type'),
  ).toBe(true)
  await owner.dispose()
})

it('checks balances again when the indexer advances between wallet and order reads', async () => {
  const { adapter, chain, read, owner } = await fixture('xUDT')
  const guest = disconnectedSnapshot(await read())
  const { signal } = new AbortController()
  await adapter.readWallet!(guest, signal)
  chain.tip++
  const calls = vi.spyOn(globalThis, 'fetch')
  await adapter.read(signal)
  expect(
    calls.mock.calls
      .map(([, init]) => JSON.parse(String(init?.body)))
      .some((r) => r.method === 'get_cells' && r.params[0].script_search_mode === 'exact'),
  ).toBe(true)
  await owner.dispose()
})

it.each(['CKB', 'xUDT'] as const)(
  'places and reclaims a %s order at the live State timeout',
  async (pay) => {
    const { adapter, request, sign, broadcast, confirm, read, chain, owner, address } =
      await fixture(pay)
    const steps: string[] = []
    const progress = (stage: string) => steps.push(stage)
    const preview = await adapter.prepareOrder(request, undefined, progress)
    expect(steps.splice(0)).toEqual(['rate', 'build', 'fee'])
    expect(console.info).not.toHaveBeenCalled()
    expect(sign).not.toHaveBeenCalled()
    expect(preview.occupiedCapacity).toBe((pay === 'CKB' ? 280n : 329n) * 100000000n)
    expect(preview.networkFee).toBeGreaterThan(0n)
    const receipt = await adapter.placeOrder(preview.request, progress)
    expect(steps.splice(0)).toEqual(['recheck', 'build', 'fee', 'sign', 'send'])
    expect(receipt.status).toBe('pending')
    const order = broadcast.mock.calls[0][0]
    const logs = vi.mocked(console.info).mock.calls
    expect(logs[0]).toEqual([
      '[Orderbook] transaction',
      expect.objectContaining({
        action: 'place',
        txHash: order.hash(),
        feeShannons: preview.networkFee.toString(),
        transaction: expect.objectContaining({
          inputs: expect.any(Array),
          outputs_data: order.outputsData,
          outputs: expect.arrayContaining([
            expect.objectContaining({ lock: rpcScript(order.outputs[0].lock) }),
          ]),
        }),
      }),
    ])
    expect(logs[0][1].transaction).not.toHaveProperty('witnesses')
    expect(logs[1]).toEqual([
      '[Orderbook] broadcast',
      expect.objectContaining({ action: 'place', txHash: order.hash(), status: 'pending' }),
    ])
    expect(receipt.orderOutPoint).toEqual({ txHash: order.hash(), index: 0 })
    expect(receipt.orderCapacity).toBe(order.outputs[0].capacity)
    const args = decodeCidArgs(hexToBytes(order.outputs[0].lock.args))
    expect(bytesToHex(args.processTypeHash)).toBe(deployment.stateTypeHash)
    expect(args.entry.payload.data).toEqual(encodeOrderPayload(request, quote))
    expect(order.outputs[0].type?.hash()).toBe(pay === 'CKB' ? undefined : quote)
    const cancel = confirm(order)
    chain.tip = 64n
    expect((await read()).account?.orders[0].blocksUntilCancel).toBe(1n)
    await expect(adapter.prepareCancel!(cancel)).rejects.toThrow()
    chain.tip = 65n
    const refund = await adapter.prepareCancel!(cancel, undefined, progress)
    expect(steps.splice(0)).toEqual(['recheck', 'cell', 'reclaim', 'fee'])
    expect(refund.refund.xUDT).toBe(pay === 'CKB' ? 0n : request.amount)
    expect(sign).toHaveBeenCalledTimes(1)
    await adapter.cancelOrder!(refund.request, progress)
    expect(steps).toEqual(['recheck', 'cell', 'reclaim', 'fee', 'sign', 'send'])
    const burn = broadcast.mock.calls[1][0]
    expect(logs[2][1]).toMatchObject({
      action: 'cancel',
      txHash: burn.hash(),
      transaction: { header_deps: burn.headerDeps },
    })
    expect(logs[3][1]).toMatchObject({ action: 'cancel', txHash: burn.hash(), status: 'pending' })
    expect(burn.outputs[0].capacity).toBe(order.outputs[0].capacity)
    expect(burn.outputsData[0]).toBe(order.outputsData[0])
    expect(burn.outputs[0].lock).toEqual(address.script)
    expect(burn.headerDeps).toEqual([hash('dd'), hash('ee')])
    expect(burn.cellDeps.some((d) => d.outPoint.eq(toCell(state).outPoint))).toBe(true)
    await owner.dispose()
  },
)

it('reports the original placement block for a live output or its residual without an extra RPC', async () => {
  const { adapter, request, confirm, broadcast, read, owner } = await fixture('CKB')
  const preview = await adapter.prepareOrder(request)
  const receipt = await adapter.placeOrder(preview.request)
  confirm(broadcast.mock.calls[0][0])
  const snapshot = await read()
  const live = snapshot.account!.orders[0]
  const lookup = vi.spyOn(adapter, 'getTransactionStatus')
  const residual = {
    ...live,
    originOutPoint: live.outPoint,
    outPoint: { txHash: hash('ef'), index: 1 },
    orderTime: 40n,
    confirmationBlock: 45n,
    residualSeq: 1n,
  }
  for (const cell of [live, residual]) {
    snapshot.account!.orders = [cell]
    expect(
      await resolveTransactionStatus(adapter, snapshot, receipt, new AbortController().signal),
    ).toBe('committed')
    expect(console.info).toHaveBeenLastCalledWith(
      '[Orderbook] status',
      expect.objectContaining({
        source: 'indexer',
        status: 'committed',
        txHash: receipt.txHash,
        blockNumber: '40',
        liveOutPoint: cell.outPoint,
        orderOutPoint: receipt.orderOutPoint,
      }),
    )
  }
  expect(lookup).not.toHaveBeenCalled()
  await owner.dispose()
})

it('requires fresh consent for changed fees, accounts and networks', async () => {
  const { adapter, request, sign, chain, owner } = await fixture('CKB')
  await expect(adapter.placeOrder(request)).rejects.toThrow()
  await adapter.prepareOrder(request)
  chain.feeRate = 5000n
  await expect(adapter.placeOrder(request)).rejects.toThrow()
  await adapter.prepareOrder(request)
  chain.genesis = hash('00')
  await expect(adapter.placeOrder(request)).rejects.toThrow('Wrong testnet')
  chain.genesis = testnetGenesis
  await adapter.prepareOrder(request)
  chain.active = false
  await expect(adapter.placeOrder(request)).rejects.toThrow()
  expect(sign).not.toHaveBeenCalled()
  await owner.dispose()
})

it('never broadcasts a declined or modified transaction', async () => {
  const { adapter, request, sign, broadcast, owner } = await fixture('CKB')
  await adapter.prepareOrder(request)
  sign.mockRejectedValueOnce(new Error('Declined'))
  await expect(adapter.placeOrder(request)).rejects.toThrow('Declined')
  sign.mockImplementationOnce(async (tx) => {
    tx.outputs[0].capacity += 1n
    return tx
  })
  await adapter.prepareOrder(request)
  await expect(adapter.placeOrder(request)).rejects.toThrow('altered')
  expect(broadcast).not.toHaveBeenCalled()
  await owner.dispose()
})

it('retains the signed hash after a lost broadcast response and never replays the preview', async () => {
  const { adapter, request, sign, broadcast, owner } = await fixture('CKB')
  broadcast.mockRejectedValueOnce(new Error('lost response'))
  await adapter.prepareOrder(request)
  const receipt = await adapter.placeOrder(request)
  expect(receipt.status).toBe('unknown')
  expect(console.info).toHaveBeenCalledWith(
    '[Orderbook] broadcast',
    expect.objectContaining({ status: 'unknown', txHash: receipt.txHash }),
  )
  expect(JSON.stringify(vi.mocked(console.info).mock.calls)).not.toContain('lost response')
  expect(receipt.orderCapacity).toBeGreaterThan(0n)
  expect(receipt.orderOutPoint).toEqual({ txHash: receipt.txHash, index: 0 })
  expect(receipt.txHash).toBe(sign.mock.calls[0][0].hash())
  await expect(adapter.placeOrder(request)).rejects.toThrow()
  expect(broadcast).toHaveBeenCalledTimes(1)
  await owner.dispose()
})

// Consumed by tests/src/e2e.rs, including the exact deployed State output.
// One line per Cell: serialized CellOutput and raw Cell data, both hex.
it('pins the CCC outputs consumed by the four-market CKB-VM test', async () => {
  const outputs = [ccc.hexFrom(toCell(state).cellOutput.toBytes()) + ' ' + state.output_data]
  for (const token of decodeState(state.output_data).quotes) {
    for (const pay of ['CKB', 'xUDT'] as const) {
      const { adapter, request, broadcast, owner } = await fixture(pay, token)
      const preview = await adapter.prepareOrder(request)
      await adapter.placeOrder(preview.request)
      const tx = broadcast.mock.calls[0][0]
      outputs.push(ccc.hexFrom(tx.outputs[0].toBytes()) + ' ' + tx.outputsData[0])
      await owner.dispose()
    }
  }
  await expect(outputs.join('\n') + '\n').toMatchFileSnapshot(
    '../../../../tests/fixtures/ccc-testnet.txt',
  )
})

it('does not sign a spent order or an altered preview', async () => {
  const { adapter, request, confirm, broadcast, sign, chain, owner } = await fixture('xUDT')
  await adapter.prepareOrder(request)
  request.amount += 1n
  await expect(adapter.placeOrder(request)).rejects.toThrow()
  expect(sign).not.toHaveBeenCalled()
  await adapter.prepareOrder(request)
  await adapter.placeOrder(request)
  const cancel = confirm(broadcast.mock.calls[0][0])
  chain.tip = 65n
  await adapter.prepareCancel!(cancel)
  chain.live = false
  await expect(adapter.cancelOrder!(cancel)).rejects.toThrow()
  expect(sign).toHaveBeenCalledTimes(1)
  await owner.dispose()
})
