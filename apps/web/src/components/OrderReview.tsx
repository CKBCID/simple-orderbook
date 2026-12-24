import type { Stage, Report } from '../domain/progress'
import { Steps } from './Steps'
import { useMarketUnits } from './MarketUnits'
import { type CSSProperties, useState } from 'react'
import type { OrderPreview } from '../adapters/OrderbookAdapter'
import { type OrderRequest, type Snapshot } from '../domain/market'
import { formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Coin, Icon } from './Icon'

export interface OrderActions {
  confirmLabel: string
  confirmNote: string
  stale: boolean
  prepareOrder: (
    order: OrderRequest,
    signal: AbortSignal,
    progress?: Report,
  ) => Promise<OrderPreview>
  onPlace: (order: OrderRequest, progress?: Report) => Promise<void>
}

export type Review = { network: string } & (
  | ({ status: 'ready' } & OrderPreview)
  | ({ status: 'loading' | 'error'; occupiedCapacity?: bigint } & Pick<
      OrderPreview,
      'request' | 'result' | 'maxPay'
    >)
)

interface ReviewProps extends Omit<OrderActions, 'prepareOrder'> {
  snapshot: Snapshot
  previewStage?: Stage
  review: Review
  onClose: () => void
  onRetry: () => void
}

export function OrderReview({
  snapshot,
  review,
  previewStage,
  onClose,
  onRetry,
  confirmLabel,
  confirmNote,
  stale,
  onPlace,
}: ReviewProps) {
  const { t } = useLanguage()
  const { symbols, places, describe } = useMarketUnits()
  const { request, result, network } = review
  const ready = review.status === 'ready'
  const loading = review.status === 'loading'
  const preparing = t('交易数据还在准备中，请稍候', 'Transaction details are still being prepared.')
  const { account } = snapshot
  const [submitStage, setSubmitStage] = useState<Stage>('recheck')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const changed =
    snapshot.network !== network ||
    snapshot.market.id !== request.marketId ||
    !account ||
    account.address !== request.address ||
    snapshot.feePermille !== request.feePermille ||
    request.amount > review.maxPay ||
    request.amount > account.maxPay[request.pay] ||
    // Live bids can reuse capacity in xUDT inputs. The SDK verifies all inputs again.
    (ready && !snapshot.walletEnabled && review.debit.CKB > account.balances.CKB) ||
    (ready && review.debit.xUDT > account.balances.xUDT)
  const warning =
    stale || changed
      ? t(
          '交易信息已更新，请返回编辑并重新预览。',
          'Trading details changed. Edit and review again.',
        )
      : failed
        ? t('下单未完成，请返回修改并重新预览。', 'Order not placed. Edit and review again.')
        : ''

  const net = formatUnits(result.net, places[result.receive], 2, true)
  const funding = ready
    ? [
        t('Cell 占用', 'Cell capacity') + ' ' + describe(review.occupiedCapacity, 'CKB'),
        t('网络费', 'Network fee') + ' ' + describe(review.networkFee, 'CKB'),
      ].join(' · ')
    : undefined
  const waiting = loading ? (
    <span className="fee-spinner" role="img" aria-label={t('查询中', 'Loading')} />
  ) : (
    '—'
  )
  const terms: [string, React.ReactNode][] = [
    [t('限价', 'Limit'), '1 CKB = ' + priceText(request.price) + ' ' + symbols.xUDT],
    [t('滑点容差', 'Slippage tolerance'), (request.slippageBps / 100).toFixed(2) + '%'],
    [
      (snapshot.walletEnabled ? t('预计手续费上限', 'Est. fee cap') : t('手续费', 'Fee')) +
        ' (' +
        (result.feePermille / 10).toFixed(2) +
        '%)',
      describe(result.fee, result.receive),
    ],
    ...(snapshot.walletEnabled
      ? ([
          [
            t('Cell 占用', 'Cell capacity'),
            review.occupiedCapacity !== undefined
              ? describe(review.occupiedCapacity, 'CKB')
              : waiting,
          ],
          [t('网络费', 'Network fee'), ready ? describe(review.networkFee, 'CKB') : waiting],
          [
            t('本次锁定及网络费', 'Locked CKB + fee'),
            ready ? describe(review.debit.CKB, 'CKB') : waiting,
          ],
        ] satisfies [string, React.ReactNode][])
      : []),
    [t('全额成交最低到账', 'Minimum if filled'), describe(result.minimum, result.receive)],
  ]

  async function submit() {
    if (!ready || busy || stale || changed || (failed && snapshot.walletEnabled)) return
    setBusy(true)
    setFailed(false)
    try {
      setSubmitStage('recheck')
      await onPlace(request, setSubmitStage)
      onClose()
    } catch {
      setFailed(true)
      setBusy(false)
    }
  }

  return (
    <>
      <div className="review-amounts" data-enter>
        {[result.pay, result.receive].map((asset) => (
          <div className="between" key={asset}>
            <small>{asset === result.pay ? t('卖出', 'Sell') : t('买入', 'Buy')}</small>
            <b>{formatUnits(result.gross[asset], places[asset], asset === 'CKB' ? 0 : 2, true)}</b>
            <span className="token row">
              <Coin asset={asset} />
              {symbols[asset]}
            </span>
          </div>
        ))}
      </div>
      <dl data-enter>
        {terms.map(([label, value]) => (
          <div key={label} className="between">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div
        className="ticket-action"
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !busy) onClose()
        }}
      >
        <div className="review-net" data-enter>
          <div className="between">
            <small>{t('预计净到账', 'Est. net received')}</small>
            <button id="edit" type="button" disabled={busy} onClick={onClose}>
              <Icon name="back" />
              {t('返回修改', 'Edit')}
            </button>
          </div>
          <output id="net" style={{ '--digits': net.length } as CSSProperties}>
            {net} <span>{symbols[result.receive]}</span>
          </output>
          <p id="confirm-note" title={funding}>
            {t('按限价全部成交估算。', 'Assumes a full fill at the limit. ')}
            {snapshot.walletEnabled &&
              t(
                '成交后多余容量归 Process。当前委托 Cell 确认 ' +
                  snapshot.market.timeoutBlocks +
                  ' 个区块后可撤单，另付网络费。',
                'Surplus capacity goes to the Process on fill. Cancel after ' +
                  snapshot.market.timeoutBlocks +
                  ' blocks from the current Cell’s confirmation, plus a network fee. ',
              )}
            {confirmNote}
          </p>
          {busy ? (
            <Steps flow="place" stage={submitStage} />
          ) : (
            loading && !warning && <Steps flow="preview" stage={previewStage} />
          )}
          {!busy && warning && <p role="alert">{warning}</p>}
          {!warning && review.status === 'error' && (
            <p role="alert" className="prepare-error">
              {t('交易数据准备失败。', 'Could not prepare transaction details. ')}
              <button type="button" onClick={onRetry}>
                {t('重试', 'Retry')}
              </button>
            </p>
          )}
        </div>
        <div
          className="confirm-action"
          tabIndex={loading && !warning ? 0 : undefined}
          aria-describedby={loading && !warning ? 'prepare-tip' : undefined}
        >
          <button
            type="button"
            className="ticket-cta"
            id="submitOrder"
            title={funding}
            aria-description={loading ? preparing : funding}
            aria-describedby="confirm-note"
            aria-busy={loading || busy}
            disabled={!ready || busy || stale || changed || (failed && !!snapshot.walletEnabled)}
            onClick={submit}
          >
            {busy ? t('提交中…', 'Submitting…') : confirmLabel}
            <i aria-hidden="true" />
          </button>
          {loading && !warning && (
            <span role="tooltip" id="prepare-tip">
              {preparing}
            </span>
          )}
        </div>
      </div>
    </>
  )
}
