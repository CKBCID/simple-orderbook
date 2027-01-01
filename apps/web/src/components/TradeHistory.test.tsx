import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createMockAdapter } from '../adapters/mock'
import { orderProgress, type Snapshot } from '../domain/market'
import { pendingCancel, pendingOrder, type Broadcast } from '../domain/pending'
import { priorityBlock } from '../domain/market'
import { CellDetails, TradeDetails } from './OrderCards'
import { TradeHistory, type RecordsView } from './TradeHistory'

const snapshot = () => createMockAdapter().read(new AbortController().signal)

function ledger(data: Snapshot, view: RecordsView) {
  return renderToStaticMarkup(
    <TradeHistory
      snapshot={data}
      view={view}
      filter="all"
      onFilter={() => {}}
      onViewChange={() => {}}
      prepareCancel={async () => {
        throw new Error('Unexpected render-time preflight')
      }}
      onCancel={async () => {}}
    />,
  )
}

describe('provisional outputs', () => {
  async function setup() {
    const data = await snapshot()
    const account = data.account!
    data.market.quoteTypeHash = '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4'
    const txHash = '0x' + 'c1'.repeat(32)
    const broadcast: Broadcast = {
      pair: 'CKB / DOSOPEOPLE',
      submittedAt: '2026-04-05T06:07:08.000Z',
      receipt: {
        status: 'pending',
        txHash,
        orderOutPoint: { txHash, index: 0 },
        orderCapacity: 33100000000n,
      },
      request: {
        address: account.address,
        marketId: data.market.id,
        pay: 'xUDT',
        price: 5000000000n,
        amount: 14625000000000n,
        slippageBps: 50,
        feePermille: 3,
      },
    }
    return { data, account, broadcast }
  }

  it('shows a signed bid immediately with a time and a tooltip but no cancel action or fake height', async () => {
    const { data, account, broadcast } = await setup()
    account.orders = []
    account.pendingOrder = pendingOrder(data, broadcast)!
    expect(account.pendingOrder.remaining).toBe(292500000000n)
    const orders = ledger(data, 'orders')
    expect(orders).toContain('我的委托 (1)')
    expect(orders).toContain('role="tooltip"')
    expect(orders).toContain('待确认')
    expect(orders).toContain(broadcast.submittedAt)
    expect(orders).toContain(broadcast.receipt.txHash + ':0')
    expect(orders).not.toContain('class="cancel"')
    expect(orders).not.toContain('#0')
    expect(ledger(data, 'history')).not.toContain('待确认')
    const details = renderToStaticMarkup(
      <CellDetails context="ledger" cell={account.pendingOrder} network={data.network} />,
    )
    expect(details).toContain('331 CKB')
    expect(details).toContain('CID Intention')
    expect(details).toContain('0.50%')
  })

  it('keeps uncertain asks separate from live and residual outputs across wallets and pairs', async () => {
    const { data, account, broadcast } = await setup()
    if (!('pay' in broadcast.request)) throw new Error('expected placement')
    broadcast.request.pay = 'CKB'
    broadcast.receipt.status = 'unknown'
    const order = pendingOrder(data, broadcast)!
    expect(order.remaining).toBe(broadcast.request.amount)
    expect(order.side).toBe('ask')
    expect(ledger({ ...data, account: { ...account, pendingOrder: order } }, 'orders')).toContain(
      '待核实',
    )
    expect(pendingOrder({ ...data, account: null }, broadcast)).toBeUndefined()
    expect(
      pendingOrder({ ...data, account: { ...account, address: 'other' } }, broadcast),
    ).toBeUndefined()
    expect(
      pendingOrder({ ...data, market: { ...data.market, id: 'other' } }, broadcast),
    ).toBeUndefined()
    for (const status of ['rejected', 'committed'] as const) {
      expect(
        pendingOrder(data, { ...broadcast, receipt: { ...broadcast.receipt, status } }),
      ).toBeUndefined()
    }
    const live = {
      ...account.orders[0],
      orderTime: 0n,
      confirmationBlock: 42n,
      outPoint: order.outPoint,
    }
    account.orders = [live]
    expect(priorityBlock(live)).toBe(42n)
    expect(pendingOrder(data, broadcast)).toBeUndefined()
    const residual = {
      ...live,
      originOutPoint: live.outPoint,
      outPoint: { ...live.outPoint, index: 1 },
      orderTime: 42n,
      confirmationBlock: 77n,
      residualSeq: 1n,
    }
    account.orders = [residual]
    expect(priorityBlock(residual)).toBe(42n)
    expect(pendingOrder(data, broadcast)).toBeUndefined()
  })

  it('marks a live order as pending cancellation until the refund confirms', async () => {
    const { data, account } = await setup()
    const cell = account.orders[0]
    const broadcast: Broadcast = {
      pair: 'CKB / DOSOPEOPLE',
      submittedAt: '2026-04-05T06:07:08.000Z',
      receipt: { status: 'pending', txHash: '0x' + 'c2'.repeat(32) },
      request: {
        address: account.address,
        marketId: data.market.id,
        outPoint: cell.outPoint,
        route: 'timeout_burn',
      },
    }
    const pending = pendingCancel(data, broadcast)
    expect(pending).toEqual({ outPoint: cell.outPoint, status: 'pending' })
    const html = ledger({ ...data, account: { ...account, pendingCancel: pending } }, 'orders')
    expect(html).toContain('待确认')
    expect(html).toContain('撤单已提交')
    expect(html.match(/class="cancel"/g)?.length ?? 0).toBe(account.orders.length - 1)
    expect(pendingCancel(data, { ...broadcast, receipt: { ...broadcast.receipt, status: 'committed' } })).toBeUndefined()
    expect(
      pendingCancel(
        { ...data, account: { ...account, orders: [] } },
        broadcast,
      ),
    ).toBeUndefined()
  })
})

