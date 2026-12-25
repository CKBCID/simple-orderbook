import { ccc } from '@ckb-ccc/core'
import { JsonRpcTransformers } from '@ckb-ccc/core/advanced'
import { logTransaction } from './transactionLog'
import { createCidArgs, encodeCidArgsHex, hexToBytes } from '@ckb-cid/intention'
import {
  buildCompletedIntentionTx,
  buildTimeoutReclaimTx,
  decodeIntentionCell,
  occupiedCapacity,
  toCkbScript,
  type CidTimeoutConfig,
} from '@ckb-cid/intention-ccc'
import {
  outPointKey,
  type CancelRequest,
  type Market,
  type OrderRequest,
  type Snapshot,
} from '../domain/market'
import { estimate, formatUnits, type Balances } from '../domain/quote'
import { testnetTypeScript, tokenFor } from '../domain/tokens'
import type { Report } from '../domain/progress'
import type { OrderbookAdapter, TxReceipt } from './OrderbookAdapter'
import { encodeOrderPayload } from './orderbookCodec'
import { cidCodeHash, deployment } from './testnet'

export const testnetGenesis = '0x10639e0895502b5688a6be8cf69460d76541bfa4821629d86d62ba0aae3f9606'
export const cidLockDep = {
  outPoint: {
    txHash: '0xaf8b5f1097dcbd4686156ffad14f68827d2423e1c8d187ba193627141aab98fb',
    index: 0,
  },
  depType: 'code' as const,
}
const cidLock = { codeHash: cidCodeHash, hashType: 'type' as const }
type Request = OrderRequest | CancelRequest
type Read = OrderbookAdapter['read']
type Actions = Pick<
  OrderbookAdapter,
  'prepareOrder' | 'placeOrder' | 'prepareCancel' | 'cancelOrder'
>
export interface TradingWallet {
  address: string
  funding(market: Market, balances: Balances): { maxPay: Balances; orderCapacity: Balances }
  actions(read: Read, current: () => Snapshot | undefined): Actions
}

function intention(
  owner: ccc.Script,
  market: Market,
  order: Pick<OrderRequest, 'pay' | 'price' | 'slippageBps'>,
) {
  const asset = testnetTypeScript(market.quoteTypeHash)
  if (!asset || market.processTypeHash !== deployment.stateTypeHash)
    throw new Error('Unknown market')
  const type = ccc.Script.from({
    codeHash: asset.code_hash,
    hashType: asset.hash_type,
    args: asset.args,
  })
  if (type.hash() !== market.quoteTypeHash) throw new Error('Wrong token')
  const payload = encodeOrderPayload(order, market.quoteTypeHash)
  const args = encodeCidArgsHex(
    createCidArgs({
      processTypeHash: hexToBytes(market.processTypeHash),
      userLock: toCkbScript(owner),
      payloadData: payload,
    }),
  )
  const lock = ccc.Script.from({ ...cidLock, args })
  const token = order.pay === 'xUDT' ? type : undefined
  return { lock, payload, token, occupied: occupiedCapacity(lock, token, token ? 16 : 0) }
}

