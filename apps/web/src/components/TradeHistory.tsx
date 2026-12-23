import { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import type { CancelPreview } from '../adapters/OrderbookAdapter'
import {
  orderHistory,
  originalBase,
  outPointKey,
  type OrderCell,
  type Snapshot,
  type Trade,
} from '../domain/market'
import { decimals, formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Dialog } from './Dialog'
import { Icon } from './Icon'
import { CellDetails, ChainPoint, TradeDetails } from './OrderCards'
import './orders.css'

export type Direction = 'all' | Trade['side']

export type RecordsView = 'orders' | 'history'

interface HistoryProps {
  view: RecordsView
  onViewChange: (view: RecordsView) => void
  snapshot: Snapshot
  filter: Direction
  onFilter: (direction: Direction) => void
  prepareCancel?: (cell: OrderCell, signal: AbortSignal) => Promise<CancelPreview>
  onCancel?: (preview: CancelPreview) => Promise<void>
  stale?: boolean
  simulated?: boolean
}

const ckb = (value: bigint) => formatUnits(value, decimals.CKB, 0, true)
const compactQuery = '(max-width: 759px)'

function subscribeCompact(update: () => void) {
  const query = window.matchMedia(compactQuery)
  query.addEventListener('change', update)
  return () => query.removeEventListener('change', update)
}

function LedgerTime({ iso }: { iso?: string }) {
  const { t } = useLanguage()
  if (!iso) return <>—</>
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return <>—</>
  const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000)
  const text = local.toISOString().slice(0, 19).replace('T', ' ')
  return (
    <time dateTime={iso} title={text + ' · ' + t('本地时间', 'Local time')}>
      {text}
    </time>
  )
}

function Progress({ history }: { history: Trade['history'] }) {
  const { t } = useLanguage()
  if (!history || history.originalInput <= 0n) {
    return <span title={t('暂无累计成交数据', 'Cumulative fills unavailable')}>—</span>
  }
  const { originalInput, spentInput, payAsset } = history
  const percent = Math.min(100, Math.max(0, Number((spentInput * 10000n) / originalInput) / 100))
  const amount = (value: bigint) => formatUnits(value, decimals[payAsset], 0, true)
  const detail = `${t('累计支付', 'Spent')} ${amount(spentInput)} / ${amount(originalInput)} ${payAsset}`
  return (
    <div
      className="meter"
      role="progressbar"
      aria-label={t('成交进度', 'Filled')}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={detail}
      title={detail}
    >
      <i style={{ width: percent + '%' }} />
    </div>
  )
}

function Side({ side }: { side: Trade['side'] }) {
  const { t } = useLanguage()
  return (
    <span className={'side ' + (side === 'bid' ? 'g' : 'r')}>
      <Icon name="upRight" />
      {side === 'bid' ? t('买入', 'Buy') : t('卖出', 'Sell')}
    </span>
  )
}

function Filter({ filter, onFilter }: Pick<HistoryProps, 'filter' | 'onFilter'>) {
  const { t } = useLanguage()
  const labels = { all: t('全部方向', 'All sides'), bid: t('买入', 'Buy'), ask: t('卖出', 'Sell') }
  const choices = useRef<HTMLDivElement>(null)

  return (
    <>
      <button
        id="filter"
        popoverTarget="directions"
        onClick={(e) => {
          if (CSS.supports('position-try-fallbacks', 'flip-block')) return
          const { bottom, top, right } = e.currentTarget.getBoundingClientRect()
          const menu = choices.current
          if (!menu) return
          const above = bottom + 130 > window.innerHeight && top > 130
          menu.style.top = above ? 'auto' : bottom + 6 + 'px'
          menu.style.bottom = above ? window.innerHeight - top + 6 + 'px' : 'auto'
          menu.style.right = window.innerWidth - right + 'px'
        }}
      >
        {filter === 'all' ? (
          <>
            <span className="filter-all">{labels.all}</span>
            <span className="filter-short">{t('全部', 'All')}</span>
          </>
        ) : (
          labels[filter]
        )}
        <Icon name="down" />
      </button>
      <div
        id="directions"
        ref={choices}
        className="choice"
        popover="auto"
        role="group"
        aria-label={t('方向', 'Side')}
      >
        {(Object.keys(labels) as Direction[]).map((key) => (
          <button
            key={key}
            aria-pressed={key === filter}
            popoverTarget="directions"
            popoverTargetAction="hide"
            onClick={() => onFilter(key)}
          >
            {labels[key]}
            {key === filter && <Icon name="check" />}
          </button>
        ))}
      </div>
    </>
  )
}

interface RowProps {
  item: Trade | OrderCell
  network: string
  simulated?: boolean
  compact: boolean
  requestCancel?: (cell: OrderCell) => void
}

