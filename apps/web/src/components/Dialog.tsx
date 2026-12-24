import { useId, useLayoutEffect, useRef, type ReactNode } from 'react'
import { Steps } from './Steps'
import type { Flow, Stage } from '../domain/progress'
import { Icon } from './Icon'
import { useLanguage } from '../i18n'

function useModal() {
  const ref = useRef<HTMLDialogElement>(null)
  // Close before React removes the dialog so the browser can restore focus.
  useLayoutEffect(() => {
    const element = ref.current!
    element.showModal()
    return () => element.close()
  }, [])
  return ref
}

export function WaitDialog({
  title,
  message,
  flow,
  stage,
}: {
  title: string
  message: string
  flow: Flow
  stage?: Stage
}) {
  const ref = useModal()
  const heading = useId()
  return (
    <dialog
      className="panel wait-dialog"
      ref={ref}
      aria-labelledby={heading}
      aria-busy="true"
      onCancel={(event) => event.preventDefault()}
    >
      <div className="wait-dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </div>
      <h2 id={heading}>{title}</h2>
      <p>{message}</p>
      <Steps flow={flow} stage={stage} />
    </dialog>
  )
}

interface DialogProps {
  title: ReactNode
  actions?: ReactNode
  className?: string
  badge?: string
  busy?: boolean
  onClose: () => void
  children: ReactNode
}

export function Dialog({
  title,
  actions,
  className,
  badge,
  onClose,
  children,
  busy = false,
}: DialogProps) {
  const { t } = useLanguage()
  const ref = useModal()

  return (
    <dialog
      className={className ? 'panel ' + className : 'panel'}
      ref={ref}
      aria-labelledby="heading"
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault()
        if (!busy) onClose()
      }}
      onClick={(event) => {
        if (busy || event.currentTarget !== event.target) return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (
          event.clientX < left ||
          event.clientX > right ||
          event.clientY < top ||
          event.clientY > bottom
        )
          onClose()
      }}
    >
      <div className="between">
        <h2 id="heading" className="line">
          {title}
          {badge && <small>{badge}</small>}
        </h2>
        {actions}
        <button
          className="icon"
          id="closeDialog"
          aria-label={t('关闭', 'Close')}
          onClick={onClose}
          disabled={busy}
        >
          <Icon name="close" />
        </button>
      </div>
      <div id="content">{children}</div>
    </dialog>
  )
}