export async function createTradingWallet(
  signer: ccc.Signer,
  active: () => boolean,
  feeRates: { get(): Promise<bigint> },
  report?: Report,
): Promise<TradingWallet> {
  const { client } = signer
  report?.('address')
  const owner = await signer.getRecommendedAddressObj()
  const address = owner.toString()
  function checkActive() {
    if (owner.script.hashType === 'data2')
      throw new Error('This wallet lock is unsupported. Connect a secp256k1 or other data1 CKB wallet.')
    if (!active() || signer.client !== client || owner.prefix !== 'ckt')
      throw new Error('Unsupported or disconnected wallet')
  }
  async function checkAccount() {
    checkActive()
    if ((await signer.getRecommendedAddressObj()).toString() !== address)
      throw new Error('Account changed')
    checkActive()
  }
  async function checkNetwork() {
    const [genesis, code] = await Promise.all([
      client.getHeaderByNumberNoCache(0),
      client.getCellLive(cidLockDep.outPoint, false),
    ])
    if (genesis?.hash !== testnetGenesis || code?.cellOutput.type?.hash() !== cidCodeHash)
      throw new Error('Wrong testnet or CID deployment')
  }
  checkActive()
  report?.('deployment')
  await checkNetwork()
  checkActive()

  // V0 price and slippage are fixed-width. Only the market, side and
  // wallet lock affect the occupied capacity, so calculate it once per pair.
  const capacities = new Map<string, Balances>()
  function funding(market: Market, balances: Balances) {
    let orderCapacity = capacities.get(market.id)
    if (!orderCapacity) {
      const terms = { price: 1n, slippageBps: 0 }
      orderCapacity = {
        CKB: intention(owner.script, market, { ...terms, pay: 'CKB' }).occupied,
        xUDT: intention(owner.script, market, { ...terms, pay: 'xUDT' }).occupied,
      }
      capacities.set(market.id, orderCapacity)
    }
    // Leave enough for a plain change cell and a separate timeout fee input.
    const reserve = occupiedCapacity(owner.script, undefined, 0) + 1000000n
    const spendable = balances.CKB - orderCapacity.CKB - reserve
    return { orderCapacity, maxPay: { CKB: spendable > 0n ? spendable : 0n, xUDT: balances.xUDT } }
  }

  function actions(read: Read, current: () => Snapshot | undefined): Actions {
    // A preview belongs to one request and session. Rebuild from live cells
    // before asking for a signature. A new tip can change the judge header.
    const approvals = new WeakMap<Request, string>()
    function context(request: Request, snapshot: Snapshot | undefined) {
      if (request.address !== address) throw new Error('Wrong owner')
      if (
        !snapshot ||
        snapshot.readOnly ||
        !snapshot.walletEnabled ||
        snapshot.account?.address !== address ||
        snapshot.market.id !== request.marketId ||
        snapshot.market.processTypeHash !== deployment.stateTypeHash ||
        !snapshot.stateOutPoint
      )
        throw new Error('Market changed')
      const config: CidTimeoutConfig = {
        cidLock,
        cidLockDep,
        processStateOutPoint: snapshot.stateOutPoint,
      }
      return { snapshot, account: snapshot.account, config }
    }

    async function refresh(request: Request, signal: AbortSignal) {
      const [snapshot] = await Promise.all([read(signal), checkAccount(), checkNetwork()])
      signal.throwIfAborted()
      return context(request, snapshot)
    }

    async function place(
      request: OrderRequest,
      signal: AbortSignal,
      mode: 'preview' | 'submit',
      progress?: Report,
    ) {
      signal.throwIfAborted()
      checkActive()
      progress?.(mode === 'preview' ? 'rate' : 'recheck')
      const { snapshot, account, config } =
        mode === 'preview' ? context(request, current()) : await refresh(request, signal)
      const { market, feePermille } = snapshot
      const { pay, amount, price, slippageBps } = request
      const maxPay = account.maxPay[pay]
      if (
        request.feePermille !== feePermille ||
        !['CKB', 'xUDT'].includes(pay) ||
        amount <= 0n ||
        amount > maxPay
      )
        throw new Error('Invalid order or insufficient funds')
      const { occupied, payload, token, lock } = intention(owner.script, market, request)
      const places = tokenFor(market.quoteTypeHash).decimals
      const result = estimate(
        {
          pay,
          input: { asset: pay, value: formatUnits(amount, pay === 'CKB' ? 8 : places) },
          price: formatUnits(price, 8),
          slippageBps,
        },
        account.maxPay,
        feePermille,
        places,
      )
      if (result.error || result.gross[pay] !== amount) throw new Error('Invalid amount')
      const capacity = occupied + (token ? 0n : amount)
      // Let CCC select live funding Cells and compute actual change and fees.
      // Submission always obtains a fresh rate and checks the full fingerprint.
      const feeRate =
        mode === 'preview' ? (await Promise.all([feeRates.get(), checkAccount()]))[0] : undefined
      signal.throwIfAborted()
      signal.throwIfAborted()
      progress?.('build')
      const tx = await buildCompletedIntentionTx(
        signer,
        config,
        market.processTypeHash,
        payload,
        capacity,
        token ? { typeScript: token, amount } : undefined,
        feeRate,
      )
      if (!tx.outputs[0].lock.eq(lock)) throw new Error('Unexpected order lock')
      progress?.('fee')
      const networkFee = await tx.getFee(client)
      const debit = { CKB: capacity + networkFee, xUDT: token ? amount : 0n }
      return {
        tx,
        preview: { request, result, maxPay, occupiedCapacity: occupied, networkFee, debit },
      }
    }

    async function cancel(request: CancelRequest, signal: AbortSignal, progress?: Report) {
      progress?.('recheck')
      const { snapshot, account, config } = await refresh(request, signal)
      const cell = account.orders.find(
        (c) => outPointKey(c.outPoint) === outPointKey(request.outPoint),
      )
      if (request.route !== 'timeout_burn' || !cell?.mine || cell.cancelRoute !== 'timeout_burn')
        throw new Error('Order not reclaimable')
      const timeoutHeight = cell.confirmationBlock + snapshot.market.timeoutBlocks
      progress?.('cell')
      const live = await client.getCellLive(cell.outPoint, true)
      if (!live) throw new Error('Order spent')
      const decoded = await decodeIntentionCell(client, live, 'live')
      if (
        decoded.processTypeHash !== snapshot.market.processTypeHash ||
        decoded.capacity !== cell.capacity ||
        decoded.xUdt?.typeScript.hash() !==
          (cell.side === 'bid' ? snapshot.market.quoteTypeHash : undefined)
      )
        throw new Error('Unexpected order')
      progress?.('reclaim')
      const tx = await buildTimeoutReclaimTx(signer, config, decoded)
      progress?.('fee')
      const networkFee = await tx.getFee(client)
      const refund = { CKB: decoded.capacity, xUDT: decoded.xUdt?.amount ?? 0n }
      return {
        tx,
        preview: { request, route: 'timeout_burn' as const, refund, networkFee, timeoutHeight },
      }
    }

    function fingerprint(tx: ccc.Transaction) {
      // Bind the actual inputs (especially the cancelled OutPoint), outputs,
      // fee and script deps. A later tip can supply a different judge header.
      const unsigned = tx.clone()
      unsigned.headerDeps = []
      return unsigned.hash()
    }
    function review<T extends { request: Request; networkFee: bigint }>(
      { tx, preview }: { tx: ccc.Transaction; preview: T },
      signal: AbortSignal,
    ) {
      signal.throwIfAborted()
      checkActive()
      approvals.set(preview.request, fingerprint(tx))
      return preview
    }

    async function submit(request: Request, progress?: Report): Promise<TxReceipt> {
      const consent = approvals.get(request)
      if (!consent) throw new Error('Review required')
      approvals.delete(request)
      const signal = AbortSignal.timeout(60000)
      const placing = 'pay' in request
      const { tx, preview } = placing
        ? await place(request, signal, 'submit', progress)
        : await cancel(request, signal, progress)
      if (consent !== fingerprint(tx)) throw new Error('Funding changed. Review again.')
      await checkAccount()
      signal.throwIfAborted()
      const txHash = tx.hash()
      const action = placing ? 'place' : 'cancel'
      logTransaction('transaction', txHash, () => {
        const { witnesses, ...transaction } = JsonRpcTransformers.transactionFrom(tx)
        return {
          action,
          marketId: request.marketId,
          feeShannons: preview.networkFee.toString(),
          witnessCount: witnesses.length,
          transaction,
        }
      })
      progress?.('sign')
      const signed = await signer.signTransaction(tx)
      await checkAccount()
      if (signed.hash() !== txHash) throw new Error('Wallet altered transaction')
      const output = placing
        ? { orderOutPoint: { txHash, index: 0 }, orderCapacity: signed.outputs[0].capacity }
        : undefined
      progress?.('send')
      let status: TxReceipt['status']
      try {
        const sent = await client.sendTransaction(signed)
        status = sent === txHash ? 'pending' : 'unknown'
      } catch (error) {
        // Transport failure can follow a successful submission. Only poll.
        status =
          error instanceof ccc.ErrorClientVerification ||
          error instanceof ccc.ErrorClientMaxFeeRateExceeded ||
          error instanceof ccc.ErrorClientResolveUnknown
            ? 'rejected'
            : 'unknown'
      }
      logTransaction('broadcast', txHash, () => ({ action, status }))
      return status === 'rejected' ? { txHash, status } : { txHash, status, ...output }
    }
    return {
      async prepareOrder(order, signal = AbortSignal.timeout(60000), progress) {
        return review(await place(order, signal, 'preview', progress), signal)
      },
      async prepareCancel(order, signal = AbortSignal.timeout(60000), progress) {
        return review(await cancel(order, signal, progress), signal)
      },
      placeOrder: submit,
      cancelOrder: submit,
    }
  }
  return { address, funding, actions }
}