function LedgerRow({ item, network, simulated, compact, requestCancel }: RowProps) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const id = useId()
  const order = 'outPoint' in item
  const history = order ? orderHistory(item) : item.history
  const size = order ? history && originalBase(history) : item.size
  const time = <LedgerTime iso={order ? item.placedAt : item.confirmedAt} />
  const block = (
    <span className="block-number" title={t('区块号', 'Block')}>
      #{(order ? item.confirmationBlock : item.block).toLocaleString('en-US')}
    </span>
  )
  const point = (
    <ChainPoint
      network={network}
      simulated={simulated}
      outPoint={order ? item.outPoint : item.payoutOutPoint}
    />
  )
  const tone = item.side === 'bid' ? 'is-bid' : 'is-ask'
  const toggle = () => setOpen((expanded) => !expanded)
  const direction = item.side === 'bid' ? t('买入', 'Buy') : t('卖出', 'Sell')
  return (
    <>
      <tr
        className={'ledger-row ' + tone}
        data-side={item.side}
        onClick={(event) => {
          if (
            !(event.target as Element).closest('button, a, input') &&
            !window.getSelection()?.toString()
          )
            toggle()
        }}
      >
        <td className="entry-side">
          <button
            className="show-more"
            aria-label={direction + ' · ' + t('详情', 'Details')}
            aria-expanded={open}
            aria-controls={id}
            onClick={toggle}
          >
            <Side side={item.side} />
            <Icon name="down" className="chevron" />
          </button>
        </td>
        {!compact && <td className="entry-time">{time}</td>}
        <td className="entry-price">{priceText(item.price)}</td>
        <td className="entry-size">{size === undefined ? '—' : ckb(size)}</td>
        {(!compact || !order) && (
          <td className="entry-left">
            {order ? ckb(item.remaining) : formatUnits(item.quote, decimals.xUDT, 2, true)}
            {compact && <Progress history={history} />}
          </td>
        )}
        {(!compact || order) && (
          <td className="entry-state">
            <Progress history={history} />
          </td>
        )}
        {!compact && <td className="entry-block">{block}</td>}
        {!compact && <td className="entry-cell">{point}</td>}
        <td className="entry-action">
          {order ? (
            <button
              className="cancel"
              disabled={!requestCancel || !item.cancelRoute}
              onClick={() => requestCancel?.(item)}
            >
              {t('撤单', 'Cancel')}
            </button>
          ) : (
            <span className="paid">
              <Icon name="check" />
              {t('已结算', 'Settled')}
            </span>
          )}
        </td>
      </tr>
      {compact && (
        <tr className={'entry-meta ' + tone} onClick={toggle}>
          <td colSpan={5}>
            <div className="record-meta">
              {time}
              <span>
                <Icon name="cell" />
                {block}
              </span>
            </div>
          </td>
        </tr>
      )}
      <tr className={'more-row ' + tone} id={id} hidden={!open}>
        <td colSpan={compact ? 5 : 9}>
          {open &&
            (order ? (
              <CellDetails
                context="ledger"
                compact={compact}
                cell={item}
                network={network}
                simulated={simulated}
              />
            ) : (
              <TradeDetails trade={item} network={network} simulated={simulated} />
            ))}
        </td>
      </tr>
    </>
  )
}

interface CancelProps extends Required<Pick<HistoryProps, 'prepareCancel' | 'onCancel'>> {
  cell: OrderCell
  address: string
  marketId: string
  network: string
  simulated?: boolean
  stale?: boolean
  onClose: () => void
}

