import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createMockAdapter } from '../adapters/mock'
import { orderProgress, type Snapshot } from '../domain/market'
import { TradeDetails } from './OrderCards'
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
    const orders = [{ ...bid, cancelRoute: undefined }, ask]
    const html = ledger({ ...data, account: { ...data.account!, orders } }, 'orders')
    expect(html.match(/class="cancel"/g)).toHaveLength(2)
    expect(html.match(/class="cancel" disabled/g)).toHaveLength(1)
  })
})
