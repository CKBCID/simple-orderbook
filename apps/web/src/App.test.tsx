import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createMockAdapter } from './adapters/mock'
import { TradingApp } from './App'
import { OrderBook } from './components/OrderBook'
import { CellDetails, TradeDetails } from './components/OrderCards'
import { TradeHistory, type Direction, type RecordsView } from './components/TradeHistory'
import { buildBook, orderProgress, orderRequest, outPointKey, type Snapshot } from './domain/market'
import { LanguageContext } from './i18n'
import { OrderReview } from './components/OrderReview'
import { estimate } from './domain/quote'

const snapshot = () => createMockAdapter().read(new AbortController().signal)
const noPreflightOnRender = async () => {
  throw new Error('Unexpected render-time preflight')
}

function expectFullPoint(html: string, value: string) {
  const [hash] = value.split(':')
  const text = html.replace(/<[^>]+>/g, '')
  expect(text).toContain(value)
  expect(text).not.toMatch(/0x[\da-f]+…/i)
  const copy = html.search(/<button\b[^>]*aria-label="复制/)
  const link = html.indexOf('href="https://testnet.explorer.nervos.org/transaction/' + hash + '"')
  expect(copy).toBeGreaterThanOrEqual(0)
  expect(link).toBeGreaterThan(copy)
}

function ledger(snapshot: Snapshot, view: RecordsView, filter: Direction = 'all') {
  return renderToStaticMarkup(
    <TradeHistory
      snapshot={snapshot}
      view={view}
      onViewChange={() => {}}
      filter={filter}
      onFilter={() => {}}
      prepareCancel={noPreflightOnRender}
      onCancel={async () => {}}
    />,
  )
}
function render(data: Snapshot, english = false, simulated = true) {
  return renderToStaticMarkup(
    <LanguageContext.Provider value={english ? 'en' : 'zh-CN'}>
      <TradingApp
        snapshot={data}
        dark={false}
        setDark={() => {}}
        setLanguage={() => {}}
        exampleSize={50000000000n}
        simulated={simulated}
        stale={false}
        prepareOrder={noPreflightOnRender}
        placeOrder={async () => {}}
        prepareCancel={noPreflightOnRender}
        cancelOrder={async () => {}}
      />
    </LanguageContext.Provider>,
  )
}

describe('single trading screen', () => {
  it('renders the form, both market views and wallet records together', async () => {
    const data = await snapshot()
    const html = render(data)
    for (const id of [
      'lang',
      'sun',
      'moon',
      'pair',
      'swap',
      'front',
      'pay',
      'get',
      'price',
      'preview',
      'settings',
      'book',
      'show-depth',
      'show-cells',
      'asks',
      'bids',
      'records',
      'orders',
      'history',
    ]) {
      expect(html).toContain('id="' + id + '"')
    }
    expect(html).toContain('class="depth-plot"')
    expect(html).toContain('class="price-tag last-price" data-price="1.0000"')
    expect(html).not.toContain('玩一局')
    expect(html).toMatch(/id="show-depth"[^>]*aria-pressed="true"/)
    expect(html).toMatch(/id="show-cells"[^>]*aria-pressed="false"/)
    expect(html).toContain('#' + data.tip!.toLocaleString('en-US'))
    expect(html).toContain('value="500.50"')
    expect(html).toContain('value="1.0010"')
    expect(html.match(/class="garden-sky"/g)).toHaveLength(1)
    expect(html.indexOf('class="garden-sky"')).toBeLessThan(html.indexOf('id="front"'))
    expect(html).toContain('data-playing="false"')
    expect(html).not.toContain('id="review"')
    expect(html).not.toContain('<dialog')
    expect(html).not.toContain('预计净到账')
    expect(html).not.toContain('展开交易')
    expect(html).toContain('role="tablist"')
    expect(html.match(/<thead>/g)).toHaveLength(1)
    const english = render(data, true)
    for (const text of [
      'Limit swap',
      'Market depth',
      'Open orders',
      'Trade history',
      'Cell OutPoint',
      'Review swap',
    ])
      expect(english).toContain(text)
  })

  it('keeps Sprout Run in the footer and removes the animated header strip', async () => {
    const data = await snapshot()
    for (const english of [false, true]) {
      const html = render(data, english)
      const header = html.slice(0, html.indexOf('</header>'))
      const footer = html.slice(html.indexOf('<footer'))
      const label = english ? 'Play Sprout Run' : '玩小芽快跑'
      expect(header).not.toMatch(/<canvas|sprout-strip|ribbon|cid-landscape/)
      expect(html.split('aria-label="' + label + '"')).toHaveLength(2)
      expect(footer).toContain('aria-label="' + label + '" aria-haspopup="dialog"')
      expect(footer).toMatch(/<button[^>]*class="cid-play"[^>]*><svg class="cid-landscape"/)
      expect(footer).toContain('class="cid-sprout"')
      expect(footer).toContain('class="cid-arcade" data-paused="false"')
    }
  })

  it('credits CID after the ledger and keeps technical details collapsed by default', async () => {
    const data = await snapshot()
    const demo = render(data)
    const connected = render(data, true, false)
    expect(demo).toContain('重置演示')
    expect(connected).not.toContain('Reset demo')
    for (const page of [demo, connected]) {
      const footer = page.indexOf('<footer')
      expect(footer).toBeGreaterThan(page.indexOf('id="records"'))
      const credit = page.slice(footer)
      expect(credit.replace(/<[^>]+>/g, '')).toContain('Built with CID')
      expect(credit).toMatch(/<button[^>]*aria-expanded="false"/)
      expect(credit).toContain('aria-controls="cid-guide"')
      expect(credit).toMatch(/id="cid-guide"[^>]*hidden/)
      expect(credit).toContain('Common Intention Dispatch')
      expect(credit).toContain('href="https://github.com/CKBCID/ckb-common-intention-dispatcher"')
      expect(credit).toContain('href="https://github.com/CKBCID/simple-orderbook"')
    }
    expect(demo).toContain('了解 CID')
    expect(connected).toContain('About CID')
    expect(demo).toMatch(/意图上链.*链下批量撮合.*链上复核/s)
    expect(connected).toMatch(/On-chain intent.*Off-chain matching.*On-chain verification/s)
  })

  it('shows every individual Cell and highlights selected prices away from the spread', async () => {
    const { book, network } = await snapshot()
    const level = book.asks[4]
    const cell = level.cells[0]
    const html = renderToStaticMarkup(
      <OrderBook
        book={book}
        network={network}
        sourceLabel="模拟数据"
        price={level.price}
        onPick={() => {}}
      />,
    )
    const cells = [...book.asks, ...book.bids].flatMap((level) => level.cells)
    expect(html.match(/class="market-cell"/g)).toHaveLength(cells.length)
    for (const { outPoint } of cells) expect(html).toContain(outPoint.txHash + ':' + outPoint.index)
    expect(html).toContain('data-selected="true"')
    expect(html).toContain(cell.outPoint.txHash + ':' + cell.outPoint.index)
    expect(html).toContain('累计 1,300 CKB')
    expect(html).toContain('11 个 Cell')
    expect(html).not.toContain('show-all')
  })

  it('places the best prices beside the last trade and counts each side from the spread', async () => {
    const html = render(await snapshot())
    const ladder = html.slice(html.indexOf('id="market-cells"'), html.indexOf('id="records"'))
    const [asks, rest] = ladder.split('class="reference-band"')
    const [center, bids] = rest.split('id="bids"')
    const prices = (side: string) =>
      Array.from(side.matchAll(/data-price="([^"]+)"/g), (match) => match[1])
    expect(asks).toContain('role="region" aria-label="卖盘"')
    expect(bids).toContain('role="region" aria-label="买盘"')
    expect(prices(asks)).toEqual(['1.0050', '1.0040', '1.0030', '1.0020', '1.0010'])
    expect(center).toContain('最新价<strong>1.0000</strong>')
    expect(prices(bids)).toEqual(['0.9990', '0.9980', '0.9980', '0.9970', '0.9960', '0.9950'])
    expect(asks).toContain('title="500 CKB">500</span>')
    expect(bids).toContain('title="1,100 CKB">1,100</span>')
    expect(bids).toContain('title="1,300 CKB">1,300</span>')
  })

  it('shows fees and the reviewed net amount on the in-place confirmation face', async () => {
    const data = await snapshot()
    const result = estimate(
      { pay: 'xUDT', price: '1.0010', input: { asset: 'CKB', value: '500' }, slippageBps: 50 },
      data.account!.balances,
      data.feePermille,
    )
    const request = orderRequest(data, result, 50)
    const review = { ...(await createMockAdapter().prepareOrder(request)), network: data.network }
    const face = (snapshot: Snapshot) =>
      renderToStaticMarkup(
        <OrderReview
          snapshot={snapshot}
          review={review}
          confirmLabel="模拟挂单"
          confirmNote="模拟"
          onPlace={async () => {}}
          onClose={() => {}}
          stale={false}
        />,
      )
    const html = face(data)
    expect(html).not.toContain('garden-sky')
    expect(html).toContain('手续费 (0.30%)')
    expect(html).toContain('1.50 CKB')
    expect(html).toContain('498.50')
    expect(html).toContain('496.0075 CKB')
    expect(html).not.toContain('<dialog')
    expect(html).not.toContain('disabled=""')
    for (const changed of [
      { account: null },
      { feePermille: 10 },
      { network: 'another' },
      { market: { ...data.market, id: 'other-pair' } },
      { account: { ...data.account!, balances: { ...data.account!.balances, CKB: 0n } } },
      { account: { ...data.account!, maxPay: { ...data.account!.maxPay, xUDT: 0n } } },
    ]) {
      const stale = face({ ...data, ...changed })
      expect(stale).toContain('role="alert"')
      expect(stale).toMatch(/id="submitOrder"[^>]*disabled/)
    }
  })

  it('handles a market with no live levels without inventing a quote', async () => {
    const data = await snapshot()
    const html = render({ ...data, book: buildBook([], null, null), account: null, tip: undefined })
    expect(html).toContain('暂无挂单深度')
    expect(html).toContain('暂无买盘')
    expect(html).toContain('暂无卖盘')
    expect(html).toMatch(/class="reference-price"[^>]*disabled=""[^>]*>最新价<strong>—<\/strong>/)
    expect(html).not.toContain('class="block"')
  })

  it('exposes just one set of wallet rows and a single column header per tab', async () => {
    const data = await snapshot()
    const { orders, trades } = data.account!
    const open = ledger(data, 'orders')
    expect(open.match(/class="cancel"/g)).toHaveLength(orders.length)
    expect(open.match(/class="show-more"/g)).toHaveLength(orders.length)
    for (const order of orders) {
      expect(open).toContain(outPointKey(order.outPoint))
      expect(open).toContain('dateTime="' + order.placedAt + '"')
    }
    const fills = ledger(data, 'history')
    expect(fills).not.toContain('class="cancel"')
    expect(fills.match(/role="progressbar"/g)).toHaveLength(trades.length)
    expect(fills).toContain('aria-valuenow="40"')
    expect(fills).toContain('aria-valuenow="100"')
    expect(fills).not.toContain('交易哈希')
    for (const trade of trades) {
      const { txHash, index } = trade.payoutOutPoint
      expect(fills).toContain('dateTime="' + trade.confirmedAt + '"')
      expect(fills).toContain('https://testnet.explorer.nervos.org/transaction/' + txHash + '"')
      expect(fills).toContain(txHash.slice(0, 6) + '…' + txHash.slice(-4) + ':' + index)
      expect(fills).toContain(outPointKey(trade.payoutOutPoint))
    }
    for (const tab of [open, fills]) {
      expect(tab).toContain('链上定位')
      expect(tab.match(/class="tab-icon"/g)).toHaveLength(2)
      expect(tab.match(/<thead>/g)).toHaveLength(1)
      expect(tab).toMatch(/>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d<\/time>/)
      expect(tab).toMatch(/<a\b[^>]*href="[^"]+"[^>]*>(<[^>]+>)*0x[\da-f]+…[\da-f]+/i)
    }
  })

  it('omits order size and block only in the ledger details', async () => {
    const { account, network } = await snapshot()
    const cell = account!.orders[0]
    const panel = (context: 'ledger' | 'book') =>
      renderToStaticMarkup(
        <CellDetails cell={cell} network={network} simulated context={context} />,
      )
    const details = panel('ledger')
    expectFullPoint(details, outPointKey(cell.outPoint))
    expect(details).toContain('>已成交<')
    expect(details).not.toContain('>可撤量<')
    const compact = renderToStaticMarkup(
      <CellDetails cell={cell} network={network} context="ledger" compact />,
    )
    expect(compact).toContain('可撤量</dt><dd>300 CKB')
    const book = panel('book')
    for (const label of ['委托量', '确认区块']) {
      expect(details).not.toContain('>' + label + '<')
      expect(book).toContain('>' + label + '<')
    }
  })

  it.each([
    ['bid', '0.60 CKB', '199.40 CKB'],
    ['ask', '0.362223 xUDT', '120.378777 xUDT'],
  ])('shows the settled fee and net receipt for a %s', async (side, fee, net) => {
    const { account, network } = await snapshot()
    const trade = account!.trades.find((row) => row.side === side)!
    const html = renderToStaticMarkup(<TradeDetails trade={trade} network={network} simulated />)
    expect(html).toContain('<dl>')
    expect(html).toContain('手续费</dt><dd>' + fee)
    expect(html).toContain('实际到账</dt><dd>' + net)
    expectFullPoint(html, outPointKey(trade.payoutOutPoint))
    expect(html).toContain('复制 链上定位')
    expect(html).not.toContain('交易哈希')
    expect(html).not.toMatch(/>(成交价|本次成交量|成交额|确认区块)</)
    expect(html).not.toContain('撤单')
  })

  it('keeps cumulative fills distinct from the current execution and unknown history', async () => {
    const { account, network } = await snapshot()
    const trade = account!.trades[0]
    const panel = (history?: typeof trade.history) =>
      renderToStaticMarkup(
        <LanguageContext.Provider value="en">
          <TradeDetails trade={{ ...trade, history }} network={network} />
        </LanguageContext.Provider>,
      )
    const partial = panel(
      orderProgress({
        payAsset: 'xUDT',
        limitPrice: trade.price,
        originalInput: trade.quote * 3n,
        remainingInput: trade.quote,
        filledBase: trade.size * 2n,
      }),
    )
    expect(partial).toContain('Order size</dt><dd>600 CKB')
    expect(partial).toContain('Cumulative fill</dt><dd>400 CKB')
    const unknown = panel()
    expect(unknown).toContain('Order size</dt><dd>—')
    expect(unknown).toContain('Cumulative fill</dt><dd>—')
    expect(unknown).toContain('Net received</dt><dd>199.40 CKB')
  })

  it('filters historical fills and live orders by the same direction', async () => {
    const data = await snapshot()
    for (const filter of ['bid', 'ask'] as const) {
      for (const view of ['orders', 'history'] as const) {
        const html = ledger(data, view, filter)
        const rows = view === 'orders' ? data.account!.orders : data.account!.trades
        expect(html.match(/<time /g)).toHaveLength(rows.filter((row) => row.side === filter).length)
      }
    }
  })

  it('keeps history available after the last cancellation and separates guest and empty states', async () => {
    const data = await snapshot()
    const cleared = { ...data, account: { ...data.account!, orders: [] } }
    expect(ledger(cleared, 'orders')).toContain('暂无委托')
    expect(ledger(cleared, 'history').match(/<time /g)).toHaveLength(data.account!.trades.length)
    expect(
      ledger({ ...cleared, account: { ...cleared.account, trades: [] } }, 'history'),
    ).toContain('暂无成交记录')
    const guest = ledger({ ...data, account: null }, 'orders')
    expect(guest).toContain('钱包未连接')
    expect(guest).not.toContain('class="cancel"')
    expect(guest).not.toContain('<table')
  })
})
