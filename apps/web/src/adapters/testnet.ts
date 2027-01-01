import { waitForRetry } from '../waitForRetry'
import { bytesToHex, hashTypeName, parseHashType, TYPE_ID_CODE_HASH } from '@ckb-cid/intention'
import { bech32m } from '@scure/base'
import {
  buildBook,
  priorityBlock,
  type Account,
  type Market,
  type OrderCell,
  type OutPoint,
  type Snapshot,
} from '../domain/market'
import { tokenFor } from '../domain/tokens'
import type { TradingWallet } from './wallet'
import type { OrderbookAdapter } from './OrderbookAdapter'
import {
  ckbRpc,
  hash32,
  point,
  quantity,
  sameScript,
  scriptHash,
  type Cell,
  type Rpc,
  type Script,
  type Tip,
} from './ckb'
import { decodeOrder, decodeState, isTypeId, marketFor, tokenAmount } from './orderbookCodec'
import { residualReader } from './residuals'
import type { Report } from '../domain/progress'
import { marketCache } from './marketCache'
import { logTransaction } from './transactionLog'
import { orderTimeReader } from './orderTimes'
import { readSettlements } from './settlements'

// deployment/testnet/simple_orderbook.json v0.1.1. Never use this code hash
// as an Intention prefix. Each Process instance has its own State TYPE_ID.
export const deployment = {
  txHash: '0x929d76973fb13252313a6fa393917b8b5487d992af4b0ac527466230757f4ddd',
  index: 0,
  codeHash: '0x2147ad4526f95e2a2a0545355c0882f99835d18b30bfb0cb2d314c1af2165943',
  typeIdArgs: '0xfc489482f0bdcbc0837dddaccf8d4380faf2504de839af3019e3fe1202efd4c5',
  stateCreationHash: '0x3666ac9581e62687fbd5e69bfcc7baa7b46d379d1b98036a5c99b39c3bf58492',
  stateTypeHash: '0xaa550aa78a4fc20d91beccf43069edbe0cd487188996e6c9c224fc7798796c16',
}
// Published CID testnet lock used by cid process state create.
export const cidCodeHash = '0xf3f8a56c2594030f99f05b09ff1b6a1b07e6e07ed04309c1c4e246561faad326'

interface Options {
  wallet?: TradingWallet
  codeTxHash?: string
  codeTypeHash?: string
  codeIndex?: string
  cidCodeHash?: string
  rpcUrl?: string
  processTypeHash?: string
  quoteTypeHash?: string
  watchAddress?: string
}

type Reason = 'config' | 'network' | 'code' | 'no-state' | 'invalid-state' | 'no-pair' | 'ambiguous'

interface StateInfo {
  processTypeHash: string
  outPoint: OutPoint
  capacity: bigint
  timeoutBlocks: bigint
  feePermille: number
  pairCount: number
}

export class TestnetSetupError extends Error {
  constructor(
    readonly reason: Reason,
    readonly tip?: bigint,
    readonly choices: string[] = [],
    readonly state?: StateInfo,
  ) {
    super(reason)
  }
}

function watchLock(address: string): Script {
  const { prefix, bytes } = bech32m.decodeToBytes(address, 1024)
  if (prefix !== 'ckt' || bytes.length < 34 || bytes[0] !== 0)
    throw new Error('Expected a full testnet address')
  return {
    code_hash: bytesToHex(bytes.subarray(1, 33)),
    hash_type: hashTypeName(parseHashType(bytes[33])),
    args: bytesToHex(bytes.subarray(34)),
  }
}

function deploymentFor(options: Options) {
  const index = options.codeIndex ? Number(options.codeIndex) : deployment.index
  if (!Number.isInteger(index) || index < 0 || index > 0xffffffff)
    throw new TestnetSetupError('config')
  return {
    txHash: options.codeTxHash ? hash32(options.codeTxHash) : undefined,
    codeHash: hash32(options.codeTypeHash || deployment.codeHash),
    index,
    cidCodeHash: hash32(options.cidCodeHash || cidCodeHash),
  }
}

function liveCodeType(type: Script | null | undefined, codeHash: string) {
  return !!type && isTypeId(type) && scriptHash(type) === codeHash
}