function CancelOrder({
  cell,
  address,
  marketId,
  network,
  simulated,
  stale,
  prepareCancel,
  onCancel,
  onClose,
}: CancelProps) {
  const { t } = useLanguage()
  const [preview, setPreview] = useState<CancelPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(false)
  const history = orderHistory(cell)
  const pay = cell.side === 'bid' ? 'xUDT' : 'CKB'

  useEffect(() => {
    setPreview(null)
    if (stale) return
    const controller = new AbortController()
    const { signal } = controller
    prepareCancel(cell, signal).then(
      (next) => {
        if (signal.aborted) return
        const { request } = next
        if (
          request.address !== address ||
          request.marketId !== marketId ||
          outPointKey(request.outPoint) !== outPointKey(cell.outPoint) ||
          (request.route && request.route !== next.route) ||
          next.route !== cell.cancelRoute
        ) {
          setError(true)
          return
        }
        setPreview(next)
      },
      () => {
        if (!signal.aborted) setError(true)
      },
    )
    return () => controller.abort()
  }, [address, marketId, cell, prepareCancel, stale])

  const refundTitle = preview
    ? [
        t('预计退回', 'Est. refund') + ' ' + ckb(preview.refund.CKB) + ' CKB',
        ...(preview.refund.xUDT
          ? [formatUnits(preview.refund.xUDT, decimals.xUDT, 0, true) + ' xUDT']
          : []),
        (preview.route === 'timeout_burn'
          ? t('另付网络费', 'Additional network fee')
          : t('已扣网络费', 'Network fee deducted')) +
          ' ' +
          ckb(preview.networkFee) +
          ' CKB',
      ].join(' · ')
    : undefined
  const disabled = busy || stale || error || !preview

  async function confirm() {
    if (disabled) return
    setBusy(true)
    try {
      await onCancel(preview)
      onClose()
    } catch {
      setError(true)
      setBusy(false)
    }
  }
  return (
    <Dialog
      className="cancel-dialog"
      title={t('确认撤单', 'Cancel order')}
      badge={simulated ? t('模拟', 'Demo') : undefined}
      busy={busy}
      onClose={onClose}
    >
      <div className="between">
        <LedgerTime iso={cell.placedAt} />
        <Side side={cell.side} />
      </div>
      <dl>
        <div>
          <dt>{t('限价', 'Limit')}</dt>
          <dd>{priceText(cell.price)} xUDT</dd>
        </div>
        <div>
          <dt>{t('委托量', 'Order size')}</dt>
          <dd>{history ? ckb(originalBase(history)) + ' CKB' : '—'}</dd>
        </div>
        <div>
          <dt>{t('已成交', 'Filled')}</dt>
          <dd>{history ? ckb(history.filledBase) + ' CKB' : '—'}</dd>
        </div>
        <div>
          <dt>{t('链上定位', 'Cell OutPoint')}</dt>
          <dd>
            <ChainPoint network={network} simulated={simulated} outPoint={cell.outPoint} />
          </dd>
        </div>
        <div className="cancel-amount">
          <dt>{t('本次撤单', 'Cancel size')}</dt>
          <dd title={refundTitle}>
            {formatUnits(cell.amount, decimals[pay], 0, true)} {pay}
          </dd>
        </div>
      </dl>
      {cell.residualSeq > 0n && (
        <small>{t('已成交部分不受影响', 'Previous fills are unaffected.')}</small>
      )}
      {stale && (
        <p role="status">{t('请刷新行情后再撤单', 'Refresh the market before cancelling.')}</p>
      )}
      {error && (
        <p role="alert">
          {t('请刷新行情并核对委托状态。', 'Refresh the market and check the order status.')}
        </p>
      )}
      <div className="cancel-actions">
        <button disabled={busy} id="keep" onClick={onClose}>
          {t('保留委托', 'Keep order')}
        </button>
        <button
          disabled={disabled}
          id="confirmCancel"
          aria-description={refundTitle}
          onClick={confirm}
        >
          {busy ? t('撤单中…', 'Cancelling…') : t('确认撤单', 'Confirm cancel')}
        </button>
      </div>
    </Dialog>
  )
}

function ColumnHeaders({ done, compact }: { done: boolean; compact: boolean }) {
  const { t } = useLanguage()
  return (
    <tr id="columns">
      <th scope="col" className="entry-side">
        {t('方向', 'Side')}
      </th>
      {!compact && (
        <th scope="col" className="entry-time">
          {done ? t('成交时间', 'Trade time') : t('委托时间', 'Order time')}
        </th>
      )}
      <th scope="col" className="entry-price">
        {done ? t('成交价', 'Price') : t('限价', 'Limit')} <small>(xUDT)</small>
      </th>
      <th scope="col" className="entry-size">
        {t(done ? '数量' : '委托量', 'Size')} <small>(CKB)</small>
      </th>
      {(!compact || done) && (
        <th scope="col" className="entry-left">
          {done ? t('成交额', 'Total') : t('可撤量', 'Open')}{' '}
          <small>({done ? 'xUDT' : 'CKB'})</small>
        </th>
      )}
      {(!compact || !done) && (
        <th scope="col" className="entry-state">
          {t('成交进度', 'Filled')}
        </th>
      )}
      {!compact && (
        <th scope="col" className="entry-block">
          {t('区块号', 'Block')}
        </th>
      )}
      {!compact && (
        <th scope="col" className="entry-cell">
          {t('链上定位', 'Cell OutPoint')}
        </th>
      )}
      <th scope="col" className="entry-action">
        {done ? t('状态', 'Status') : t('操作', 'Action')}
      </th>
    </tr>
  )
}

