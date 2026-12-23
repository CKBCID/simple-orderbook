import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react'
import { bestPrice, orderRequest, type Snapshot } from '../domain/market'
import { type Asset, type Draft, decimals, estimate, formatUnits } from '../domain/quote'
import { useLanguage } from '../i18n'
import { Coin } from './Icon'
import { GardenScene } from './GardenScene'
import { OrderReview, type OrderActions, type Review } from './OrderReview'
import { SlippageControl } from './SlippageControl'
import { turnTicket } from './ticketMotion'
import './ticket.css'

interface SwapProps extends OrderActions {
  snapshot: Snapshot
  draft: Draft
  onChange: (draft: Draft) => void
  submitted: boolean
}

type Ticket = Review & { phase: 'opening' | 'review' | 'closing' }

const errors: Record<string, string> = {
  请检查金额和限价: 'Check amount and price',
  金额不足以兑换最小单位: 'Amount below the minimum unit',
  可用余额不足: 'Insufficient balance',
  金额超出可计算范围: 'Amount exceeds the supported range',
}

export function SwapForm({
  snapshot,
  draft,
  onChange,
  submitted,
  prepareOrder,
  ...actions
}: SwapProps) {
  const { t } = useLanguage()
  const { account, feePermille, book } = snapshot
  const maxPay = account?.maxPay ?? null
  const { pay, price, slippageBps } = draft
  const best = bestPrice(book, pay)
  const [ticket, setTicket] = useState<Ticket | null>(null)
  const [preflight, setPreflight] = useState<'idle' | 'pending' | 'failed'>('idle')
  const pending = useRef<AbortController | null>(null)
  const front = useRef<HTMLFormElement>(null)
  const receipt = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<HTMLButtonElement | null>(null)
  const phase = ticket?.phase
  const previewing = phase === 'opening' || phase === 'review'
  const result = estimate(draft, maxPay, feePermille)
  const { receive, fields, error } = result
  const blocked = actions.stale
    ? t('请先更新行情', 'Refresh market first')
    : !account
      ? t('钱包未连接', 'Connect wallet first')
      : t(error, errors[error] ?? error)
  const balance = maxPay?.[pay] ?? 0n
  // Only the visual slider uses a number. Its scale is basis points, including 100%.
  const allocated = balance > 0n ? (result.gross[pay] * 10000n + balance / 2n) / balance : 0n
  const percent = Number(allocated > 10000n ? 10000n : allocated) / 100

  // Ignore late responses after an edit, account change or funding change.
  // Unrelated market ticks can arrive while an order is being prepared.
  useLayoutEffect(() => {
    setPreflight('idle')
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [
    draft,
    snapshot.network,
    snapshot.market.id,
    account?.address,
    account?.balances.CKB,
    account?.balances.xUDT,
    balance,
    feePermille,
    actions.stale,
  ])

  async function preview() {
    if (blocked || ticket || pending.current) return
    const controller = new AbortController()
    pending.current = controller
    setPreflight('pending')
    try {
      const request = orderRequest(snapshot, result, slippageBps)
      const prepared = await prepareOrder(request, controller.signal)
      if (controller.signal.aborted) return
      if (prepared.result.error) throw new Error(prepared.result.error)
      setPreflight('idle')
      setTicket({ ...prepared, network: snapshot.network, phase: 'opening' })
    } catch {
      if (!controller.signal.aborted) setPreflight('failed')
    } finally {
      if (pending.current === controller) pending.current = null
    }
  }

  useLayoutEffect(() => {
    if (!phase || phase === 'review') {
      // Wait until React has removed inert from the newly visible controls.
      if (document.activeElement === document.body) {
        pendingFocus.current?.focus({ preventScroll: true })
      }
      pendingFocus.current = null
      return
    }
    const closing = phase === 'closing'
    return turnTicket(front.current!, receipt.current!, closing, () => {
      pendingFocus.current = closing
        ? front.current!.querySelector('#preview')
        : receipt.current!.querySelector('#edit')
      setTicket((current) => (!current || closing ? null : { ...current, phase: 'review' }))
    })
  }, [phase])

  function allocate(part: number) {
    const amount = (balance * BigInt(Math.round(part * 100))) / 10000n
    onChange({ ...draft, input: { asset: pay, value: formatUnits(amount, decimals[pay]) } })
  }

  function reverse() {
    onChange({
      ...draft,
      pay: receive,
      price: !price || price === best ? bestPrice(book, receive) : price,
      input: { asset: 'CKB', value: fields.CKB },
    })
  }

  function amount(asset: Asset) {
    const selling = asset === pay
    const id = selling ? 'pay' : 'get'
    const value = fields[asset]
    return (
      <div className="amount-box">
        <div className="between">
          <label htmlFor={id}>{selling ? t('卖出', 'Sell') : t('买入', 'Buy')}</label>
          <small>
            {selling ? t('可用', 'Available') : t('余额', 'Balance')}{' '}
            {account
              ? formatUnits(selling ? balance : account.balances[asset], decimals[asset], 0, true)
              : '—'}
            {selling && account && (
              <button type="button" id="max" disabled={!balance} onClick={() => allocate(100)}>
                {t('最大', 'Max')}
              </button>
            )}
          </small>
        </div>
        <div className="between amount-line">
          <input
            id={id}
            inputMode="decimal"
            autoComplete="off"
            value={value}
            title={value}
            aria-label={(selling ? t('卖出', 'Sell') : t('买入', 'Buy')) + ' ' + asset}
            placeholder="0"
            style={{ '--digits': Math.max(value.length, 1) } as CSSProperties}
            onChange={(event) =>
              onChange({ ...draft, input: { asset, value: event.target.value } })
            }
          />
          <span className="token row">
            <Coin asset={asset} />
            {asset}
          </span>
        </div>
      </div>
    )
  }

  return (
    <section id="swap" aria-labelledby="swap-title" data-face={phase}>
      <div className="ticket-case">
        <div className="garden-sky" data-playing={previewing}>
          <GardenScene dusk={previewing} />
          <h2 id="swap-title">
            {previewing ? t('兑换预览', 'Review swap') : t('限价兑换', 'Limit swap')}
          </h2>
        </div>
        <form
          id="front"
          ref={front}
          inert={!!ticket}
          onSubmit={(event) => {
            event.preventDefault()
            void preview()
          }}
        >
          <div className="amounts">
            {amount(pay)}
            <div id="flip">
              <button
                type="button"
                aria-label={t('切换买卖方向', 'Switch direction')}
                onClick={reverse}
              >
                <svg viewBox="0 0 18 18" aria-hidden="true" className="pixel-icon">
                  <path
                    fill="currentColor"
                    stroke="none"
                    d="M10 1h2v2h2v2h2v2h-2v2h-2V7H2V5h10V3h-2ZM8 17H6v-2H4v-2H2v-2h2V9h2v2h10v2H6v2h2Z"
                  />
                </svg>
              </button>
            </div>
            {amount(receive)}
            <div className="allocation">
              <input
                type="range"
                id="slider"
                min="0"
                max="100"
                step="0.01"
                disabled={!balance}
                aria-label={t('使用可用余额', 'Use available balance')}
                aria-valuetext={percent + '%'}
                value={percent}
                style={{ '--pct': percent + '%' } as CSSProperties}
                onChange={(event) => allocate(event.target.valueAsNumber)}
              />
              <div className="between" id="marks">
                {[0, 25, 50, 75, 100].map((part) => (
                  <button
                    key={part}
                    type="button"
                    disabled={!balance}
                    aria-pressed={percent === part}
                    onClick={() => allocate(part)}
                  >
                    {part}%
                  </button>
                ))}
              </div>
            </div>
          </div>
          <div className="ticket-action">
            <div className="between">
              <label htmlFor="price">{t('限价', 'Limit')}</label>
              <SlippageControl
                value={slippageBps}
                onChange={(bps) => onChange({ ...draft, slippageBps: bps })}
              />
            </div>
            <div className="limit-field row">
              <span>1 CKB =</span>
              <input
                id="price"
                inputMode="decimal"
                autoComplete="off"
                value={price}
                title={price}
                placeholder="0.0000"
                onChange={(event) => onChange({ ...draft, price: event.target.value })}
              />
              <span>xUDT</span>
              <button
                type="button"
                id="best"
                title={
                  pay === 'xUDT'
                    ? t('使用最优卖价', 'Use best ask')
                    : t('使用最优买价', 'Use best bid')
                }
                disabled={!best}
                onClick={() => onChange({ ...draft, price: best })}
              >
                {t('最优价', 'Best')}
              </button>
            </div>
            <button
              id="preview"
              className="ticket-cta"
              type="submit"
              disabled={!!blocked || preflight === 'pending'}
              aria-busy={preflight === 'pending'}
            >
              {blocked ||
                (preflight === 'pending'
                  ? t('预览中…', 'Preparing…')
                  : preflight === 'failed'
                    ? t('预览失败，点击重试', 'Preview failed. Retry')
                    : t('预览兑换', 'Review swap'))}
              {!blocked && <i aria-hidden="true" />}
            </button>
          </div>
        </form>
        {ticket && (
          <div id="review" ref={receipt} inert={phase !== 'review'}>
            <OrderReview
              {...actions}
              snapshot={snapshot}
              review={ticket}
              stale={
                actions.stale ||
                result.price !== ticket.request.price ||
                pay !== ticket.request.pay ||
                result.gross[pay] !== ticket.request.amount ||
                slippageBps !== ticket.request.slippageBps
              }
              onClose={() => setTicket({ ...ticket, phase: 'closing' })}
            />
          </div>
        )}
      </div>
      {submitted && !ticket && (
        <div role="status" className="order-notice between">
          {actions.stale
            ? t('委托已提交，请刷新行情。', 'Order submitted. Refresh market data.')
            : t('委托已提交，等待撮合。', 'Order submitted. Awaiting match.')}
          <button
            type="button"
            onClick={() => document.getElementById('records')?.scrollIntoView({ block: 'start' })}
          >
            {t('查看委托', 'View orders')}
          </button>
        </div>
      )}
    </section>
  )
}