async function verifyDeployment(rpc: Rpc, pinned: ReturnType<typeof deploymentFor>) {
  const chain = await rpc.call<{ chain: string }>('get_blockchain_info')
  if (chain.chain !== 'ckb_testnet') throw new TestnetSetupError('network')
  if (pinned.txHash) {
    const code = await rpc.call<{ status: string; cell?: { output: { type: Script | null } } }>(
      'get_live_cell',
      { tx_hash: pinned.txHash, index: '0x' + pinned.index.toString(16) },
      false,
    )
    if (code.status !== 'live' || !liveCodeType(code.cell?.output.type, pinned.codeHash))
      throw new TestnetSetupError('code')
    return { txHash: pinned.txHash, index: pinned.index }
  }
  // Only the default deployment has known TYPE_ID args. Custom hashes
  // require scanning TYPE_ID metadata and comparing full script hashes.
  const known = pinned.codeHash === deployment.codeHash
  const typeId: Script = {
    code_hash: bytesToHex(TYPE_ID_CODE_HASH),
    hash_type: 'type',
    args: known ? deployment.typeIdArgs : '0x',
  }
  const live = await rpc.typeCells(typeId, known ? 'exact' : 'prefix', (type) =>
    liveCodeType(type, pinned.codeHash),
  )
  if (live.length !== 1) throw new TestnetSetupError('code')
  return point(live[0].out_point)
}

async function discover(
  rpc: Rpc,
  tip: bigint,
  code: ReturnType<typeof deploymentFor>,
  instance?: string,
  quote?: string,
) {
  const processLock: Script = {
    code_hash: code.codeHash,
    hash_type: 'type',
    args: code.cidCodeHash + '01',
  }
  const states = await rpc.cells(processLock)
  const candidates = []
  for (const cell of states) {
    const { lock, type } = cell.output
    if (
      lock.code_hash.toLowerCase() !== processLock.code_hash.toLowerCase() ||
      lock.hash_type !== processLock.hash_type ||
      !lock.args.toLowerCase().startsWith(processLock.args.toLowerCase()) ||
      !isTypeId(type)
    )
      continue
    const hash = scriptHash(type)
    if (!instance || hash === instance) candidates.push({ hash, cell })
  }
  if (!candidates.length) return new TestnetSetupError('no-state', tip)
  if (candidates.length > 1)
    return new TestnetSetupError(
      'ambiguous',
      tip,
      candidates.map((s) => s.hash),
    )
  const [{ hash, cell }] = candidates
  if (quantity(cell.block_number) > tip) return new Error('Cell ahead of indexed block')
  let state
  try {
    state = decodeState(cell.output_data)
  } catch {
    return new TestnetSetupError('invalid-state', tip, [hash])
  }
  const quotes = state.quotes.filter((q) => !quote || q === quote)
  // Known testnet pairs are ordered by the State. Keep explicit selection
  // for ambiguous custom markets whose symbols are unknown.
  if (!quotes.length || (quotes.length > 1 && !quotes.every((q) => tokenFor(q).testnetType))) {
    return new TestnetSetupError(quotes.length ? 'ambiguous' : 'no-pair', tip, state.quotes, {
      processTypeHash: hash,
      outPoint: point(cell.out_point),
      capacity: quantity(cell.output.capacity),
      timeoutBlocks: state.timeoutBlocks,
      feePermille: state.feePermille,
      pairCount: state.pairCount,
    })
  }
  return {
    cell,
    market: marketFor(hash, quotes[0], state.timeoutBlocks),
    markets: state.quotes.map((q) => marketFor(hash, q, state.timeoutBlocks)),
    feePermille: state.feePermille,
    cid: { code_hash: code.cidCodeHash, hash_type: 'type', args: hash } satisfies Script,
  }
}

function sameTip(a: Tip, b: Tip) {
  return (
    hash32(a.block_hash) === hash32(b.block_hash) &&
    quantity(a.block_number) === quantity(b.block_number)
  )
}

function balances(cells: Cell[], watch: Script, market: Market) {
  const result = { CKB: 0n, xUDT: 0n }
  let ckbCapacity = 0n
  for (const cell of cells) {
    if (!sameScript(cell.output.lock, watch)) continue
    ckbCapacity += quantity(cell.output.capacity)
    if (cell.output.type === null && cell.output_data === '0x')
      result.CKB += quantity(cell.output.capacity)
    else result.xUDT += tokenAmount(cell, market.quoteTypeHash)
  }
  return { balances: result, ckbCapacity }
}

