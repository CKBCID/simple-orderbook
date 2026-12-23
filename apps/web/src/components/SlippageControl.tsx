import { useLayoutEffect, useRef, useState } from 'react'
import { useLanguage } from '../i18n'
import { Icon } from './Icon'

interface Props {
  value: number
  onChange: (bps: number) => void
}

const percent = (bps: number) => (bps / 100).toFixed(2) + '%'

export function SlippageControl({ value, onChange }: Props) {
  const { t } = useLanguage()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const bubble = useRef<HTMLDivElement>(null)

  function dismiss() {
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!open) return
    const panel = bubble.current!
    const button = trigger.current!

    function position() {
      const rect = button.getBoundingClientRect()
      const left = rect.right + 5 - panel.offsetWidth
      const shift = Math.max(
        12 - left,
        Math.min(0, window.innerWidth - 12 - left - panel.offsetWidth),
      )
      panel.style.setProperty('--shift', shift + 'px')
      const below = window.innerHeight - rect.bottom
      const above = rect.top
      const needed = panel.offsetHeight + 16
      const preferAbove = below < needed
      const useAbove = preferAbove && (above >= needed || above > below)
      panel.dataset.placement = useAbove ? 'above' : 'below'
    }

    function dismissOutside(event: Event) {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }

    position()
    panel.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true })
    document.addEventListener('pointerdown', dismissOutside)
    document.addEventListener('focusin', dismissOutside)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, { passive: true })
    return () => {
      document.removeEventListener('pointerdown', dismissOutside)
      document.removeEventListener('focusin', dismissOutside)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position)
    }
  }, [open])

  return (
    <div
      ref={root}
      className="slippage-control"
      onKeyDown={(event) => {
        if (open && event.key === 'Escape') {
          event.stopPropagation()
          event.preventDefault()
          dismiss()
        }
      }}
    >
      <button
        type="button"
        ref={trigger}
        id="settings"
        className="line"
        aria-label={t('设置滑点，当前 ', 'Set slippage, currently ') + percent(value)}
        title={t('设置滑点', 'Set slippage')}
        aria-expanded={open}
        aria-controls={open ? 'settings-popover' : undefined}
        onClick={() => setOpen(!open)}
      >
        <Icon name="settings" /> {t('滑点', 'Slippage')} {percent(value)} <Icon name="down" />
      </button>
      {open && (
        <div
          className="slippage-popover"
          role="group"
          aria-label={t('滑点容差', 'Slippage tolerance')}
          id="settings-popover"
          ref={bubble}
        >
          <div className="between">
            <strong>{t('滑点容差', 'Slippage tolerance')}</strong>
            <button
              type="button"
              className="icon"
              aria-label={t('关闭滑点设置', 'Close settings')}
              onClick={dismiss}
            >
              <Icon name="close" />
            </button>
          </div>
          <div id="presets" className="line">
            {[10, 50, 100].map((bps) => (
              <button
                key={bps}
                type="button"
                aria-pressed={bps === value}
                onClick={() => {
                  onChange(bps)
                  dismiss()
                }}
              >
                {percent(bps)}
              </button>
            ))}
          </div>
          <p>
            {t(
              '滑点按扣除手续费后的净到账数量计算。',
              'Slippage applies to the amount after fees.',
            )}
          </p>
        </div>
      )}
    </div>
  )
}
