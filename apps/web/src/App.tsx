import type { Report, Stage } from './domain/progress'
import { Steps } from './components/Steps'
import { MessageCenter } from './components/MessageCenter'
import { useMessages } from './hooks/useMessages'
import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  CancelPreview,
  OrderbookAdapter,
  OrderPreview,
  TxStatus,
} from './adapters/OrderbookAdapter'
import { tokenFor } from './domain/tokens'
import { QuoteContext } from './components/MarketUnits'
import {
  bestPrice,
  type Market as TradingMarket,
  type OrderCell,
  type OrderRequest,
  type Snapshot,
} from './domain/market'
import { type Draft, decimals, formatUnits, parseUnits, PRICE_DECIMALS } from './domain/quote'
import { useOrderbook } from './hooks/useOrderbook'
import { Header, PairSelector } from './components/Header'
import { WaitDialog } from './components/Dialog'
import { useWallet } from './components/WalletContext'
import { LanguageContext, useLanguage, type Language } from './i18n'
import { CidFooter } from './components/CidFooter'
import { OrderBook } from './components/OrderBook'
import { SwapForm } from './components/SwapForm'
import { TradeHistory, type Direction, type RecordsView } from './components/TradeHistory'
import { TestnetStatus } from './components/TestnetStatus'
import { TestnetSetupError } from './adapters/testnet'

function preference(name: string) {
  try {
    return localStorage.getItem('orderbook.' + name)
  } catch {
    return null
  }
}

export function App({
  adapter,
  onLanguageChange,
}: {
  adapter: OrderbookAdapter
  onLanguageChange?: (language: Language) => void
}) {
  const [language, setLanguage] = useState<Language>(() =>
    preference('language') === 'en' ? 'en' : 'zh-CN',
  )
  const [dark, setDark] = useState(() => preference('theme') === 'dark')
  useEffect(() => {
    onLanguageChange?.(language)
    document.documentElement.lang = language
    document.documentElement.classList.toggle('light', !dark)
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', dark ? '#0e201b' : '#dff0d8')
    try {
      localStorage.setItem('orderbook.language', language)
      localStorage.setItem('orderbook.theme', dark ? 'dark' : 'light')
    } catch {
      // Preferences can still change for this session in a storage-restricted browser.
    }
  }, [dark, language, onLanguageChange])

  const [selection, setSelection] = useState<TradingMarket>()
  const current = useMemo(
    () => (selection && adapter.forMarket ? adapter.forMarket(selection) : adapter),
    [selection, adapter],
  )
  return (
    <LanguageContext.Provider value={language}>
      <Market
        adapter={current}
        onMarketChange={setSelection}
        dark={dark}
        setDark={setDark}
        setLanguage={setLanguage}
      />
    </LanguageContext.Provider>
  )
}

interface Preferences {
  onMarketChange?: (market: TradingMarket) => void
  dark: boolean
  setDark: (dark: boolean) => void
  setLanguage: (language: Language) => void
}

function Market({ adapter, ...preferences }: Preferences & { adapter: OrderbookAdapter }) {
  const { t, en } = useLanguage()
  const log = useMessages(adapter.mode)
  const { notify } = log
  const {
    snapshot,
    cachedAt,
    readStage,
    rounds,
    switching,
    failed,
    readError,
    retryRecords,
    unresolved,
    confirmation,
    refresh,
    prepareOrder,
    placeOrder,
    prepareCancel,
    cancelOrder,
  } = useOrderbook(adapter, notify)
  const quote = tokenFor(snapshot?.market.quoteTypeHash ?? '').symbol
  useEffect(() => {
    document.title = 'Orderbook · CKB / ' + quote + (en ? ' Limit swap' : ' 限价兑换')
  }, [quote, en])
  if (adapter.mode === 'on-chain' && (!snapshot || readError instanceof TestnetSetupError)) {
    return (
      <TestnetStatus
        deploymentTxHash={adapter.deploymentTxHash}
        deploymentIndex={adapter.deploymentIndex}
        error={readError}
        stage={readStage ?? (!readError ? 'network' : undefined)}
        refresh={refresh}
        setLanguage={preferences.setLanguage}
      />
    )
  }
  if (!snapshot) {
    return (
      <main className="status">
        {failed ? (
          <div role="alert">
            {t('行情加载失败。', 'Market data unavailable. ')}
            <button onClick={refresh}>{t('重新加载', 'Reload')}</button>
          </div>
        ) : (
          <div role="status">{t('正在加载行情…', 'Loading market…')}</div>
        )}
      </main>
    )
  }

  return (
    <>
      <TradingApp
        key={snapshot.market.id}
        switching={switching}
        refreshFailed={failed}
        cachedAt={cachedAt}
        readStage={readStage}
        retryMarket={refresh}
        rounds={rounds}
        retryRecords={retryRecords}
        snapshot={snapshot}
        simulated={adapter.mode === 'mock'}
        exampleSize={adapter.exampleSize}
        prepareOrder={prepareOrder}
        placeOrder={placeOrder}
        prepareCancel={prepareCancel}
        cancelOrder={cancelOrder}
        {...preferences}
        stale={failed || unresolved || !!cachedAt}
        confirmation={confirmation}
        unresolved={unresolved}
      />
      <MessageCenter
        log={log}
        refresh={unresolved ? refresh : undefined}
        refreshing={!!readStage}
      />
    </>
  )
}

