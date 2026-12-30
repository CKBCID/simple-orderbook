import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { createMockAdapter } from './adapters/mock'
import { TradingApp } from './App'
import { WalletContext } from './components/WalletContext'
import { TestnetStatus } from './components/TestnetStatus'
import { deployment, TestnetSetupError } from './adapters/testnet'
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
function render(
  data: Snapshot,
  english = false,
  simulated = true,
  phase?: 'connecting' | 'syncing' | 'switching' | 'failed' | 'stale',
) {
  return renderToStaticMarkup(
    <LanguageContext.Provider value={english ? 'en' : 'zh-CN'}>
      <WalletContext.Provider
        value={{
          connect: () => {},
          disconnect: () => {},
          connected: phase === 'syncing' || (!data.readOnly && !simulated),
          connecting: phase === 'connecting',
          failed: phase === 'failed',
        }}
      >
        <TradingApp
          snapshot={data}
          dark={false}
          setDark={() => {}}
          setLanguage={() => {}}
          exampleSize={50000000000n}
          simulated={simulated}
          refreshFailed={phase === 'stale'}
          switching={phase === 'syncing' || phase === 'switching'}
          stale={false}
          prepareOrder={noPreflightOnRender}
          placeOrder={async () => {}}
          prepareCancel={noPreflightOnRender}
          cancelOrder={async () => {}}
        />
      </WalletContext.Provider>
    </LanguageContext.Provider>,
  )
}

