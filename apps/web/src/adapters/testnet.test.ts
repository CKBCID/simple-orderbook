import {
  assembleTable,
  bytesToHex,
  createCidArgs,
  disassembleTable,
  encodeCidArgsHex,
  hexToBytes,
  scriptFromJson,
  TYPE_ID_CODE_HASH,
} from '@ckb-cid/intention'
import { bech32m } from '@scure/base'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createTestnetAdapter, createTestnetAdapterFromEnv } from './testnet'

import { encodeOrderPayload } from './orderbookCodec'
import { testnetTypeScript } from '../domain/tokens'
import { scriptHash } from './ckb'

const hash = (byte: string) => '0x' + byte.repeat(32)
const codeHash = '0x2147ad4526f95e2a2a0545355c0882f99835d18b30bfb0cb2d314c1af2165943'
const cidHash = '0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326'
const typeId = { code_hash: bytesToHex(TYPE_ID_CODE_HASH), hash_type: 'type', args: hash('aa') }
const processTypeHash = '0x8f20ed3602ef8465071bf7b91d6444fe04f3035daa0f93599c7f665eebb11761'
const token = {
  code_hash: '0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95',
  hash_type: 'data1',
  args: hash('bb'),
}
const quote = '0x504b43d372a47ee3fb775bea3b230876a649e39705a9fa55036ee221331e74b3'
// Golden bytes from simple_orderbook_policy::{encode_state, encode_payload_v0}.
const stateData =
  '0xba000000140000001c00000065000000b90000002a000000000000004900000010000000300000003100000022222222222222222222222222222222222222222222222222222222222222220114000000010101010101010101010101010101010101010154000000080000004c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000504b43d372a47ee3fb775bea3b230876a649e39705a9fa55036ee221331e74b307'
const bid =
  '0x490000001c0000001d00000021000000310000003900000041000000000000000040597307000000000000000000000000320000000000000000000000000000000000000000000000'
const ask =
  '0x690000001c0000001d000000410000005100000059000000610000000001000000504b43d372a47ee3fb775bea3b230876a649e39705a9fa55036ee221331e74b340597307000000000000000000000000320000000000000000000000000000000000000000000000'
it('encodes new asks and bids exactly like the Rust Process', () => {
  for (const [pay, expected] of [
    ['CKB', ask],
    ['xUDT', bid],
  ] as const) {
    const order = { pay, price: 125000000n, slippageBps: 50 }
    expect(bytesToHex(encodeOrderPayload(order, quote))).toBe(expected)
    expect(() => encodeOrderPayload({ ...order, price: 1n << 128n }, quote)).toThrow()
    expect(() => encodeOrderPayload({ ...order, slippageBps: 10001 }, quote)).toThrow()
  }
})

it('reconstructs each allowlisted token by its complete script hash', () => {
  for (const hash of [
    '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4',
    '0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f',
    '0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c',
    '0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a',
  ]) {
    expect(scriptHash(testnetTypeScript(hash)!)).toBe(hash)
  }
  expect(testnetTypeScript(quote)).toBeUndefined()
})

const user = {
  code_hash: '0x9bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce8',
  hash_type: 'type',
  args: '0x' + '11'.repeat(20),
}
const address = bech32m.encode(
  'ckt',
  bech32m.toWords(hexToBytes('0x00' + user.code_hash.slice(2) + '01' + user.args.slice(2))),
  false,
)
const state = {
  block_number: '0x8',
  out_point: { tx_hash: hash('82'), index: '0x0' },
  output: {
    lock: { code_hash: codeHash, hash_type: 'type', args: cidHash + '01abcd' },
    capacity: '0x174876e800',
    type: typeId,
  },
  output_data: stateData,
}
function order(payload: string, index: number, buy = false) {
  const args = encodeCidArgsHex(
    createCidArgs({
      processTypeHash: hexToBytes(processTypeHash),
      userLock: scriptFromJson(user),
      payloadData: hexToBytes(payload),
    }),
  )
  return {
    block_number: '0x10',
    out_point: { tx_hash: hash('33'), index: '0x' + index.toString(16) },
    output: {
      lock: { code_hash: cidHash, hash_type: 'type', args },
      // This 20-byte user lock gives an ask 239 bytes of CID args + 41 bytes overhead.
      capacity: '0x' + ((buy ? 336n : 282n) * 100000000n).toString(16),
      type: buy ? token : null,
    },
    output_data: buy ? '0x0000e8890423c78a0000000000000000' : '0x', // 10 xUDT
  }
}