interface TradingAppProps extends Preferences {
  prepareCancel?: (
    cell: OrderCell,
    signal: AbortSignal,
    progress?: Report,
  ) => Promise<CancelPreview>
  cancelOrder?: (preview: CancelPreview, progress?: Report) => Promise<void>
  snapshot: Snapshot
  simulated: boolean
  switching?: boolean
  refreshFailed?: boolean
  cachedAt?: number
  readStage?: Stage
  rounds?: number
  retryMarket?: () => void
  confirmation?: TxStatus
  unresolved?: boolean
  retryRecords?: (view: RecordsView) => void
  exampleSize?: bigint
  prepareOrder: (
    request: OrderRequest,
    signal: AbortSignal,
    progress?: Report,
  ) => Promise<OrderPreview>
  placeOrder: (request: OrderRequest, progress?: Report) => Promise<void>
  stale: boolean
}

export function TradingApp({
  snapshot,
  simulated,
  switching = false,
  refreshFailed = false,
  cachedAt,
  readStage,
  rounds,
  retryMarket,
  confirmation,
  unresolved = false,
  retryRecords,
  exampleSize,
  prepareOrder,
  placeOrder,
  prepareCancel,
  cancelOrder,
  onMarketChange,
  stale: outdated,
  ...preferences
}: TradingAppProps) {
  const { book, network } = snapshot
  const wallet = useWallet()
  const connecting = wallet?.connecting || (switching && wallet?.connected && snapshot.readOnly)
  const waiting = !simulated && (connecting || switching)
  const stale = outdated || waiting || !!cachedAt
  const refreshingMarket = !!cachedAt && (!refreshFailed || !!readStage)
  // Preserve the draft, but discard account-specific dialogs and reviews.
  const accountKey = snapshot.account?.address
  const { t } = useLanguage()
  const [view, setView] = useState<RecordsView>('orders')
  const [filter, setFilter] = useState<Direction>('all')
  const [draft, setDraft] = useState<Draft>(() => ({
    pay: 'xUDT',
    price: cachedAt ? '' : bestPrice(book, 'xUDT'),
    input: { asset: 'CKB', value: exampleSize ? formatUnits(exampleSize, decimals.CKB) : '' },
    slippageBps: 50,
  }))

  // Do not seed the draft with a cached price or overwrite edits on refresh.
  const warmStart = useRef(!!cachedAt)
  useEffect(() => {
    if (cachedAt || !warmStart.current) return
    warmStart.current = false
    setDraft((old) =>
      old.price || old.input.value ? old : { ...old, price: bestPrice(book, old.pay) },
    )
  }, [book, cachedAt])
  function pickPrice(price: string) {
    setDraft({ ...draft, price })
  }

  return (
    <QuoteContext.Provider value={snapshot.market.quoteTypeHash}>
      <Header key={accountKey} snapshot={snapshot} simulated={simulated} {...preferences} />
      {wallet?.failed ? (
        <section className="market-update" role="alert">
          <span>
            {wallet.failReason ||
              t(
                '钱包连接失败，请检查测试网和钱包地址。',
                'Connection failed. Check the testnet and wallet address.',
              )}
          </span>
          <button onClick={wallet.disconnect}>{t('断开连接', 'Disconnect')}</button>
        </section>
      ) : (
        (cachedAt || refreshFailed) && (
          <section className="market-update">
            <span>
              {cachedAt
                ? t('缓存行情', 'Cached market') +
                  ' · ' +
                  new Date(cachedAt).toLocaleTimeString(undefined, { hour12: false })
                : t('上次行情', 'Previous market data')}{' '}
              ·{' '}
              {refreshingMarket || readStage
                ? t('后台更新中', 'Updating')
                : t('更新失败', 'Refresh failed')}
            </span>
            {refreshingMarket || readStage ? (
              <Steps flow="market" stage={readStage} />
            ) : (
              <button onClick={retryMarket}>{t('重试', 'Retry')}</button>
            )}
          </section>
        )
      )}
      <main className="trade-layout">
        <PairSelector snapshot={snapshot} onChange={onMarketChange} />
        <OrderBook
          book={book}
          tip={snapshot.tip}
          network={network}
          simulated={simulated}
          sourceLabel={simulated ? t('模拟数据', 'Demo data') : network}
          price={parseUnits(draft.price, PRICE_DECIMALS) ?? 0n}
          onPick={pickPrice}
        />
        <SwapForm
          key={accountKey && 'form:' + accountKey}
          snapshot={snapshot}
          draft={draft}
          onChange={setDraft}
          stale={stale}
          refreshingMarket={refreshingMarket}
          unresolved={unresolved}
          prepareOrder={prepareOrder}
          confirmLabel={
            simulated ? t('模拟挂单', 'Place demo order') : t('确认挂单', 'Place order')
          }
          confirmNote={
            simulated
              ? t('仅作模拟，不会签名或广播交易。', 'Demo only. No signing or broadcast.')
              : t('请在钱包中核对并确认交易。', 'Check and confirm the transaction in your wallet.')
          }
          onPlace={async (order, progress) => {
            await placeOrder(order, progress)
            setView('orders')
            setFilter('all')
          }}
        />
        <TradeHistory
          key={accountKey && 'records:' + accountKey}
          snapshot={snapshot}
          filter={filter}
          onFilter={setFilter}
          stale={stale}
          view={view}
          onViewChange={setView}
          onRetry={retryRecords}
          refreshingMarket={refreshingMarket}
          confirmation={confirmation}
          readStage={readStage}
          rounds={rounds}
          simulated={simulated}
          prepareCancel={prepareCancel}
          onCancel={cancelOrder}
        />
      </main>
      {simulated ? (
        <div className="demo-footer between">
          <span>
            {t(
              '模拟交易，数据仅保留在当前页面。链上链接用于演示。',
              'Demo orders stay on this page. Explorer links are examples.',
            )}
          </span>
          <a href="?source=testnet">{t('查看测试网', 'View testnet')}</a>
          <button onClick={() => window.location.reload()}>{t('重置演示', 'Reset demo')}</button>
        </div>
      ) : (
        <div className="demo-footer between">
          <details>
            <summary>
              {snapshot.readOnly
                ? t('测试网只读行情 · 每 15 秒刷新', 'Read-only testnet · updates every 15s')
                : t('CCC 测试网交易 · 每 15 秒刷新', 'CCC testnet trading · updates every 15s')}
            </summary>
            <p>
              Process TYPE_ID · <code>{snapshot.market.processTypeHash}</code>
            </p>
            <p>
              {tokenFor(snapshot.market.quoteTypeHash).symbol} ·{' '}
              <code>{snapshot.market.quoteTypeHash}</code>
            </p>
            <p>
              {t('手续费率', 'Fee')} {snapshot.feePermille}‰ ·{' '}
              {t('超时区块数', 'Timeout in blocks')} {snapshot.market.timeoutBlocks.toString()}
            </p>
          </details>
          <a href="?source=mock">{t('切换到演示', 'Open demo')}</a>
        </div>
      )}
      <CidFooter dark={preferences.dark} />
      {waiting && (
        <WaitDialog
          flow={connecting ? 'wallet' : 'market'}
          stage={
            wallet?.connecting
              ? (wallet.stage ?? 'address')
              : connecting
                ? (readStage ?? 'balance')
                : readStage
          }
          title={
            connecting
              ? t('正在连接钱包', 'Connecting wallet')
              : t('正在更新行情', 'Updating market')
          }
          message={
            wallet?.connecting
              ? wallet.stage === 'deployment'
                ? t('正在验证测试网与 CID 合约…', 'Checking testnet and CID…')
                : t('正在验证钱包地址…', 'Verifying wallet address…')
              : connecting
                ? t('正在同步钱包余额…', 'Syncing wallet balances…')
                : t('正在同步盘口与委托…', 'Syncing the order book…')
          }
        />
      )}
    </QuoteContext.Provider>
  )
}