async function judgeHeight(rpc: Rpc) {
  const header = await rpc.call<{ number: string }>('get_tip_header')
  return quantity(header.number)
}

async function readBook(
  rpc: Rpc,
  market: Market,
  cid: Script,
  state: Cell,
  cells: Cell[],
  watch?: Script,
) {
  const orders: OrderCell[] = []
  const resolve = residualReader(rpc, market, cid, state)
  for (const cell of cells) {
    const decoded = decodeOrder(cell, market, cid, watch)
    if (!decoded) continue
    const order = decoded.order.residualSeq ? await resolve(decoded) : decoded.order
    if (order) orders.push(order)
  }
  return orders.sort((a, b) => Number(priorityBlock(a) - priorityBlock(b)))
}

// Two States share the public Process and CID identities. Pin the four-market
// instance only for this deployment. Custom deployments keep State discovery.
export function createTestnetAdapterFromEnv(
  env: Record<string, string | undefined>,
  wallet?: TradingWallet,
) {
  const publicDeployment =
    (env.VITE_PROCESS_CODE_TYPE_HASH || deployment.codeHash).toLowerCase() ===
      deployment.codeHash && (env.VITE_CID_CODE_HASH || cidCodeHash).toLowerCase() === cidCodeHash
  return createTestnetAdapter({
    rpcUrl: env.VITE_CKB_RPC_URL,
    codeTxHash: env.VITE_PROCESS_CODE_TX_HASH,
    codeTypeHash: env.VITE_PROCESS_CODE_TYPE_HASH,
    codeIndex: env.VITE_PROCESS_CODE_INDEX,
    cidCodeHash: env.VITE_CID_CODE_HASH,
    processTypeHash:
      env.VITE_PROCESS_TYPE_HASH || (publicDeployment ? deployment.stateTypeHash : undefined),
    quoteTypeHash: env.VITE_XUDT_TYPE_HASH,
    wallet,
    watchAddress: env.VITE_WATCH_ADDRESS,
  })
}