describe('single trading screen', () => {
  it('labels the active market and formats 8-decimal balances with all on-chain choices', async () => {
    const data = await snapshot()
    data.readOnly = true
    data.markets = [
      '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4',
      '0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f',
      '0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c',
      '0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a',
    ].map((quoteTypeHash) => ({ ...data.market, quoteTypeHash, id: quoteTypeHash }))
    data.market = data.markets[0]
    data.account!.balances = { CKB: 0n, xUDT: 123456789n }
    data.account!.orders = []
    const html = render(data, true, false)
    for (const name of ['DOSOPEOPLE', 'STT', 'BTTT', 'ABC']) expect(html).toContain('CKB / ' + name)
    expect(html).toContain('Sell DOSOPEOPLE')
    expect(html).toContain('1.23456789')
    expect(html).not.toContain('CKB / xUDT')
  })

  it('marks the active testnet operation and separates it from completed steps', () => {
    const html = renderToStaticMarkup(
      <TestnetStatus error={undefined} stage="orders" refresh={() => {}} />,
    )
    expect(html.match(/data-complete="true"/g)).toHaveLength(3)
    expect(html).toContain('aria-current="step">读取挂单')
    expect(html).toContain('4 / 6')
    expect(html).not.toContain('重新加载')
  })
  it('shows cached depth as read-only until refreshed without prefilling an outdated limit', async () => {
    const data = await snapshot()
    data.account = null
    data.readOnly = true
    const html = renderToStaticMarkup(
      <TradingApp
        snapshot={data}
        cachedAt={12345678}
        readStage="orders"
        simulated={false}
        dark={false}
        stale={false}
        setDark={() => {}}
        setLanguage={() => {}}
        prepareOrder={noPreflightOnRender}
        placeOrder={async () => {}}
      />,
    )
    expect(html).toContain('缓存行情')
    expect(html).toContain('后台更新中')
    expect(html).toContain('aria-current="step">读取挂单')
    expect(html).toMatch(/id="preview"[^>]*disabled/)
    expect(html).toMatch(/id="price"[^>]*value=""/)
    expect(html).not.toContain('wait-dialog')
  })

  it('retains previous fills while a new State is traced and labels the data during retries', async () => {
    const data = await snapshot()
    const account = data.account!
    account.historyCached = true
    for (const status of ['loading', 'error'] as const) {
      account.historyStatus = status
      const html = ledger(data, 'history')
      expect(html).toContain('当前显示上次同步的成交记录')
      expect(html).toContain(account.trades[0].payoutOutPoint.txHash)
      if (status === 'loading') expect(html).toContain('追溯成交')
    }
  })

  it('distinguishes missing State Cells from failed reads and an empty book', () => {
    const liveHash = '0x' + 'ab'.repeat(32)
    const waiting = renderToStaticMarkup(
      <TestnetStatus
        deploymentTxHash={liveHash}
        deploymentIndex={3}
        error={new TestnetSetupError('no-state', 1234n)}
        refresh={() => {}}
      />,
    )
    expect(waiting).toContain('未找到状态单元')
    expect(waiting).toContain('1,234')
    expect(waiting).toContain(liveHash)
    expect(waiting).toContain('#3')
    expect(waiting).not.toContain(deployment.txHash)
    expect(waiting).not.toContain('暂无卖盘')
    const failure = renderToStaticMarkup(
      <TestnetStatus error={new Error('private URL')} refresh={() => {}} />,
    )
    expect(failure).not.toContain('未找到状态单元')
    expect(failure).not.toContain('private URL')
    expect(failure).toContain('重新加载')
  })
  it('shows the live State configuration and distinguishes an empty pair list from a wrong pin', () => {
    const state = {
      processTypeHash: '0x' + '11'.repeat(32),
      outPoint: { txHash: '0x' + '22'.repeat(32), index: 0 },
      capacity: 25100000000n,
      timeoutBlocks: 25n,
      feePermille: 3,
      pairCount: 0,
    }
    const status = (error: TestnetSetupError) =>
      renderToStaticMarkup(<TestnetStatus error={error} refresh={() => {}} />)
    const empty = status(new TestnetSetupError('no-pair', 1234n, [], state))
    expect(empty).toContain('尚未配置交易对')
    expect(empty).toContain('VITE_PROCESS_TYPE_HASH')
    expect(empty).toContain(state.processTypeHash)
    expect(empty).toContain(
      'https://testnet.explorer.nervos.org/transaction/' + state.outPoint.txHash,
    )
    expect(empty).toContain('25 个区块')
    expect(empty).toContain('3‰')
    expect(empty).toContain('251 CKB')
    expect(empty).not.toContain('暂无卖盘')
    const quote = '0x' + '33'.repeat(32)
    const mismatch = status(
      new TestnetSetupError('no-pair', 1234n, [quote], { ...state, pairCount: 1 }),
    )
    expect(mismatch).toContain('VITE_XUDT_TYPE_HASH')
    expect(mismatch).toContain(quote)
    expect(mismatch).not.toContain('VITE_PROCESS_TYPE_HASH')
  })

  it('separates testnet observations from demo balances, order entry and history', async () => {
    const data = await snapshot()
    expect(render(data)).toContain('href="?source=testnet"')
    data.readOnly = true
    data.account!.maxPay = { CKB: 0n, xUDT: 0n }
    data.account!.trades = []
    data.account!.historyStatus = 'unavailable'
    const html = render(data, true, false)
    expect(html).toContain('Read-only')
    expect(html).toMatch(/id="preview"[^>]*disabled/)
    expect(html).toContain('href="?source=mock"')
    expect(html).toContain(data.market.processTypeHash)
    expect(html).not.toContain('Review swap')
    expect(ledger(data, 'history')).toContain('尚未接入成交记录')
  })

  it('keeps the trading page underneath the wallet dialog through verification and sync', async () => {
    const data = await snapshot()
    data.walletEnabled = true
    data.readOnly = true
    data.account = null
    for (const phase of ['connecting', 'syncing'] as const) {
      const html = render(data, false, false, phase)
      expect(html).toContain('class="trade-layout"')
      expect(html).toContain('id="price"')
      expect(html).toContain('<dialog class="panel wait-dialog"')
      expect(html).toContain('正在连接钱包')
      expect(html).toContain(phase === 'connecting' ? '正在验证钱包地址' : '正在同步钱包余额')
      expect(html).not.toContain('正在查询测试网')
    }
    expect(render(data, true, false, 'syncing')).toContain('Connecting wallet')
    expect(render(data, false, false, 'switching')).toContain('正在更新行情')
    expect(render(data, false, false)).not.toContain('wait-dialog')
    expect(render(await snapshot())).not.toContain('wait-dialog')
  })

  it('keeps wallet and market recovery actions outside the transaction log', async () => {
    const data = await snapshot()
    data.readOnly = true
    data.walletEnabled = true
    const failure = render(data, false, false, 'failed')
    expect(failure).toContain('钱包连接失败')
    expect(failure).toContain('断开连接')
    const stale = render(data, false, false, 'stale')
    expect(stale).toContain('更新失败')
    expect(stale).toContain('重试')
  })

  it('offers CCC on the pinned market before a wallet connects', async () => {
    const data = await snapshot()
    data.readOnly = true
    data.walletEnabled = true
    data.account = null
    const html = render(data, false, false)
    expect(html).toContain('连接 CCC 钱包')
    expect(html).not.toMatch(/id="preview"[^>]*disabled/)
    expect(html).not.toContain('确认挂单')
  })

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

  it('shows local terms immediately and locks confirmation during preparation or a failed read', async () => {
    const data = await snapshot()
    data.walletEnabled = true
    const result = estimate(
      { pay: 'xUDT', price: '1', input: { asset: 'CKB', value: '500' }, slippageBps: 50 },
      data.account!.balances,
      data.feePermille,
    )
    const request = orderRequest(data, result, 50)
    const face = (status: 'loading' | 'error') =>
      renderToStaticMarkup(
        <OrderReview
          snapshot={data}
          review={{
            status,
            request,
            result,
            network: data.network,
            maxPay: data.account!.maxPay.xUDT,
            occupiedCapacity: 33100000000n,
          }}
          confirmLabel="确认挂单"
          confirmNote="测试网"
          stale={false}
          onPlace={async () => {}}
          onClose={() => {}}
          onRetry={() => {}}
        />,
      )
    const loading = face('loading')
    expect(loading).toContain('331.00 CKB')
    expect(loading).toContain('aria-current="step">账户与费率')
    expect(loading).toContain('组装交易')
    expect(loading).toContain('核算费用')
    expect(loading).toContain('498.50')
    expect(loading.match(/class="fee-spinner"/g)).toHaveLength(2)
    expect(loading).toContain('交易数据还在准备中')
    expect(loading).toMatch(/id="submitOrder"[^>]*disabled/)
    expect(loading).not.toContain('0.00 CKB</dd>')
    const error = face('error')
    expect(error).toMatch(/id="submitOrder"[^>]*disabled/)
    expect(error).not.toContain('fee-spinner')
    expect(error).toContain('重试')
    expect(error).toContain('返回修改')
  })

  it('shows fees and the reviewed net amount on the in-place confirmation face', async () => {
    const data = await snapshot()
    const result = estimate(
      { pay: 'xUDT', price: '1.0010', input: { asset: 'CKB', value: '500' }, slippageBps: 50 },
      data.account!.balances,
      data.feePermille,
    )
    const request = orderRequest(data, result, 50)
    const review = {
      status: 'ready' as const,
      ...(await createMockAdapter().prepareOrder(request)),
      network: data.network,
    }
    const face = (snapshot: Snapshot) =>
      renderToStaticMarkup(
        <OrderReview
          snapshot={snapshot}
          review={review}
          onRetry={() => {}}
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
