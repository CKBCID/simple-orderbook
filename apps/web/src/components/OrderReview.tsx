import { type CSSProperties, useState } from 'react'
import type { OrderPreview } from '../adapters/OrderbookAdapter'
import { type OrderRequest, type Snapshot } from '../domain/market'
import { decimals, describe, formatUnits, priceText } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Coin, Icon } from './Icon'

export interface OrderActions {
  confirmLabel: string
  confirmNote: string
  stale: boolean
  prepareOrder: (order: OrderRequest, signal: AbortSignal) => Promise<OrderPreview>
  onPlace: (order: OrderRequest) => Promise<void>
}

export interface Review extends OrderPreview {
  network: string
}

interface ReviewProps extends Omit<OrderActions, 'prepareOrder'> {
  snapshot: Snapshot
  review: Review
  onClose: () => void
}

export function OrderReview({
  snapshot,
  review,
  onClose,
  confirmLabel,
  confirmNote,
  stale,
  onPlace,
}: ReviewProps) {
  const { t } = useLanguage()
  const { request, result, network, debit } = review
  const { account } = snapshot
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
    debit.CKB > account.balances.CKB ||
    debit.xUDT > account.balances.xUDT
  const warning =
    stale || changed
      ? t(
          '交易信息已更新，请返回编辑并重新预览。',
          'Trading details changed. Edit and review again.',
        )
      : failed
        ? t('下单失败，请检查订单后重试。', 'Order failed. Check the order and retry.')
        : ''

  const net = formatUnits(result.net, decimals[result.receive], 2, true)
  const funding = [
    t('Cell 占用', 'Cell capacity') + ' ' + describe(review.occupiedCapacity, 'CKB'),
    t('网络费', 'Network fee') + ' ' + describe(review.networkFee, 'CKB'),
  ].join(' · ')
  const terms = [
    [t('限价', 'Limit'), '1 CKB = ' + priceText(request.price) + ' xUDT'],
    [t('滑点容差', 'Slippage tolerance'), (request.slippageBps / 100).toFixed(2) + '%'],
    [
      t('手续费', 'Fee') + ' (' + (result.feePermille / 10).toFixed(2) + '%)',
      describe(result.fee, result.receive),
    ],
    [t('全额成交最低到账', 'Minimum if filled'), describe(result.minimum, result.receive)],
  ]

  async function submit() {
    if (busy || stale || changed) return
    setBusy(true)
    setFailed(false)
    try {
      await onPlace(request)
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
            <b>
              {formatUnits(result.gross[asset], decimals[asset], asset === 'CKB' ? 0 : 2, true)}
            </b>
            <span className="token row">
              <Coin asset={asset} />
              {asset}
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
            {net} <span>{result.receive}</span>
          </output>
          <p id="confirm-note" title={funding}>
            {t('按限价全部成交估算。', 'Assumes a full fill at the limit. ')}
            {confirmNote}
          </p>
          {!busy && warning && <p role="alert">{warning}</p>}
        </div>
        <button
          type="button"
          className="ticket-cta"
          id="submitOrder"
          title={funding}
          aria-description={funding}
          aria-describedby="confirm-note"
          disabled={busy || stale || changed}
          onClick={submit}
        >
          {busy ? t('提交中…', 'Submitting…') : confirmLabel}
          <i aria-hidden="true" />
        </button>
      </div>
    </>
  )
}
