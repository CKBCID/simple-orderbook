import { useEffect, useState } from 'react'
import type {
  CancelPreview,
  OrderbookAdapter,
  OrderPreview,
  TxStatus,
} from './adapters/OrderbookAdapter'
import { bestPrice, type OrderCell, type OrderRequest, type Snapshot } from './domain/market'
import { type Draft, decimals, formatUnits, parseUnits, PRICE_DECIMALS } from './domain/quote'
import { useOrderbook } from './hooks/useOrderbook'
import { Header, PairSelector } from './components/Header'
import { LanguageContext, useLanguage, type Language } from './i18n'
import { CidFooter } from './components/CidFooter'
import { OrderBook } from './components/OrderBook'
import { SwapForm } from './components/SwapForm'
import { TradeHistory, type Direction, type RecordsView } from './components/TradeHistory'

function preference(name: string) {
  try {
    return localStorage.getItem('orderbook.' + name)
  } catch {
    return null
  }
}

export function App({ adapter }: { adapter: OrderbookAdapter }) {
  const [language, setLanguage] = useState<Language>(() =>
    preference('language') === 'en' ? 'en' : 'zh-CN',
  )
  const [dark, setDark] = useState(() => preference('theme') === 'dark')
  useEffect(() => {
    document.documentElement.lang = language
    document.documentElement.classList.toggle('light', !dark)
    document.title = 'Orderbook · CKB / xUDT ' + (language === 'en' ? 'Limit swap' : '限价兑换')
    document
      .querySelector('meta[name="theme-color"]')
      ?.setAttribute('content', dark ? '#0e201b' : '#dff0d8')
    try {
      localStorage.setItem('orderbook.language', language)
      localStorage.setItem('orderbook.theme', dark ? 'dark' : 'light')
    } catch {
      // Preferences can still change for this session in a storage-restricted browser.
    }
  }, [dark, language])

  return (
    <LanguageContext.Provider value={language}>
      <Market adapter={adapter} dark={dark} setDark={setDark} setLanguage={setLanguage} />
    </LanguageContext.Provider>
  )
}

interface Preferences {
  dark: boolean
  setDark: (dark: boolean) => void
  setLanguage: (language: Language) => void
}

function Market({ adapter, ...preferences }: Preferences & { adapter: OrderbookAdapter }) {
  const { t } = useLanguage()
  const {
    snapshot,
    failed,
    txStatus,
    refresh,
    prepareOrder,
    placeOrder,
    prepareCancel,
    cancelOrder,
  } = useOrderbook(adapter)
  const unresolved = txStatus === 'pending' || txStatus === 'unknown'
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
      {(failed || unresolved || txStatus === 'rejected') && (
        <div className="status stale" role="alert">
          {unresolved
            ? t('交易确认中，请勿重复提交。', 'Awaiting confirmation. Do not resubmit. ')
            : txStatus === 'rejected'
              ? t('交易已被拒绝。', 'Transaction rejected. ')
              : t(
                  '数据更新失败，当前显示上次行情。',
                  'Update failed. Showing previous market data. ',
                )}
          <button onClick={refresh}>{t('刷新', 'Refresh')}</button>
        </div>
      )}
      <TradingApp
        key={snapshot.market.id}
        snapshot={snapshot}
        simulated={adapter.mode === 'mock'}
        exampleSize={adapter.exampleSize}
        prepareOrder={prepareOrder}
        placeOrder={placeOrder}
        prepareCancel={prepareCancel}
        cancelOrder={cancelOrder}
        txStatus={txStatus}
        {...preferences}
        stale={failed || unresolved}
      />
    </>
  )
}

interface TradingAppProps extends Preferences {
  prepareCancel?: (cell: OrderCell, signal: AbortSignal) => Promise<CancelPreview>
  cancelOrder?: (preview: CancelPreview) => Promise<void>
  snapshot: Snapshot
  simulated: boolean
  exampleSize?: bigint
  txStatus?: TxStatus
  prepareOrder: (request: OrderRequest, signal: AbortSignal) => Promise<OrderPreview>
  placeOrder: (request: OrderRequest) => Promise<void>
  stale: boolean
}

export function TradingApp({
  snapshot,
  simulated,
  exampleSize,
  txStatus,
  prepareOrder,
  placeOrder,
  prepareCancel,
  cancelOrder,
  stale,
  ...preferences
}: TradingAppProps) {
  const { book, network } = snapshot
  const { t } = useLanguage()
  const [submitted, setSubmitted] = useState(false)
  const [view, setView] = useState<RecordsView>('orders')
  const [filter, setFilter] = useState<Direction>('all')
  const [draft, setDraft] = useState<Draft>(() => ({
    pay: 'xUDT',
    price: bestPrice(book, 'xUDT'),
    input: { asset: 'CKB', value: exampleSize ? formatUnits(exampleSize, decimals.CKB) : '' },
    slippageBps: 50,
  }))

  useEffect(() => {
    if (!submitted) return
    const hide = window.setTimeout(() => setSubmitted(false), 4500)
    return () => window.clearTimeout(hide)
  }, [submitted])

  function edit(next: Draft) {
    setSubmitted(false)
    setDraft(next)
  }

  function pickPrice(price: string) {
    edit({ ...draft, price })
  }

  return (
    <>
      <Header snapshot={snapshot} simulated={simulated} {...preferences} />
      <main className="trade-layout">
        <PairSelector network={network} />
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
          snapshot={snapshot}
          draft={draft}
          onChange={edit}
          stale={stale}
          prepareOrder={prepareOrder}
          submitted={submitted && txStatus === 'committed'}
          confirmLabel={
            simulated ? t('模拟挂单', 'Place demo order') : t('确认挂单', 'Place order')
          }
          confirmNote={
            simulated
              ? t('仅作模拟，不会签名或广播交易。', 'Demo only. No signing or broadcast.')
              : t('请在钱包中核对并确认交易。', 'Check and confirm the transaction in your wallet.')
          }
          onPlace={async (order) => {
            await placeOrder(order)
            setView('orders')
            setFilter('all')
            setSubmitted(true)
          }}
        />
        <TradeHistory
          snapshot={snapshot}
          filter={filter}
          onFilter={setFilter}
          stale={stale}
          view={view}
          onViewChange={setView}
          simulated={simulated}
          prepareCancel={prepareCancel}
          onCancel={
            cancelOrder &&
            (async (preview) => {
              await cancelOrder(preview)
              setSubmitted(false)
            })
          }
        />
      </main>
      {simulated && (
        <div className="demo-footer between">
          <span>
            {t(
              '模拟交易，数据仅保留在当前页面。链上链接用于演示。',
              'Demo orders stay on this page. Explorer links are examples.',
            )}
          </span>
          <button onClick={() => window.location.reload()}>{t('重置演示', 'Reset demo')}</button>
        </div>
      )}
      <CidFooter dark={preferences.dark} />
    </>
  )
}