describe('order settlement and availability', () => {
  it('keeps a bid partial when it buys the entire quoted CKB size at a better price', async () => {
    const data = await snapshot()
    const account = data.account!
    const unit = 10n ** 18n
    const history = orderProgress({
      payAsset: 'xUDT',
      limitPrice: 125000000n,
      originalInput: 10n * unit,
      remainingInput: 2n * unit,
      filledBase: 800000000n,
    })
    const order = {
      ...account.orders[0],
      price: history.limitPrice,
      amount: history.remainingInput,
      remaining: 160000000n,
      history,
    }
    const trade = {
      ...account.trades[0],
      price: 100000000n,
      size: history.filledBase,
      quote: history.spentInput,
      fee: 2400000n,
      history,
    }
    const partial = { ...data, account: { ...account, orders: [order], trades: [trade] } }
    for (const view of ['orders', 'history'] as const) {
      const html = ledger(partial, view)
      expect(html).toContain('aria-valuenow="80"')
      expect(html).toContain('aria-valuetext="累计支付 8 / 10 xUDT"')
    }
    const details = renderToStaticMarkup(<TradeDetails trade={trade} network={data.network} />)
    expect(details).toContain('原始委托量</dt><dd>8 CKB')
    expect(details).toContain('累计成交</dt><dd>8 CKB')
    expect(details).toContain('成交后剩余</dt><dd>1.6 CKB')
    expect(details).toContain('结算时委托状态</dt><dd>部分成交')
  })

  it('keeps the bid partial when its remaining budget rounds down to zero CKB at the limit', async () => {
    const data = await snapshot()
    const trade = data.account!.trades[0]
    // Enough for one shannon at the execution price (0.998), but not at 1.25.
    const remainder = 10n ** 10n
    const history = orderProgress({
      payAsset: 'xUDT',
      limitPrice: 125000000n,
      originalInput: trade.quote + remainder,
      remainingInput: remainder,
      filledBase: trade.size,
    })
    const details = renderToStaticMarkup(
      <TradeDetails trade={{ ...trade, history }} network={data.network} />,
    )
    expect(details).toContain('结算时委托状态</dt><dd>部分成交')
  })

  it('keeps open orders and trade loading states independent without a misleading count', async () => {
    const data = await snapshot()
    const account = {
      ...data.account!,
      orders: [],
      trades: [],
      ordersStatus: 'loading' as const,
      historyStatus: 'loading' as const,
    }
    const pending = ledger({ ...data, account }, 'orders')
    expect(pending).toContain('正在加载委托')
    expect(pending).toMatch(/id="orders"[^>]*aria-busy="true"/)
    expect(pending).toMatch(/id="history"[^>]*aria-busy="true"/)
    expect(pending).toMatch(/id="ledger-panel"[^>]*aria-busy="true"/)
    expect(pending).not.toContain('我的委托 (0)')
    expect(pending).not.toContain('暂无委托')
    expect(ledger({ ...data, account: { ...account, ordersStatus: 'ready' } }, 'orders')).toContain(
      '暂无委托',
    )
    expect(
      ledger({ ...data, account: { ...account, ordersStatus: 'ready' } }, 'history'),
    ).toContain('正在同步成交记录')
    expect(
      ledger({ ...data, account: { ...account, historyStatus: 'ready' } }, 'history'),
    ).toContain('暂无成交记录')
    expect(ledger({ ...data, account: { ...account, ordersStatus: 'error' } }, 'orders')).toContain(
      '委托加载失败',
    )
  })

  it('distinguishes pending or failed indexing from an empty trade history', async () => {
    const data = await snapshot()
    const render = (historyStatus: 'loading' | 'error' | 'ready') =>
      ledger({ ...data, account: { ...data.account!, trades: [], historyStatus } }, 'history')
    expect(render('loading')).toContain('正在同步成交记录')
    expect(render('error')).toContain('成交记录加载失败')
    expect(render('ready')).toContain('暂无成交记录')
  })

  it('only enables cancellation for open orders with a refund route', async () => {
    const data = await snapshot()
    const [bid, ask] = data.account!.orders
    const orders = [{ ...bid, cancelRoute: undefined, blocksUntilCancel: 7n }, ask]
    const html = ledger({ ...data, account: { ...data.account!, orders } }, 'orders')
    expect(html).toContain('剩 7 块')
    expect(html.match(/class="cancel"/g)).toHaveLength(2)
    expect(html.match(/class="cancel" disabled/g)).toHaveLength(1)
  })
})