// Process.init_state bytes checked against the live State at block 23,489,361.
const fourMarketData =
  '0xaa010000140000001c00000065000000a90100001900000000000000490000001000000030000000310000009bd7e06f3ecf4be0f2fcd2188b23f1b9fcc88e5d4b65a8637b17723bbda3cce80114000000940f04ace4ba9f2e59ef1a1af6f99d9eea25ca8d440100001400000060000000ac000000f80000004c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000c4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d44c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000d7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f4c0000000c0000002c00000000000000000000000000000000000000000000000000000000000000000000004836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c4c0000000c0000002c0000000000000000000000000000000000000000000000000000000000000000000000c6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a03'

// Only the HTTP transport is replaced. Exercise the real wire format and codecs.
function chain(states: unknown[] = [state], pages: unknown[][] = [[]]) {
  const tip = { block_number: '0x40', block_hash: hash('99') }
  const code = {
    ...typeId,
    args: '0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5',
  }
  const liveCode = {
    block_number: '0x1',
    out_point: {
      tx_hash: '0x87272eeae98e3d8b6d5ffcb505c82db7cfd82b6785fd7ba9ba637615052a2bfb',
      index: '0x0',
    },
    output: {
      lock: { code_hash: hash('00'), hash_type: 'type', args: '0x' },
      capacity: '0x174876e800',
      type: code,
    },
    output_data: '0x',
  }
  const calls: string[] = []
  const results: Record<string, unknown> = {
    get_blockchain_info: { chain: 'ckb_testnet' },
    get_live_cell: { status: 'dead' },
    get_indexer_tip: tip,
    liveCode: { objects: [liveCode], last_cursor: '0x' },
  }
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body))
    calls.push(method)
    let result = results[method]
    if (method === 'get_cells') {
      const [key, , , cursor] = params
      const script = key.script
      if (key.script_type === 'type') result = results.liveCode
      else if (script.code_hash === codeHash) result = { objects: states, last_cursor: '0x' }
      else if (script.code_hash === cidHash && script.args === processTypeHash) {
        const page = Number(cursor ?? 0)
        result = {
          objects: pages[page] ?? [],
          last_cursor: page + 1 < pages.length ? '0x0' + (page + 1) : '0x',
        }
      } else result = results.wallet
    }
    if (typeof result === 'function') result = result(params)
    if (result === undefined) throw new Error('Unexpected RPC ' + method)
    return Response.json({ jsonrpc: '2.0', id, result })
  })
  return { calls, results, tip, liveCode }
}

