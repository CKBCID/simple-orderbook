import { useMarketUnits } from './MarketUnits'
import { useState } from 'react'
import { type Book } from '../domain/market'
import { decimals, formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Icon } from './Icon'
import { CellLadder } from './CellLadder'
import { DepthChart } from './DepthChart'

interface BookProps {
  book: Book
  tip?: bigint
  sourceLabel: string
  simulated?: boolean
  network: string
  price: bigint
  onPick: (price: string) => void
}

function Quotes({ book, tip, onPick }: Pick<BookProps, 'book' | 'tip' | 'onPick'>) {
  const { t } = useLanguage()
  const spread =
    book.spread === null ? '—' : book.spread < 0n ? t('待撮合', 'Pending') : priceText(book.spread)
  const height = tip?.toLocaleString('en-US')
  return (
    <div className="stats" role="group" aria-label={t('市场行情', 'Market summary')}>
      {(['bids', 'asks'] as const).map((side) => {
        const bid = side === 'bids'
        const best = book[side][0]
        return (
          <button
            key={side}
            className="stat"
            data-side={side}
            disabled={!best}
            onClick={() => onPick(priceText(best.price))}
            title={t('填入限价', 'Use as limit price')}
          >
            <small>{bid ? t('最优买价', 'Best bid') : t('最优卖价', 'Best ask')}</small>
            <b id={bid ? 'bid' : 'ask'} className={bid ? 'g' : 'r'}>
              {best ? priceText(best.price) : '—'}
            </b>
          </button>
        )
      })}
      <div className="stat">
        <small>{t('价差', 'Spread')}</small>
        <b id="spread" title={spread}>
          {spread}
        </b>
      </div>
      {(['bids', 'asks'] as const).map((side) => {
        const bid = side === 'bids'
        const size = formatUnits(book[side].at(-1)?.total ?? 0n, decimals.CKB, 0, true)
        return (
          <div key={side} className="stat">
            <small>{bid ? t('买盘深度', 'Bids') : t('卖盘深度', 'Asks')} (CKB)</small>
            <b id={bid ? 'bidVolume' : 'askVolume'} title={size}>
              {size}
            </b>
          </div>
        )
      })}
      <div className="stat">
        <small>{t('区块高度', 'Block')}</small>
        <b title={height && '#' + height}>
          <Icon name="cell" />
          <span id="tip">{height ?? '—'}</span>
        </b>
      </div>
    </div>
  )
}

export function OrderBook({
  book,
  tip,
  sourceLabel,
  simulated,
  network,
  price,
  onPick,
}: BookProps) {
  const { t } = useLanguage()
  const { symbols } = useMarketUnits()
  const [showCells, setShowCells] = useState(false)
  const percent = book.bidPercent
  const count = book.asks.concat(book.bids).reduce((n, level) => n + level.cells.length, 0)
  return (
    <>
      <Quotes book={book} tip={tip} onPick={onPick} />
      <section id="book" aria-label={'CKB / ' + symbols.xUDT + t(' 行情', ' market')}>
        <div className="between book-heading">
          <div className="line book-mode">
            <div className="book-views" role="group" aria-label={t('行情视图', 'Market view')}>
              <button
                id="show-depth"
                aria-label={t('市场深度', 'Market depth')}
                aria-pressed={!showCells}
                aria-controls="graph"
                onClick={() => setShowCells(false)}
              >
                <svg viewBox="0 0 18 16" aria-hidden="true" shapeRendering="crispEdges">
                  <path fill="var(--depth-bid)" d="M0 1h3v4h3v4h2v6H0z" />
                  <path fill="var(--depth-ask)" d="M10 15v-4h2V7h3V3h3v12z" />
                </svg>
                <span>{t('市场深度', 'Market depth')}</span>
                <span className="short-view">{t('深度', 'Depth')}</span>
              </button>
              <button
                id="show-cells"
                aria-label={t('链上盘口', 'Order cells')}
                title={count + t(' 个 Cell', count === 1 ? ' Cell' : ' Cells')}
                aria-pressed={showCells}
                aria-controls="ladder"
                onClick={() => setShowCells(true)}
              >
                <svg viewBox="0 0 18 16" aria-hidden="true" shapeRendering="crispEdges">
                  <path fill="var(--depth-ask)" d="M1 1h3v2H1zM6 1h11v2H6zM1 5h3v2H1zM6 5h7v2H6z" />
                  <path
                    fill="var(--depth-bid)"
                    d="M1 9h3v2H1zM6 9h8v2H6zM1 13h3v2H1zM6 13h11v2H6z"
                  />
                </svg>
                <span>{t('链上盘口', 'Order cells')}</span>
                <span className="short-view">{t('盘口', 'Cells')}</span>
              </button>
            </div>
            <small>{t('全量', 'All levels')}</small>
          </div>
          {showCells ? (
            <div className="cell-count line">
              <Icon name="cell" />
              {count} {t('个 Cell', count === 1 ? 'Cell' : 'Cells')}
            </div>
          ) : (
            percent !== null && (
              <div
                className="book-ratio line"
                title={t('全部买卖挂单的累计数量占比', 'Share of total open volume')}
              >
                <span>
                  {t('买盘', 'Bids')} {percent}%
                </span>
                <i
                  style={{
                    background:
                      'linear-gradient(90deg, var(--buy) ' + percent + '%, var(--sell) 0)',
                  }}
                />
                <span>
                  {t('卖盘', 'Asks')} {100 - percent}%
                </span>
              </div>
            )
          )}
        </div>
        <div id="graph" hidden={showCells}>
          <DepthChart book={book} price={price} onPick={onPick} />
        </div>
        <CellLadder
          book={book}
          visible={showCells}
          network={network}
          simulated={simulated}
          sourceLabel={sourceLabel}
          price={price}
          onPick={onPick}
        />
      </section>
    </>
  )
}