export function createTestnetAdapter(options: Options = {}): OrderbookAdapter {
  const publicUrl = 'https://testnet.ckb.dev/rpc'
  const url = options.rpcUrl || publicUrl
  // Browser storage is limited to the known public RPC and pinned deployment.
  // A custom endpoint can contain credentials and stays in memory only.
  const cache =
    options.processTypeHash?.toLowerCase() === deployment.stateTypeHash &&
    !options.codeTxHash &&
    (options.codeTypeHash || deployment.codeHash) === deployment.codeHash &&
    (options.cidCodeHash || cidCodeHash) === cidCodeHash
      ? marketCache(
          url,
          deployment.stateTypeHash,
          options.quoteTypeHash?.toLowerCase(),
          url === publicUrl,
        )
      : undefined
  const unsupported = async (): Promise<never> => {
    throw new Error('Testnet is read-only')
  }
  // Keep the last successful snapshot for this adapter only. A new pair,
  // wallet or endpoint creates a separate adapter. Writes still read live data.
  let resolvedCode: OutPoint | undefined
  let latest: Snapshot | undefined
  let lastObservation: string | undefined
  function remember(snapshot: Snapshot) {
    latest = snapshot
    return snapshot
  }
  const wallet = options.wallet
  const address = wallet?.address ?? options.watchAddress

  // A single connect operation shares a signal between the two phases.
  // Never reuse balance pages for another tip, a poll, or a signing preflight.
  const connectionPages = new WeakMap<AbortSignal, { tip: Tip; cells: Cell[] }>()

  // The market is already visible when CCC connects. Do not wait for the
  // CID prefix scan or residual lineage to make wallet balances available.
  async function readWallet(
    previous: Snapshot,
    signal: AbortSignal,
    report?: Report,
  ): Promise<Snapshot> {
    const { market } = previous
    if (
      !wallet ||
      !previous.walletEnabled ||
      market.processTypeHash !== deployment.stateTypeHash ||
      (options.quoteTypeHash && hash32(options.quoteTypeHash) !== market.quoteTypeHash)
    )
      return read(signal, report)
    const watch = watchLock(wallet.address)
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const rpc = ckbRpc(url, readSignal)
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await waitForRetry(250, readSignal)
      report?.('balance')
      const start = await rpc.call<Tip>('get_indexer_tip')
      const cells = await rpc.cells(watch, 'exact')
      report?.('verify')
      const end = await rpc.call<Tip>('get_indexer_tip')
      if (!sameTip(start, end)) continue
      if (cells.some((c) => quantity(c.block_number) > quantity(end.block_number))) {
        if (attempt + 1 < 6) continue
        throw new Error('Cell ahead of indexed block')
      }
      signal.throwIfAborted()
      const funds = balances(cells, watch, market)
      connectionPages.set(signal, { tip: end, cells })
      return remember({
        ...previous,
        readOnly: false,
        account: {
          address: wallet.address,
          balances: funds.balances,
          ckbCapacity: funds.ckbCapacity,
          ...wallet.funding(market, funds.balances),
          orders: [],
          ordersStatus: 'loading',
          trades: [],
          historyStatus: 'loading',
        },
      })
    }
    throw new Error('Indexer moved during balance read')
  }

  async function read(signal: AbortSignal, report?: Report): Promise<Snapshot> {
    signal.throwIfAborted()
    let instance, quote, watch, code
    try {
      code = deploymentFor(options)
      instance =
        latest?.market.processTypeHash ??
        (options.processTypeHash ? hash32(options.processTypeHash) : undefined)
      quote =
        latest?.market.quoteTypeHash ??
        (options.quoteTypeHash ? hash32(options.quoteTypeHash) : undefined)
      watch = address ? watchLock(address) : undefined
    } catch {
      throw new TestnetSetupError('config')
    }
    const readSignal = AbortSignal.any([signal, AbortSignal.timeout(30000)])
    const rpc = ckbRpc(url, readSignal)
    const connection = connectionPages.get(signal)
    connectionPages.delete(signal)
    report?.('network')
    resolvedCode = undefined
    resolvedCode = await verifyDeployment(rpc, code)
    // get_cells is a live index, not a snapshot. Check the hash as well as the
    // height to catch a reorg, and discard all pages before retrying.
    for (let attempt = 0; attempt < 6; attempt++) {
      if (attempt > 0) await waitForRetry(250, readSignal)
      report?.('market')
      const start = await rpc.call<Tip>('get_indexer_tip')
      const tip = quantity(start.block_number)
      const match = await discover(rpc, tip, code, instance, quote)
      // Setup details come from the same live index. Check the tip even if
      // there is no market for which to fetch Intentions.
      const funds = () => {
        if (!watch) return []
        if (connection && sameTip(connection.tip, start)) return connection.cells
        return rpc.cells(watch, 'exact')
      }
      if (!(match instanceof Error)) report?.('orders')
      const [intentions, walletCells] =
        match instanceof Error ? [[], []] : await Promise.all([rpc.cells(match.cid), funds()])
      if (!(match instanceof Error)) report?.('verify')
      const end = await rpc.call<Tip>('get_indexer_tip')
      if (!sameTip(start, end)) continue
      if (match instanceof Error) {
        if (/indexed block/i.test(match.message) && attempt + 1 < 6) continue
        throw match
      }
      const { market, markets, feePermille, cid, cell } = match
      if (
        intentions.some((c) => quantity(c.block_number) > tip) ||
        walletCells.some((c) => quantity(c.block_number) > tip)
      ) {
        if (attempt + 1 < 6) continue
        throw new Error('Cell ahead of indexed block')
      }
      // Parent transactions are addressed by hash. Do this slower work after
      // checking the live pages so a long lineage can span multiple blocks.
      report?.('depth')
      const orders = await readBook(rpc, market, cid, cell, intentions, watch)
      signal.throwIfAborted()
      const walletEnabled =
        !options.codeTxHash &&
        code.codeHash === deployment.codeHash &&
        code.cidCodeHash === cidCodeHash &&
        market.processTypeHash === deployment.stateTypeHash &&
        tokenFor(market.quoteTypeHash).testnetType
      const walletFunds = watch ? balances(walletCells, watch, market) : undefined
      const account: Account | null =
        address && watch && walletFunds
          ? {
              address,
              balances: walletFunds.balances,
              ckbCapacity: walletFunds.ckbCapacity,
              maxPay: { CKB: 0n, xUDT: 0n },
              orders: orders.filter((o) => o.mine),
              trades: [],
              ordersStatus: 'ready',
              historyStatus: wallet && walletEnabled ? 'loading' : 'unavailable',
            }
          : null
      if (walletEnabled && wallet && account) {
        Object.assign(account, wallet.funding(market, account.balances))
        // CID timeout_burn uses the tip header as the judge height, not the indexer tip.
        const judge = await judgeHeight(rpc)
        for (const order of account.orders) {
          const blocks = order.confirmationBlock + market.timeoutBlocks - judge
          if (blocks > 0n) order.blocksUntilCancel = blocks
          else order.cancelRoute = 'timeout_burn'
        }
      }
      return remember({
        stateOutPoint: point(cell.out_point),
        walletEnabled,
        market,
        markets,
        tip,
        network: 'CKB 测试网',
        readOnly: !walletEnabled || !wallet,
        account,
        feePermille,
        book: buildBook(orders, null, null),
      })
    }
    throw new Error('Indexer moved during snapshot')
  }

  return {
    mode: 'on-chain',
    get deploymentTxHash() {
      return resolvedCode?.txHash
    },
    get deploymentIndex() {
      return resolvedCode?.index
    },
    walletAddress: wallet?.address,
    readOrderTimes: orderTimeReader(url),
    cachedMarket: cache?.load,
    readWallet: wallet ? readWallet : undefined,
    readHistory: wallet
      ? (state, quote, signal, progress) =>
          readSettlements(
            ckbRpc(url, AbortSignal.any([signal, AbortSignal.timeout(60000)])),
            state,
            quote,
            watchLock(wallet.address),
            deployment,
            cidCodeHash,
            progress,
          )
      : undefined,
    async read(signal, report) {
      const snapshot = await read(signal, report)
      if (!signal.aborted && snapshot.walletEnabled) cache?.save(snapshot)
      return snapshot
    },
    forMarket(market) {
      const processTypeHash =
        latest?.market.processTypeHash ?? options.processTypeHash?.toLowerCase()
      if (market.processTypeHash !== processTypeHash) throw new TestnetSetupError('config')
      return createTestnetAdapter({
        ...options,
        processTypeHash,
        quoteTypeHash: market.quoteTypeHash,
      })
    },
    subscribe(invalidate) {
      const timer = setInterval(invalidate, 15000)
      return () => clearInterval(timer)
    },
    prepareOrder: unsupported,
    placeOrder: unsupported,
    ...wallet?.actions(read, () => latest),
    async getTransactionStatus(hash, signal, indexedTip) {
      const timeout = AbortSignal.timeout(15000)
      const rpc = ckbRpc(url, signal ? AbortSignal.any([signal, timeout]) : timeout)
      const tx = await rpc.call<{
        tx_status: { status: string; block_number?: string; block_hash?: string; tx_index?: string }
      } | null>('get_transaction', hash32(hash))
      const info = tx?.tx_status
      const rpcStatus = info?.status
      const height = info?.block_number
      const status =
        rpcStatus === 'committed'
          ? height && indexedTip !== undefined && quantity(height) > indexedTip
            ? 'indexing'
            : 'committed'
          : rpcStatus === 'rejected'
            ? 'rejected'
            : rpcStatus === 'proposed' || rpcStatus === 'pending'
              ? 'pending'
              : 'unknown'
      // A rising indexer tip alone should not log the same pending tx every poll.
      const observation = [hash, rpcStatus, status, height, info?.block_hash, info?.tx_index].join(
        ':',
      )
      if (!signal?.aborted && observation !== lastObservation) {
        lastObservation = observation
        logTransaction('status', hash, () => ({
          source: 'get_transaction',
          status,
          rpcStatus: rpcStatus ?? 'unknown',
          indexedTip: indexedTip?.toString(),
          blockNumber: height && quantity(height).toString(),
          blockHash: info?.block_hash && hash32(info.block_hash),
          txIndex: info?.tx_index && quantity(info.tx_index).toString(),
        }))
      }
      return status
    },
  }
}
