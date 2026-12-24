import { memo, useId } from 'react'
import { transactionUrl } from '../domain/explorer'
import { messages, type Notice, type useMessages } from '../hooks/useMessages'
import { useLanguage } from '../i18n'
import './messages.css'

const Message = memo(function Message({ item }: { item: Notice }) {
  const { en } = useLanguage()
  const [tone, zh, english] = messages[item.code]
  const date = new Date(item.time)
  const link = item.hash && transactionUrl('testnet', item.hash)
  return (
    <div className="message-body" data-tone={tone}>
      <strong>{en ? english : zh}</strong>
      <div className="message-meta">
        <time dateTime={date.toISOString()} title={date.toLocaleString()}>
          {date.toLocaleTimeString(en ? 'en-GB' : 'zh-CN', { hour12: false })}
        </time>
        {item.pair && <span>{item.pair}</span>}
        {link && item.hash && (
          <a target="_blank" rel="noreferrer" href={link} title={item.hash}>
            {item.hash.slice(0, 8)}…{item.hash.slice(-6)} ↗
          </a>
        )}
      </div>
    </div>
  )
})

export function MessageCenter({
  log,
  refresh,
  refreshing,
}: {
  log: ReturnType<typeof useMessages>
  refresh?: () => void
  refreshing?: boolean
}) {
  const { t } = useLanguage()
  const id = useId()
  const label = t('消息中心', 'Message center')
  const { items, toast, unread, mode } = log
  if (mode === 'mock') return null
  return (
    <>
      <button className="message-tab" aria-label={label} title={label} popoverTarget={id}>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          width="24"
          height="24"
          shapeRendering="crispEdges"
        >
          <path
            fill="currentColor"
            d="M7 1h2v2h2v1h1v2h1v4h1v1h1v2H1v-2h1v-1h1V6h1V4h1V3h2zM6 14h4v1H9v1H7v-1H6z"
          />
          <path fill="var(--button)" d="M6 4h4v1h1v1h1v5h1v1H3v-1h1V6h1V5h1z" />
          <path fill="#fffade" d="M6 5h2v1H6v3H5V6h1z" />
        </svg>
        {unread > 0 && <span>{unread > 99 ? '99+' : unread}</span>}
      </button>
      <aside
        id={id}
        className="message-log"
        popover="auto"
        aria-label={label}
        onToggle={(event) => log.setOpen(event.newState === 'open')}
      >
        <div className="message-heading">
          <strong>
            {label} ({items.length})
          </strong>
          {refresh && (
            <button disabled={refreshing} onClick={refresh}>
              {refreshing ? t('查询中…', 'Checking…') : t('刷新交易状态', 'Check status')}
            </button>
          )}
          <button
            popoverTarget={id}
            popoverTargetAction="hide"
            aria-label={t('关闭消息', 'Close messages')}
          >
            ×
          </button>
        </div>
        {items.length ? (
          <ol>
            {items.map((item, i) => (
              <li key={items.length - i}>
                <Message item={item} />
              </li>
            ))}
          </ol>
        ) : (
          <p>{t('暂无上链操作', 'No on-chain activity yet')}</p>
        )}
      </aside>
      <div role="status" aria-live="polite" aria-atomic="true">
        {toast && (
          <div
            key={items.length}
            className="message-toast"
            onAnimationEnd={(event) => {
              if (event.animationName === 'message-out' || event.animationName === 'message-expire')
                log.dismiss()
            }}
          >
            <Message item={toast} />
            <button onClick={log.dismiss} aria-label={t('关闭提示', 'Dismiss')}>
              ×
            </button>
          </div>
        )}
      </div>
    </>
  )
}
