import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { MessageCenter } from './MessageCenter'
import { readLog, type Notice } from '../hooks/useMessages'

afterEach(() => vi.unstubAllGlobals())
const item: Notice = {
  code: 'placePending',
  pair: 'CKB / DOSOPEOPLE',
  hash: '0x' + 'ac'.repeat(32),
  time: 1234567890000,
}

it('restores only on-chain operations from older tab history, handles malformed records and tolerates unavailable storage', () => {
  const getItem = vi
    .fn()
    .mockReturnValueOnce(
      JSON.stringify([
        item,
        null,
        { ...item, code: 'constructor' },
        { ...item, hash: 5 },
        { ...item, time: NaN },
        ...[
          'ready',
          'previewError',
          'connected',
          'market',
          'ordersError',
          'refreshed',
          'historyReady',
          'cancelPreview',
        ].map((code) => ({ ...item, code })),
        { ...item, code: 'cancelCommitted' },
      ]),
    )
    .mockReturnValueOnce('corrupt')
    .mockImplementation(() => {
      throw new Error('denied')
    })
  vi.stubGlobal('sessionStorage', { getItem })
  expect(readLog('key')).toEqual([item, { ...item, code: 'cancelCommitted' }])
  expect(readLog('key')).toEqual([])
  expect(readLog('key')).toEqual([])
})

it('keeps cached messages in the panel and links only real broadcasts, with a single current notification', () => {
  const log = {
    mode: 'on-chain' as const,
    items: [item, { ...item, code: 'place' as const }],
    unread: 1,
    toast: item,
    dismiss: vi.fn(),
    setOpen: vi.fn(),
    notify: vi.fn(),
  }
  const html = renderToStaticMarkup(<MessageCenter log={log} />)
  expect(html).toContain('消息中心 (2)')
  expect(html).toContain('正在提交挂单')
  expect(html).toContain('挂单已提交，等待链上确认')
  expect(html).toContain('https://testnet.explorer.nervos.org/transaction/' + item.hash)
  expect(html.match(/class="message-toast"/g)).toHaveLength(1)
  const cached = renderToStaticMarkup(
    <MessageCenter log={{ ...log, mode: 'mock', toast: undefined }} />,
  )
  expect(cached).not.toContain('message-toast')
  expect(cached).not.toContain('explorer.nervos.org')
  expect(cached).not.toContain('正在提交挂单')
})
