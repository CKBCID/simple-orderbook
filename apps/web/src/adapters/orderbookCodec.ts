import {
  assembleTable,
  bytesToHex,
  decodeCidArgs,
  decodeScript,
  disassembleTable,
  hashTypeName,
  hexToBytes,
  isTypeIdScript,
  parseHashType,
  scriptToJson,
} from '@ckb-cid/intention'
import { testnetXudt, tokenFor } from '../domain/tokens'
import { baseForQuote } from '../domain/quote'
import type { Market, OrderCell, OrderRequest } from '../domain/market'
import { hash32, point, quantity, sameScript, scriptHash, type Cell, type Script } from './ckb'

const CKB = '0x' + '00'.repeat(32)
// Legacy markets use the xUDT binary data hash.
const XUDT = '0x50bd8d6680b8b9cf98b73f3c08faf8b2a21914311954118ad6609be6e78a1b95'

export function isTypeId(type: Script | null): type is Script {
  return (
    !!type &&
    /^0x[\da-f]{64}$/i.test(type.args) &&
    isTypeIdScript(hexToBytes(type.code_hash), parseHashType(type.hash_type))
  )
}

function table(data: Uint8Array, length: number) {
  const fields = disassembleTable(data)
  if (fields.length !== length) throw new Error('Unexpected Molecule field count')
  return fields
}

function uint(bytes: Uint8Array, width: number) {
  if (bytes.length !== width) throw new Error('Unexpected integer width')
  return bytes.reduceRight((n, b) => (n << 8n) | BigInt(b), 0n)
}

// serde_molecule encodes pairs as a DynVec of TradingPair tables.
export function decodeState(data: string) {
  const [timeout, feeLock, pairs, feeRate] = table(hexToBytes(data), 4)
  const fee = decodeScript(feeLock)
  hashTypeName(fee.hashType)
  const quotes = new Set<string>()
  const entries = disassembleTable(pairs)
  for (const pair of entries) {
    const [base, quote] = table(pair, 2).map((field) => hash32(bytesToHex(field)))
    if (base === CKB && quote !== CKB) quotes.add(quote)
  }
  return {
    timeoutBlocks: uint(timeout, 8),
    feePermille: Number(uint(feeRate, 1)),
    feeLock: scriptToJson(fee),
    pairCount: entries.length,
    quotes: [...quotes],
  }
}

export function marketFor(
  processTypeHash: string,
  quoteTypeHash: string,
  timeoutBlocks: bigint,
): Market {
  return {
    id: ['testnet', processTypeHash, CKB, quoteTypeHash].join(':'),
    processTypeHash,
    baseTypeHash: CKB,
    quoteTypeHash,
    timeoutBlocks,
  }
}

export function tokenAmount(cell: Cell, quote: string) {
  const type = cell.output.type
  if (!type) return 0n
  const matches = tokenFor(quote).testnetType
    ? type.code_hash.toLowerCase() === testnetXudt && type.hash_type === 'type'
    : type.code_hash.toLowerCase() === XUDT && type.hash_type === 'data1'
  if (!matches || scriptHash(type) !== quote) return 0n
  const data = hexToBytes(cell.output_data)
  return data.length < 16 ? 0n : uint(data.subarray(0, 16), 16)
}

// V0 orders always start a new lineage. Only the Process creates residuals.
export function encodeOrderPayload(
  { pay, price, slippageBps }: Pick<OrderRequest, 'pay' | 'price' | 'slippageBps'>,
  quote: string,
) {
  if (
    price <= 0n ||
    price >= 1n << 128n ||
    !Number.isInteger(slippageBps) ||
    slippageBps < 0 ||
    slippageBps > 10000
  )
    throw new Error('Invalid limit or slippage')
  const target =
    pay === 'CKB' ? Uint8Array.of(1, 0, 0, 0, ...hexToBytes(hash32(quote))) : new Uint8Array(4)
  const limit = new Uint8Array(16)
  const view = new DataView(limit.buffer)
  view.setBigUint64(0, price, true)
  view.setBigUint64(8, price >> 64n, true)
  const bps = new Uint8Array(8)
  new DataView(bps.buffer).setBigUint64(0, BigInt(slippageBps), true)
  return assembleTable([Uint8Array.of(0), target, limit, bps, new Uint8Array(8), new Uint8Array(8)])
}

export interface DecodedOrder {
  order: OrderCell
  owner: Script
  cell: Cell
}

// Indexer prefix matches can include unrelated or malformed Intentions. Ignore just
// that Cell. RPC errors occur outside this decoder and fail the entire snapshot.
export function decodeOrder(
  cell: Cell,
  market: Market,
  cid: Script,
  watch?: Script,
): DecodedOrder | null {
  try {
    const { lock, type } = cell.output
    if (lock.code_hash.toLowerCase() !== cid.code_hash.toLowerCase() || lock.hash_type !== cid.hash_type)
      return null
    const args = hexToBytes(lock.args)
    const { entry, processTypeHash } = decodeCidArgs(args)
    if (bytesToHex(processTypeHash).toLowerCase() !== market.processTypeHash.toLowerCase()) return null
    const owner = scriptToJson(entry.userLock)
    const [version, target, limit, slippage, sequence, time] = table(entry.payload.data, 6)
    const price = uint(limit, 16)
    const residualSeq = uint(sequence, 8)
    const orderTime = uint(time, 8)
    const bps = uint(slippage, 8)
    const confirmationBlock = quantity(cell.block_number)
    if (
      uint(version, 1) !== 0n ||
      !price ||
      bps > 10000n ||
      residualSeq > 64n ||
      (residualSeq === 0n) !== (orderTime === 0n) ||
      orderTime > confirmationBlock
    )
      return null
    const capacity = quantity(cell.output.capacity)
    const dataBytes = hexToBytes(cell.output_data).length
    const typeBytes = type ? 33 + hexToBytes(type.args).length : 0
    const occupied = BigInt(8 + 33 + args.length + typeBytes + dataBytes) * 100000000n
    if (capacity < occupied) return null
    // TargetAsset is a u32 union tag followed by either nothing or a 32-byte hash.
    if (type) {
      if (uint(target, 4) !== 0n) return null
    } else if (
      dataBytes ||
      uint(target.subarray(0, 4), 4) !== 1n ||
      bytesToHex(target.subarray(4)) !== market.quoteTypeHash
    )
      return null
    const amount = type ? tokenAmount(cell, market.quoteTypeHash) : capacity - occupied
    const remaining = type
      ? baseForQuote(amount, price, false, tokenFor(market.quoteTypeHash).decimals)
      : amount
    if (!remaining) return null
    const outPoint = point(cell.out_point)
    return {
      owner,
      cell,
      order: {
        outPoint,
        originOutPoint: residualSeq ? undefined : outPoint,
        side: type ? 'bid' : 'ask',
        mine: !!watch && sameScript(owner, watch),
        capacity,
        price,
        remaining,
        amount,
        confirmationBlock,
        orderTime,
        residualSeq,
        slippageBps: Number(bps),
      },
    }
  } catch {
    return null
  }
}
