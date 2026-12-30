import {
  bytesToHex,
  encodeScript,
  scriptFromJson,
  type ScriptHashTypeName,
} from '@ckb-cid/intention'
import { blake2b } from '@noble/hashes/blake2.js'
import { outPointKey } from '../domain/market'

export interface Script {
  code_hash: string
  hash_type: ScriptHashTypeName
  args: string
}
export interface Point {
  tx_hash: string
  index: string
}
export interface Output {
  capacity: string
  lock: Script
  type: Script | null
}
export interface Cell {
  block_number: string
  out_point: Point
  output: Output
  output_data: string
}
export interface Tip {
  block_number: string
  block_hash: string
}

export function hash32(value: string) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{64}$/i.test(value)) throw new Error('Invalid hash')
  return value.toLowerCase()
}

export function quantity(value: string) {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,16}$/i.test(value))
    throw new Error('Invalid quantity')
  return BigInt(value)
}

export function point(op: Point) {
  const index = quantity(op.index)
  if (index > 0xffffffffn) throw new Error('Invalid output index')
  return { txHash: hash32(op.tx_hash), index: Number(index) }
}

export function scriptHash(script: Script) {
  const packed = encodeScript(scriptFromJson(script))
  return bytesToHex(
    blake2b(packed, {
      dkLen: 32,
      personalization: new TextEncoder().encode('ckb-default-hash'),
    }),
  )
}

export function sameScript(a: Script, b: Script) {
  return (
    a.code_hash.toLowerCase() === b.code_hash.toLowerCase() &&
    a.hash_type === b.hash_type &&
    a.args.toLowerCase() === b.args.toLowerCase()
  )
}

type Method =
  | 'get_blockchain_info'
  | 'get_live_cell'
  | 'get_indexer_tip'
  | 'get_cells'
  | 'get_transaction'
  | 'get_header'
  | 'get_header_by_number'
  | 'get_tip_header'

// Keep cancellation scoped to a single read, including every page and parent transaction.
export function ckbRpc(url: string, signal: AbortSignal) {
  let id = 0
  async function call<T>(method: Method, ...params: unknown[]): Promise<T> {
    signal.throwIfAborted()
    const request = { jsonrpc: '2.0', method, params, id: ++id }
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
      signal,
      credentials: 'omit',
    })
    if (!response.ok) throw new Error(method + ' HTTP ' + response.status)
    const message = await response.json()
    if (
      message?.id !== request.id ||
      message.jsonrpc !== '2.0' ||
      message.error ||
      !('result' in message)
    )
      throw new Error(method + ' RPC failed')
    return message.result
  }

  type Metadata = Omit<Cell, 'output_data'>
  async function scan<T extends Metadata>(
    script: Script,
    mode: 'prefix' | 'exact',
    scriptType: 'lock' | 'type',
    matchType?: (type: Script | null) => boolean,
  ) {
    const key = { script, script_type: scriptType, script_search_mode: mode, with_data: !matchType }
    const rows = new Map<string, T>()
    const cursors = new Set<string>()
    let cursor = ''
    for (;;) {
      const page = await call<{ objects: T[]; last_cursor: string }>(
        'get_cells',
        key,
        'asc',
        '0x64',
        ...(cursor ? [cursor] : []),
      )
      if (!Array.isArray(page.objects)) throw new Error('Invalid cell page')
      for (const row of page.objects) {
        if (!row.output?.lock || row.output.type === undefined)
          throw new Error('Incomplete indexer Cell data')
        if (matchType) {
          if (!matchType(row.output.type)) continue
        } else if (
          !('output_data' in row) ||
          typeof row.output_data !== 'string' ||
          !/^0x(?:[a-f0-9]{2})*$/i.test(row.output_data)
        ) {
          throw new Error('Incomplete indexer Cell data')
        }
        rows.set(outPointKey(point(row.out_point)), row)
      }
      cursor = page.last_cursor
      if (!page.objects.length || cursor === '0x') break
      if (typeof cursor !== 'string' || !/^0x[0-9a-f]+$/i.test(cursor) || cursors.has(cursor))
        throw new Error('Invalid indexer cursor')
      cursors.add(cursor)
    }
    return [...rows.values()]
  }

  function cells(
    script: Script,
    mode: 'prefix' | 'exact' = 'prefix',
    scriptType: 'lock' | 'type' = 'lock',
  ) {
    return scan<Cell>(script, mode, scriptType)
  }

  function typeCells(
    script: Script,
    mode: 'prefix' | 'exact',
    match: (type: Script | null) => boolean,
  ) {
    return scan<Metadata>(script, mode, 'type', match)
  }

  return { call, cells, typeCells }
}

export type Rpc = ReturnType<typeof ckbRpc>