const read = (options: Parameters<typeof createTestnetAdapter>[0] = {}) =>
  createTestnetAdapter(options).read(new AbortController().signal)
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('CKB testnet order book', () => {
  it('selects each default market from the guest state and isolates orders and wallet balances', async () => {
    const deployed = { ...state, output_data: fourMarketData }
    const assets = [
      [
        '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4',
        '0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc',
      ], // DOSOPEOPLE
      [
        '0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f',
        '0xa64698de85da2d94cad8853f32e085a53f6bb8e30d1da91ffb9f6d052f132585',
      ], // STT
      [
        '0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c',
        '0x7f4417b26f803ed049dc1d8cff0d244bad45852fc20ce9282317461f7adcf68d',
      ], // BTTT
      [
        '0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a',
        '0xc8dad273c2551fcabe9a9a2840daa7a2d858b7b591f1a666596a8e2571da0d7a',
      ], // ABC
    ]
    const bids = assets.map(([, args], i) => {
      const cell = order(bid, i, true)
      cell.output.type = {
        code_hash: '0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb',
        hash_type: 'type',
        args,
      }
      cell.output_data = '0x00ca9a3b000000000000000000000000' // 10 tokens
      return cell
    })
    const asks = assets.map(([hash], i) => order(ask.replace(quote.slice(2), hash.slice(2)), i + 4))
    const wrongDeployment = order(bid, 8, true)
    wrongDeployment.output.type = { ...bids[0].output.type!, hash_type: 'data1' }
    const { results } = chain([deployed], [[...bids, ...asks, wrongDeployment]])
    results.wallet = {
      objects: bids.map((cell) => ({ ...cell, output: { ...cell.output, lock: user } })),
      last_cursor: '0x',
    }
    const adapter = createTestnetAdapter({ watchAddress: address })
    const first = await adapter.read(new AbortController().signal)
    expect(first.market.quoteTypeHash).toBe(assets[0][0])
    expect(first.markets?.map((m) => m.quoteTypeHash)).toEqual(assets.map(([hash]) => hash))
    for (const [i, market] of first.markets!.entries()) {
      const next = await adapter.forMarket!(market).read(new AbortController().signal)
      expect(next.market).toEqual(market)
      expect(next.account?.balances.xUDT).toBe(1_000_000_000n)
      expect(next.book.bids[0].size).toBe(800_000_000n) // 10 / 1.25 CKB
      expect(next.book.bids[0].cells[0].outPoint.index).toBe(i)
      expect(next.book.asks[0].cells[0].outPoint.index).toBe(i + 4)
      expect(next.account?.orders).toHaveLength(2)
    }
    expect((await read({ quoteTypeHash: assets[2][0] })).market.quoteTypeHash).toBe(assets[2][0])
    await expect(read({ quoteTypeHash: quote })).rejects.toMatchObject({ reason: 'no-pair' })
  })

  it('reports code-only deployment without fabricating a market or querying Intentions', async () => {
    const { calls } = chain([])
    await expect(read()).rejects.toMatchObject({ reason: 'no-state', tip: 64n })
    expect(calls.filter((method) => method === 'get_cells')).toHaveLength(2)
  })

  it('selects the four-pair State after the in-place CID and Process migrations', async () => {
    const instance = '0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16'
    const migrated = {
      block_number: '0x1666b51',
      out_point: {
        tx_hash: '0x3666ac9581e62687fbd5e69bfcc7baa7b46d379d1b98036a5c99b39c3bf58492',
        index: '0x0',
      },
      output: {
        capacity: '0xdc2a26f00',
        lock: { ...state.output.lock, args: cidHash + '0182b081fcaf10f169342ab4706d43504d' },
        type: {
          ...typeId,
          args: '0x979a69d6528b0825c792308096a34b1b98aac2bb2281663f14efa947178dae32',
        },
      },
      output_data: fourMarketData,
    }
    const { results, tip } = chain([state, migrated])
    tip.block_number = migrated.block_number
    results.get_live_cell = ([point]: unknown[]) => {
      expect(point).toEqual({
        tx_hash: '0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd',
        index: '0x0',
      })
      return {
        status: 'live',
        cell: {
          output: {
            type: {
              ...typeId,
              args: '0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5',
            },
          },
        },
      }
    }
    results.wallet = ([key]: { script: typeof state.output.lock }[]) => {
      expect(key.script).toEqual({ code_hash: cidHash, hash_type: 'type', args: instance })
      return { objects: [], last_cursor: '0x' }
    }
    const signal = new AbortController().signal
    const book = await createTestnetAdapterFromEnv({}).read(signal)
    expect(book.market.processTypeHash).toBe(instance)
    const explicit = await createTestnetAdapterFromEnv({
      VITE_PROCESS_CODE_TYPE_HASH: codeHash,
      VITE_PROCESS_CODE_TX_HASH:
        '0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd',
      VITE_PROCESS_CODE_INDEX: '0',
      VITE_CID_CODE_HASH: cidHash,
    }).read(signal)
    expect(explicit.market).toEqual(book.market)
    expect(book.market.timeoutBlocks).toBe(25n)
    expect(book.markets).toHaveLength(4)
    expect(book.feePermille).toBe(3)
    expect(book.book.asks).toEqual([])
    expect(book.book.bids).toEqual([])
    const custom = await createTestnetAdapterFromEnv({
      VITE_PROCESS_TYPE_HASH: processTypeHash,
    }).read(signal)
    expect(custom.market.processTypeHash).toBe(processTypeHash)
    await expect(
      createTestnetAdapterFromEnv({ VITE_PROCESS_TYPE_HASH: migrated.out_point.tx_hash }).read(
        signal,
      ),
    ).rejects.toMatchObject({ reason: 'no-state' })
  })

  it('selects the original empty State by script hash and reports its configuration', async () => {
    // Testnet Process.init_state output and indexer metadata at block 23,488,778.
    const txHash = '0xc4b362c3eadf318775b987eb25928a9c4657d161189cc88cf8fcf202e99a2bd7'
    const instance = '0xff9b128430e37c5fb8a7a05181b219b34d360681cd49071ff8a9a3ec076dbbed'
    const live = {
      block_number: '0x166690a',
      out_point: { tx_hash: txHash, index: '0x0' },
      output: {
        capacity: '0x5d8139b00',
        lock: { ...state.output.lock, args: cidHash + '01c29f387cbf08cd8bcc709b0c7124f10e' },
        type: {
          ...typeId,
          args: '0x8f70fe59c5fc5a09fc4253c52604b2286af70945ba9c26b57e5fe1be23341f63',
        },
      },
      output_data:
        '0x56000000140000001c0000005100000055000000190000000000000035000000100000003000000031000000000000000000000000000000000000000000000000000000000000000000000001000000000400000003',
    }
    const { tip, calls } = chain([state, live])
    tip.block_number = '0x166691a'
    await expect(read({ processTypeHash: instance })).rejects.toMatchObject({
      reason: 'no-pair',
      choices: [],
      state: {
        processTypeHash: instance,
        outPoint: { txHash, index: 0 },
        capacity: 25100000000n,
        timeoutBlocks: 25n,
        feePermille: 3,
        pairCount: 0,
      },
    })
    expect(calls.filter((method) => method === 'get_cells')).toHaveLength(2)
    await expect(read({ processTypeHash: txHash })).rejects.toMatchObject({ reason: 'no-state' })
    tip.block_number = '0x1666909'
    vi.useFakeTimers()
    const failure = expect(read({ processTypeHash: instance })).rejects.toThrow(/indexed block/i)
    await vi.advanceTimersByTimeAsync(1250)
    await failure
  })

  it('requires exactly one matching live code outpoint across pages', async () => {
    const { results, liveCode } = chain([])
    const adapter = createTestnetAdapter()
    const refresh = () => adapter.read(new AbortController().signal)
    await expect(refresh()).rejects.toMatchObject({ reason: 'no-state' })
    expect(adapter.deploymentTxHash).toBe(liveCode.out_point.tx_hash)
    expect(adapter.deploymentIndex).toBe(0)
    results.liveCode = { objects: [], last_cursor: '0x' }
    await expect(refresh()).rejects.toMatchObject({ reason: 'code' })
    expect(adapter.deploymentTxHash).toBeUndefined()
    results.liveCode = ([, , , cursor]: unknown[]) => ({
      objects: [
        cursor ? { ...liveCode, out_point: { ...liveCode.out_point, index: '0x1' } } : liveCode,
      ],
      last_cursor: cursor ? '0x' : '0x01',
    })
    await expect(refresh()).rejects.toMatchObject({ reason: 'code' })
  })

  it('requires the right chain, live code identity and State TYPE_ID, and an ordered pair', async () => {
    chain().results.get_blockchain_info = { chain: 'ckb' }
    await expect(read()).rejects.toMatchObject({ reason: 'network' })
    chain().results.liveCode = {
      objects: [
        {
          block_number: '0x1',
          out_point: { tx_hash: hash('87'), index: '0x0' },
          output: {
            lock: { code_hash: hash('00'), hash_type: 'type', args: '0x' },
            capacity: '0x174876e800',
            type: typeId,
          },
          output_data: '0x',
        },
      ],
      last_cursor: '0x',
    }
    await expect(read()).rejects.toMatchObject({ reason: 'code' })
    chain()
    await expect(read({ processTypeHash: codeHash })).rejects.toMatchObject({ reason: 'no-state' })
    await expect(read({ quoteTypeHash: hash('ee') })).rejects.toMatchObject({
      reason: 'no-pair',
      choices: [quote],
      state: { pairCount: 1 },
    })
    const fields = disassembleTable(hexToBytes(stateData))
    fields[2] = assembleTable([])
    chain([{ ...state, output_data: bytesToHex(assembleTable(fields)) }])
    await expect(read()).rejects.toMatchObject({ reason: 'no-pair' })
  })

  it('checks a new Process deployment and uses its matching CID lock prefix', async () => {
    const instance = state.output.type
    const newCid = hash('45')
    const lock = { code_hash: processTypeHash, hash_type: 'type', args: newCid + '01abcd' }
    const options = {
      codeTxHash: hash('65'),
      codeIndex: '3',
      codeTypeHash: processTypeHash,
      cidCodeHash: newCid,
    }
    const { results } = chain()
    results.get_live_cell = ([point]: unknown[]) => {
      expect(point).toEqual({ tx_hash: options.codeTxHash, index: '0x3' })
      return { status: 'live', cell: { output: { type: instance } } }
    }
    results.wallet = ([key]: { script: typeof lock }[]) => {
      if (key.script.code_hash === processTypeHash) {
        expect(key.script.args).toBe(newCid + '01')
        return { objects: [{ ...state, output: { ...state.output, lock } }], last_cursor: '0x' }
      }
      expect(key.script).toEqual({ code_hash: newCid, args: processTypeHash, hash_type: 'type' })
      return { objects: [], last_cursor: '0x' }
    }
    expect((await read(options)).market.quoteTypeHash).toBe(quote)
    const custom = createTestnetAdapterFromEnv({
      VITE_PROCESS_CODE_TYPE_HASH: options.codeTypeHash,
      VITE_PROCESS_CODE_TX_HASH: options.codeTxHash,
      VITE_PROCESS_CODE_INDEX: options.codeIndex,
      VITE_CID_CODE_HASH: options.cidCodeHash,
    })
    expect((await custom.read(new AbortController().signal)).market.processTypeHash).toBe(
      processTypeHash,
    )
    expect(custom.deploymentTxHash).toBe(options.codeTxHash)
    expect(custom.deploymentIndex).toBe(3)
    results.liveCode = ([key]: unknown[]) => {
      expect(key).toMatchObject({
        script: { ...typeId, args: '0x' },
        script_type: 'type',
        script_search_mode: 'prefix',
        with_data: false,
      })
      return { objects: [{ ...state, output_data: null }], last_cursor: '0x' }
    }
    const discovered = createTestnetAdapterFromEnv({
      VITE_PROCESS_CODE_TYPE_HASH: options.codeTypeHash,
      VITE_CID_CODE_HASH: newCid,
    })
    expect((await discovered.read(new AbortController().signal)).market.quoteTypeHash).toBe(quote)
    expect(discovered.deploymentTxHash).toBe(state.out_point.tx_hash)
    const spentPin = chain()
    spentPin.results.get_live_cell = { status: 'dead' }
    expect((await read()).market.quoteTypeHash).toBe(quote)
    await expect(read({ ...options, codeIndex: '-1' })).rejects.toMatchObject({ reason: 'config' })
    await expect(read({ ...options, codeTypeHash: codeHash })).rejects.toMatchObject({
      reason: 'code',
    })
  })

  it('requires explicit selection for multiple valid instances and rejects wrong locks', async () => {
    const second = {
      ...state,
      out_point: { ...state.out_point, index: '0x1' },
      output: { ...state.output, type: { ...typeId, args: hash('cc') } },
    }
    chain([state, second])
    await expect(read()).rejects.toMatchObject({ reason: 'ambiguous' })
    expect((await read({ processTypeHash })).market.processTypeHash).toBe(processTypeHash)
    const lock = { ...state.output.lock, args: hash('cc') + '01' }
    chain([{ ...state, output: { ...state.output, lock } }])
    await expect(read()).rejects.toMatchObject({ reason: 'no-state' })
  })

  it('does not switch to an unrelated instance on refresh, or mix up invalid and empty states', async () => {
    const states = [state]
    chain(states)
    const adapter = createTestnetAdapter()
    const snapshot = await adapter.read(new AbortController().signal)
    expect(snapshot.book.asks).toEqual([])
    expect(snapshot.book.bids).toEqual([])
    states[0] = { ...state, output: { ...state.output, type: { ...typeId, args: hash('cc') } } }
    await expect(adapter.read(new AbortController().signal)).rejects.toMatchObject({
      reason: 'no-state',
    })
    states[0] = { ...state, output_data: '0x1234' }
    await expect(read()).rejects.toMatchObject({ reason: 'invalid-state' })
  })

  it('rejects incomplete indexer responses and Cells ahead of the indexed block', async () => {
    const future = order(ask, 0)
    future.block_number = '0x41'
    const { calls } = chain([state], [[future]])
    vi.useFakeTimers()
    const failure = expect(read()).rejects.toThrow(/indexed block/i)
    await vi.advanceTimersByTimeAsync(1250)
    await failure
    expect(calls.filter((method) => method === 'get_indexer_tip')).toHaveLength(12)
    chain([state], [[{ ...order(ask, 0), output_data: undefined }]])
    await expect(read()).rejects.toThrow(/cell data/i)
  })

  it('retries a snapshot when a Cell is briefly ahead of the indexed tip', async () => {
    vi.useFakeTimers()
    const live = order(ask, 0)
    const future = { ...live, block_number: '0x41' }
    const pages = [[future]]
    const { results, tip } = chain([state], pages)
    let reads = 0
    results.get_indexer_tip = () => {
      reads += 1
      if (reads > 2) pages[0] = [live]
      return tip
    }
    const pending = read()
    await vi.advanceTimersByTimeAsync(249)
    expect(reads).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect((await pending).book.asks[0].cells).toHaveLength(1)
    expect(reads).toBe(4)
  })

  it('aborts during a moving-tip delay without reading another page', async () => {
    vi.useFakeTimers()
    const { tip, results } = chain()
    let reads = 0
    results.get_indexer_tip = () => ({ ...tip, block_number: '0x' + (++reads + 64).toString(16) })
    const controller = new AbortController()
    const pending = createTestnetAdapter({}).read(controller.signal)
    await vi.advanceTimersByTimeAsync(100)
    expect(reads).toBe(2)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('propagates JSON-RPC failures, wrong response IDs and in-flight cancellation', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ jsonrpc: '2.0', id: 1, error: { code: -1 } }),
    )
    await expect(read()).rejects.toThrow(/rpc failed/i)
    vi.stubGlobal('fetch', async () => Response.json({ jsonrpc: '2.0', id: 999, result: {} }))
    await expect(read()).rejects.toThrow(/rpc failed/i)
    vi.stubGlobal(
      'fetch',
      (_url: string, { signal }: RequestInit) =>
        new Promise((_, reject) => {
          signal!.addEventListener('abort', () => reject(signal!.reason))
        }),
    )
    const controller = new AbortController()
    const pending = createTestnetAdapter().read(controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('loads every page, scopes by exact token and computes free CKB, price and xUDT with bigint', async () => {
    const wrong = order(bid, 9, true)
    wrong.output.type = { ...token, args: hash('cc') }
    const foreign = order(ask, 10)
    foreign.output.lock.args = foreign.output.lock.args.replace(processTypeHash, hash('88'))
    const sell = order(ask, 0)
    chain(
      [state],
      [
        [sell, wrong, foreign, order('0x00', 1)],
        [sell, order(bid, 2, true), order(ask, 3), order(ask, 4), order(ask, 5), order(ask, 6)],
      ],
    )
    const snapshot = await read()
    expect(snapshot).toMatchObject({
      tip: 64n,
      feePermille: 7,
      account: null,
      market: { id: ['testnet', processTypeHash, hash('00'), quote].join(':'), timeoutBlocks: 42n },
    })
    expect(snapshot.book.last).toBeNull()
    expect(snapshot.book.asks[0].cells).toHaveLength(5)
    expect(snapshot.book.asks[0].size).toBe(1000000000n)
    expect(snapshot.book.bids[0].cells).toEqual([
      expect.objectContaining({
        price: 125000000n,
        amount: 10000000000000000000n,
        remaining: 800000000n,
        confirmationBlock: 16n,
        slippageBps: 50,
        mine: false,
      }),
    ])
  })

  it('retries a moving tip and refuses mixed snapshots or a stuck pagination cursor', async () => {
    vi.useFakeTimers()
    const { tip, results, calls } = chain()
    let i = 0
    results.get_indexer_tip = () => (i++ === 0 ? { ...tip, block_hash: hash('ab') } : tip)
    const pending = read()
    await vi.advanceTimersByTimeAsync(250)
    expect((await pending).tip).toBe(64n)
    expect(calls.filter((method) => method === 'get_indexer_tip')).toHaveLength(4)
    results.get_indexer_tip = () => ({ ...tip, block_number: '0x' + (++i + 64).toString(16) })
    for (const options of [{}, { quoteTypeHash: hash('ee') }]) {
      i = 0
      const failure = expect(read(options)).rejects.toThrow(/indexer moved/i)
      await vi.advanceTimersByTimeAsync(1250)
      await failure
      expect(i).toBe(12)
    }
    i = 0
    results.get_indexer_tip = () => (i++ === 0 ? { ...tip, block_number: '0x7' } : tip)
    const missing = expect(read({ quoteTypeHash: hash('ee') })).rejects.toMatchObject({
      reason: 'no-pair',
      tip: 64n,
    })
    await vi.advanceTimersByTimeAsync(250)
    await missing
    const repeated = chain()
    repeated.results.wallet = { objects: [order(ask, 0)], last_cursor: '0x01' }
    await expect(read({ watchAddress: address })).rejects.toThrow(/cursor/i)
  })

  it('aborts a cancelled read before RPC and refuses writes', async () => {
    const { calls } = chain()
    const adapter = createTestnetAdapter()
    await expect(adapter.read(AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
    expect(adapter.mode).toBe('on-chain')
    expect(adapter.cancelOrder).toBeUndefined()
    const request = {
      pay: 'CKB' as const,
      amount: 1n,
      price: 1n,
      slippageBps: 1,
      address,
      marketId: 'test',
      feePermille: 7,
    }
    await expect(adapter.prepareOrder(request)).rejects.toThrow(/read-only/i)
    await expect(adapter.placeOrder(request)).rejects.toThrow(/read-only/i)
    expect(calls).toEqual([])
  })

  it('tracks exact address balances and owned orders without inventing history or spendable funds', async () => {
    const mine = order(bid, 0, true)
    const other = order(ask, 1)
    other.output.lock.args = other.output.lock.args.replace('11'.repeat(20), '22'.repeat(20))
    const { results } = chain([state], [[mine, other]])
    const ckb = { ...other, output: { ...other.output, lock: user } }
    const udt = { ...mine, output: { ...mine.output, lock: user } }
    results.wallet = { objects: [ckb, udt, order(ask, 3)], last_cursor: '0x' }
    const { account, book } = await read({ watchAddress: address })
    expect(account?.balances).toEqual({ CKB: 28200000000n, xUDT: 10000000000000000000n })
    expect(account?.maxPay).toEqual({ CKB: 0n, xUDT: 0n })
    expect(account?.orders).toEqual([book.bids[0].cells[0]])
    expect(account?.historyStatus).toBe('unavailable')
    await expect(read({ watchAddress: 'ckt1invalid' })).rejects.toMatchObject({ reason: 'config' })
  })

  it('does not display a self-declared residual without its settlement', async () => {
    const residual = order(ask.slice(0, -32) + '01000000000000000a00000000000000', 0)
    const { results } = chain([state], [[residual]])
    results.get_transaction = null
    expect((await read()).book.asks).toEqual([])
  })

  it('follows committed settlement inputs to the first order and verifies its priority', async () => {
    const residual = order(ask.slice(0, -32) + '01000000000000000a00000000000000', 0)
    const parent = order(ask, 0)
    parent.out_point.tx_hash = hash('45')
    parent.block_number = '0xa'
    parent.output.capacity = '0x' + 28500000000n.toString(16)
    const inputs = [{ previous_output: state.out_point }, { previous_output: parent.out_point }]
    const { results } = chain([state], [[residual]])
    results.get_transaction = ([txHash]: string[]) => {
      const cell = [state, parent, residual].find((c) => c.out_point.tx_hash === txHash)!
      return {
        tx_status: { status: 'committed', block_number: cell.block_number },
        transaction: {
          hash: txHash,
          inputs: cell === residual ? inputs : [],
          outputs: [cell.output],
          outputs_data: [cell.output_data],
        },
      }
    }
    const [live] = (await read()).book.asks[0].cells
    expect(live).toMatchObject({
      originOutPoint: { txHash: hash('45'), index: 0 },
      orderTime: 10n,
      confirmationBlock: 16n,
      history: { originalInput: 500000000n, remainingInput: 200000000n, filledBase: 300000000n },
    })
    parent.block_number = '0xb'
    expect((await read()).book.asks).toEqual([])
    parent.block_number = '0xa'
    inputs.shift()
    expect((await read()).book.asks).toEqual([])
  })

  it('notifies the app on a timer and stops on unsubscribe', async () => {
    vi.useFakeTimers()
    try {
      const listener = vi.fn()
      const stop = createTestnetAdapter().subscribe!(listener)
      await vi.advanceTimersByTimeAsync(15000)
      expect(listener).toHaveBeenCalledTimes(1)
      stop()
      await vi.advanceTimersByTimeAsync(30000)
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads each original block time once, isolating invalid headers and retrying misses', async () => {
    const { results, calls } = chain()
    const adapter = createTestnetAdapter()
    const signal = new AbortController().signal
    const stamp = Date.parse('2026-03-21T17:22:33Z')
    const header = { number: '0x2a', timestamp: '0x' + stamp.toString(16) }
    results.get_header_by_number = ([height]: string[]) =>
      height === '0x2a'
        ? header
        : height === '0x2b'
          ? { ...header, number: '0x2a' }
          : { ...header, number: height, timestamp: 'invalid' }
    const times = await adapter.readOrderTimes!([42n, 42n, 43n, 44n], signal)
    expect(times).toEqual(new Map([[42n, '2026-03-21T17:22:33.000Z']]))
    expect(calls).toHaveLength(3)
    results.get_header_by_number = { ...header, number: '0x2b' }
    expect((await adapter.readOrderTimes!([42n, 43n], signal)).size).toBe(2)
    expect(calls).toHaveLength(4)
    expect(calls.every((method) => method === 'get_header_by_number')).toBe(true)
  })

  it('checks transaction status without sending a transaction', async () => {
    const { results } = chain()
    const adapter = createTestnetAdapter()
    const log = vi.spyOn(console, 'info').mockImplementation(() => {})
    results.get_transaction = null
    expect(await adapter.getTransactionStatus(hash('44'))).toBe('unknown')
    results.get_transaction = { tx_status: { status: 'proposed' } }
    expect(await adapter.getTransactionStatus(hash('44'))).toBe('pending')
    expect(await adapter.getTransactionStatus(hash('44'))).toBe('pending')
    expect(log).toHaveBeenCalledTimes(2)
    results.get_transaction = {
      tx_status: {
        status: 'committed',
        block_number: '0x41',
        block_hash: hash('ab'),
        tx_index: '0x3',
      },
    }
    expect(await adapter.getTransactionStatus(hash('44'), undefined, 64n)).toBe('indexing')
    expect(await adapter.getTransactionStatus(hash('44'), undefined, 65n)).toBe('committed')
    expect(log).toHaveBeenLastCalledWith(
      '[Orderbook] status',
      expect.objectContaining({
        txHash: hash('44'),
        status: 'committed',
        source: 'get_transaction',
        blockNumber: '65',
        blockHash: hash('ab'),
        txIndex: '3',
        indexedTip: '65',
        explorer: 'https://testnet.explorer.nervos.org/transaction/' + hash('44'),
      }),
    )
    results.get_transaction = { tx_status: { status: 'rejected' } }
    expect(await adapter.getTransactionStatus(hash('44'))).toBe('rejected')
  })
})
