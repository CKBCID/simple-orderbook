import { useMarketUnits } from './MarketUnits'
import { useId, useMemo, useRef, useState, type PointerEvent } from 'react'
import type { Book } from '../domain/market'
import { decimals, formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { depthGeometry, type LevelSelection } from './depth'
import './depth.css'

interface Props {
  book: Book
  price: bigint
  onPick: (value: string) => void
}

const quantity = (value: bigint) => formatUnits(value, decimals.CKB, 0, true)

export function DepthChart({ book, price, onPick }: Props) {
  const { t } = useLanguage()
  const { symbols } = useMarketUnits()
  const id = useId()
  const drag = useRef<number | null>(null)
  const [cursor, setCursor] = useState<LevelSelection | null>(null)
  const chart = useMemo(() => depthGeometry(book), [book])
  const lastLabel = t('最新价', 'Last price')
  if (!chart) {
    return (
      <div className="empty-levels">
        {t('暂无挂单深度', 'No depth available')}
        {book.last !== null && (
          <p>
            {lastLabel} {priceText(book.last)} {symbols.xUDT}
          </p>
        )}
      </div>
    )
  }
  const { points, last } = chart
  const active = cursor && points.find((p) => p.side === cursor.side && p.price === cursor.price)
  const pointAt = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = (100 * (event.clientX - bounds.left)) / bounds.width
    return points.find((point) => x <= point.right) ?? points[points.length - 1]
  }

  return (
    <div className="depth">
      <div className="depth-caption">{t('累计数量 (CKB)', 'Cumulative size (CKB)')}</div>
      <div
        className="depth-plot"
        role="group"
        aria-label={t(
          '买卖深度，点击或拖动选择限价',
          'Market depth. Click or drag to set the limit price.',
        )}
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0) return
          drag.current = event.pointerId
          event.currentTarget.setPointerCapture(event.pointerId)
          setCursor(pointAt(event))
        }}
        onPointerMove={(event) => {
          if (
            event.isPrimary &&
            (event.pointerType === 'mouse' || drag.current === event.pointerId)
          )
            setCursor(pointAt(event))
        }}
        onPointerUp={(event) => {
          if (drag.current !== event.pointerId) return
          drag.current = null
          onPick(priceText(pointAt(event).price))
          setCursor(null)
        }}
        onLostPointerCapture={() => {
          drag.current = null
          setCursor(null)
        }}
        onPointerLeave={() => {
          if (drag.current === null) setCursor(null)
        }}
      >
        {chart.volumes.map((tick) => (
          <div
            key={tick.value}
            className="depth-grid"
            style={{ top: tick.y + '%' }}
            aria-hidden="true"
          >
            <span title={quantity(tick.value)}>{quantity(tick.value)}</span>
          </div>
        ))}
        {chart.prices.map((tick) => (
          <div
            key={tick.value}
            className="depth-price"
            data-long={priceText(tick.value).length > 6 || undefined}
            style={{ left: tick.x + '%' }}
            aria-hidden="true"
          >
            <span>{priceText(tick.value)}</span>
          </div>
        ))}
        <svg aria-hidden="true" viewBox="0 0 100 100" preserveAspectRatio="none">
          {(['bids', 'asks'] as const).map(
            (side) =>
              chart[side].line && (
                <g key={side} data-side={side}>
                  <defs>
                    <linearGradient id={id + side} x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="var(--area)" stopOpacity=".54" />
                      <stop offset="100%" stopColor="var(--area)" stopOpacity=".075" />
                    </linearGradient>
                  </defs>
                  <path d={chart[side].area} fill={'url(#' + id + side + ')'} />
                  <path
                    d={chart[side].line}
                    fill="none"
                    stroke="currentColor"
                    strokeLinejoin="miter"
                    strokeLinecap="butt"
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              ),
          )}
        </svg>
        {last && (
          <>
            <div className="last-line" style={{ left: last.x + '%' }} aria-hidden="true" />
            <div
              className="price-tag last-price"
              data-price={priceText(last.price)}
              style={{ left: 'clamp(var(--half), ' + last.x + '%, 100% - var(--half))' }}
            >
              <span>{lastLabel}</span>
              <b>{priceText(last.price)}</b>
              <span>{symbols.xUDT}</span>
            </div>
          </>
        )}
        {active && (
          <>
            <div
              className="depth-cursor"
              data-side={active.side}
              style={{ left: active.x + '%' }}
              aria-hidden="true"
            >
              <i style={{ top: active.y + '%' }} />
            </div>
            <div
              className="price-tag limit-price"
              aria-hidden="true"
              style={{
                top: last ? '76%' : active.y > 56 ? '35%' : '75%',
                left: 'clamp(var(--half), ' + active.x + '%, 100% - var(--half))',
              }}
            >
              {t('限价', 'Limit')} {priceText(active.price)}
              <small>
                {t('累计', 'Total')} {quantity(active.total)} CKB · {active.cells.length}{' '}
                {t('个 Cell', active.cells.length === 1 ? 'Cell' : 'Cells')}
              </small>
            </div>
          </>
        )}
        {points.map((point) => (
          <button
            key={point.side + point.price}
            type="button"
            className="depth-point"
            data-side={point.side}
            data-price={priceText(point.price)}
            style={{ left: point.left + '%', width: point.right - point.left + '%' }}
            aria-label={
              (point.side === 'bids' ? t('买盘 ', 'Bids ') : t('卖盘 ', 'Asks ')) +
              priceText(point.price) +
              ' ' +
              symbols.xUDT +
              t('，累计 ', ', total ') +
              quantity(point.total) +
              t(' CKB，填入限价', ' CKB, set limit price')
            }
            aria-current={point.price === price || undefined}
            onFocus={() => setCursor(point)}
            onBlur={() => setCursor(null)}
            onClick={(event) => {
              if (event.detail === 0) onPick(priceText(point.price))
            }}
          />
        ))}
      </div>
    </div>
  )
}