function TabIcon({ history }: { history: boolean }) {
  return (
    <svg className="tab-icon" viewBox="0 0 12 12" aria-hidden="true" shapeRendering="crispEdges">
      {history ? (
        <>
          <path fill="currentColor" d="M3 0h6v1h2v2h1v6h-1v2H9v1H3v-1H1V9H0V3h1V1h2z" />
          <path fill="var(--icon-fill)" d="M3 1h6v1h1v1h1v6h-1v1H9v1H3v-1H2V9H1V3h1V2h1z" />
          <path fill="currentColor" d="M5 6h3v1H5z" />
          <path className="clock-hand" fill="currentColor" d="M5 3h1v4H5z" />
        </>
      ) : (
        <>
          <path fill="currentColor" d="M5 5h1v5h2v1H3v-1h2z" />
          <g className="sprout-leaves">
            <path fill="currentColor" d="M6 6V2h1V1h5v3h-1v1h-1v1zM6 7H2V6H1V5H0V3h4v1h1v1h1z" />
            <path fill="var(--icon-fill)" d="M7 3h1V2h3v1h-1v1H9v1H7zM1 4h3v1h1v1H3V5H1z" />
          </g>
        </>
      )}
    </svg>
  )
}

export function TradeHistory({
  snapshot: { account, network, market },
  filter,
  onFilter,
  prepareCancel,
  onCancel,
  stale,
  simulated,
  view: active,
  onViewChange,
}: HistoryProps) {
  const { t } = useLanguage()
  const done = active === 'history'
  const [cancelKey, setCancelKey] = useState<string | null>(null)
  const compact = useSyncExternalStore(
    subscribeCompact,
    () => window.matchMedia(compactQuery).matches,
    () => false,
  )
  const rows =
    (done ? account?.trades : account?.orders)?.filter(
      (row) => filter === 'all' || row.side === filter,
    ) ?? []
  const cancelId = (cell: OrderCell) =>
    [market.id, account?.address, outPointKey(cell.outPoint), cell.cancelRoute].join(':')
  const target = cancelKey && account?.orders.find((cell) => cancelId(cell) === cancelKey)
  const requestCancel =
    !prepareCancel || !onCancel || stale
      ? undefined
      : (cell: OrderCell) => setCancelKey(cancelId(cell))

  function emptyMessage() {
    if (!account)
      return t(
        '钱包未连接，连接后可查看成交记录和当前委托。',
        'Connect a wallet to see your orders and trades.',
      )
    if (!done) return t('暂无委托', 'No open orders')
    if (account.historyStatus === 'loading') return t('正在同步成交记录…', 'Syncing trades…')
    if (account.historyStatus === 'error') return t('成交记录加载失败', 'Trade history unavailable')
    return t('暂无成交记录', 'No trades')
  }

  const heading = t('我的委托及成交记录', 'My orders and trades')
  return (
    <section id="records" aria-label={heading}>
      <div className="tabs">
        <nav
          role="tablist"
          aria-label={heading}
          onKeyDown={(e) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
            e.preventDefault()
            const history = e.key === 'End' || (e.key !== 'Home' && !done)
            onViewChange(history ? 'history' : 'orders')
            document.getElementById(history ? 'history' : 'orders')?.focus()
          }}
        >
          <button
            id="orders"
            role="tab"
            aria-controls="ledger-panel"
            aria-selected={!done}
            tabIndex={done ? -1 : 0}
            onClick={() => onViewChange('orders')}
          >
            <TabIcon history={false} />
            {t('我的委托', 'Open orders') + (account ? ' (' + account.orders.length + ')' : '')}
          </button>
          <button
            id="history"
            role="tab"
            aria-controls="ledger-panel"
            aria-selected={done}
            tabIndex={done ? 0 : -1}
            onClick={() => onViewChange('history')}
          >
            <TabIcon history />
            {t('成交记录', 'Trade history')}
          </button>
        </nav>
        {account && <Filter filter={filter} onFilter={onFilter} />}
      </div>
      <div id="ledger-panel" role="tabpanel" aria-labelledby={active}>
        {account && (
          <table id="ledger" aria-labelledby={active}>
            <thead>
              <ColumnHeaders done={done} compact={compact} />
            </thead>
            <tbody id="entries">
              {rows.map((item) => (
                <LedgerRow
                  key={
                    'outPoint' in item
                      ? outPointKey(item.outPoint)
                      : `trade:${outPointKey(item.orderOutPoint)}:${item.payoutOutPoint.txHash}:${item.fillIndex}`
                  }
                  item={item}
                  network={network}
                  simulated={simulated}
                  compact={compact}
                  requestCancel={requestCancel}
                />
              ))}
            </tbody>
          </table>
        )}
        {!rows.length && (
          <div id="empty" role="status">
            {emptyMessage()}
          </div>
        )}
      </div>
      {target && account && prepareCancel && onCancel && (
        <CancelOrder
          key={cancelKey}
          cell={target}
          address={account.address}
          marketId={market.id}
          network={network}
          simulated={simulated}
          stale={stale}
          onClose={() => setCancelKey(null)}
          prepareCancel={prepareCancel}
          onCancel={onCancel}
        />
      )}
    </section>
  )
}
