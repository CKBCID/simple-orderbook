import { useMarketUnits } from './MarketUnits'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { type Book, outPointKey } from '../domain/market'
import { decimals, formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Dialog } from './Dialog'
import { CellIcon, Icon } from './Icon'
import { OrderCards, shortPoint } from './OrderCards'

interface LadderProps {
  book: Book
  visible: boolean
  price: bigint
  onPick: (price: string) => void
  network: string
  simulated?: boolean
  sourceLabel: string
}

type SideProps = Pick<LadderProps, 'visible' | 'price' | 'onPick'> & {
  side: 'asks' | 'bids'
  levels: Book['asks']
  maxDepth: bigint
  inspect: (key: string) => void
}

const quantity = (value: bigint) => formatUnits(value, decimals.CKB, 0, true)

function BookSide({ side, levels, maxDepth, visible, price, onPick, inspect }: SideProps) {
  const { t } = useLanguage()
  const { symbols } = useMarketUnits()
  const sell = side === 'asks'
  const list = useRef<HTMLDivElement>(null)
  const lastPrice = useRef<bigint | null>(null)
  const rows = useMemo(() => {
    // Count outward from the spread before reversing the asks for display.
    let total = 0n
    const entries = levels.flatMap(({ cells }) =>
      cells.map((cell) => {
        total += cell.remaining
        return {
          cell,
          key: outPointKey(cell.outPoint),
          size: quantity(cell.remaining),
          value: priceText(cell.price),
          cumulative: quantity(total),
          share: maxDepth ? Number((total * 10000n) / maxDepth) / 10000 : 0,
        }
      }),
    )
    return sell ? entries.reverse() : entries
  }, [levels, maxDepth, sell])

  useLayoutEffect(() => {
    if (!visible || lastPrice.current === price) return
    lastPrice.current = price
    const pane = list.current!
    const match = pane.querySelector<HTMLElement>('[data-selected]')
    if (!match) return
    // A limit picked on the chart may be outside this pane. Never scroll the page.
    const row = match.getBoundingClientRect()
    const bounds = pane.getBoundingClientRect()
    if (row.top < bounds.top - 1) pane.scrollTop += row.top - bounds.top
    else if (row.bottom > bounds.bottom + 1) pane.scrollTop += row.bottom - bounds.bottom
  }, [price, visible])

  const label = sell ? t('卖', 'Sell') : t('买', 'Buy')
  return (
    <div
      id={side}
      ref={list}
      className="cell-strip"
      role="region"
      aria-label={sell ? t('卖盘', 'Asks') : t('买盘', 'Bids')}
      tabIndex={0}
    >
      {!rows.length && (
        <p className="empty-levels">{sell ? t('暂无卖盘', 'No asks') : t('暂无买盘', 'No bids')}</p>
      )}
      <div className="cell-rows" role="list">
        {rows.map(({ cell, key, size, value, cumulative, share }) => (
          <div
            key={key}
            className="market-cell"
            role="listitem"
            data-side={cell.side}
            data-selected={cell.price === price || undefined}
          >
            <button
              className="level"
              data-price={value}
              aria-current={cell.price === price || undefined}
              title={t('填入限价 ', 'Use limit price ') + value + ' ' + symbols.xUDT}
              aria-label={`${label} ${value} ${symbols.xUDT} · ${size} CKB · ${t('累计', 'Total')} ${cumulative} CKB · ${t('填入限价', 'Set limit')}`}
              onClick={() => onPick(value)}
            >
              <span className="cell-side">
                <CellIcon />
                {label}
              </span>
              <strong>{value}</strong>
              <b title={size}>{size}</b>
              <span className="cell-total" title={cumulative + ' CKB'}>
                {cumulative}
              </span>
              <i
                className="volume-bar"
                aria-hidden="true"
                style={{ transform: `scaleX(${share})` }}
              />
            </button>
            <button
              className="inspect"
              aria-label={t('查看挂单 Cell ', 'Inspect order Cell ') + key}
              title={key}
              onClick={() => inspect(key)}
            >
              {cell.mine && <small>{t('我的', 'Mine')}</small>}
              <code>{shortPoint(cell.outPoint)}</code>
              <Icon name="right" />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

export function CellLadder({
  book,
  visible,
  price,
  onPick,
  network,
  simulated,
  sourceLabel,
}: LadderProps) {
  const { t } = useLanguage()
  const { symbols } = useMarketUnits()
  const [point, setPoint] = useState<string | null>(null)
  const selected =
    point &&
    [...book.asks, ...book.bids]
      .flatMap((level) => level.cells)
      .find((cell) => outPointKey(cell.outPoint) === point)
  const shared = { price, onPick, visible, inspect: setPoint, maxDepth: book.maxDepth }
  const last = book.last === null ? null : priceText(book.last)
  return (
    <div id="ladder" hidden={!visible}>
      <div className="cell-head">
        <span>{t('方向', 'Side')}</span>
        <span>
          {t('价格', 'Price')} ({symbols.xUDT})
        </span>
        <span>{t('数量', 'Size')} (CKB)</span>
        <span className="cell-total">{t('累计', 'Total')} (CKB)</span>
        <span>{t('链上定位', 'Cell OutPoint')}</span>
      </div>
      <div id="market-cells">
        <BookSide {...shared} side="asks" levels={book.asks} />
        <div className="reference-band">
          <button
            className="reference-price"
            data-trend={book.trend}
            disabled={last === null}
            onClick={() => last !== null && onPick(last)}
            title={
              last === null
                ? undefined
                : t('填入限价 ', 'Use limit price ') + last + ' ' + symbols.xUDT
            }
          >
            {t('最新价', 'Last price')}
            <strong>{last ?? '—'}</strong>
            {last && symbols.xUDT}
            {last && book.trend !== 'flat' && <Icon name="upRight" />}
          </button>
        </div>
        <BookSide {...shared} side="bids" levels={book.bids} />
      </div>
      {point && (
        <Dialog
          title={t('挂单 Cell', 'Order Cell')}
          badge={sourceLabel}
          className="level-dialog"
          onClose={() => setPoint(null)}
        >
          {selected ? (
            <OrderCards cells={[selected]} network={network} simulated={simulated} showOwner />
          ) : (
            <p>{t('该委托已不在盘口中。', 'This order is no longer in the book.')}</p>
          )}
        </Dialog>
      )}
    </div>
  )
}
