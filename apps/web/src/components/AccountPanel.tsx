import { useWallet } from './WalletContext'
import { useMarketUnits } from './MarketUnits'
import type { Account } from '../domain/market'
import { formatUnits } from '../domain/quote'
import { Dialog } from './Dialog'
import { useLanguage } from '../i18n'

interface Props {
  account: Account | null
  walletLabel: string
  walletNote: string
  readOnly?: boolean
  network: string
  onClose: () => void
}

export function AccountPanel({
  account,
  network,
  walletLabel,
  walletNote,
  readOnly,
  onClose,
}: Props) {
  const { t } = useLanguage()
  const wallet = useWallet()
  const { symbols, places } = useMarketUnits()
  return (
    <Dialog title={walletLabel} onClose={onClose}>
      {account ? (
        <>
          <p>
            {network}　{account.address}
          </p>
          {(['CKB', 'xUDT'] as const).map((asset) => (
            <div key={asset} className="between">
              <span>
                {readOnly ? t('余额', 'Balance') : t('可用', 'Available')} {symbols[asset]}
              </span>
              <b>{formatUnits(account.balances[asset], places[asset], 0, true)}</b>
            </div>
          ))}
          {walletNote && <p>{walletNote}</p>}
          {wallet?.connected && (
            <div className="cancel-actions">
              <button
                onClick={() => {
                  onClose()
                  wallet.connect()
                }}
              >
                {t('管理钱包', 'Manage wallet')}
              </button>
              <button
                onClick={() => {
                  onClose()
                  wallet.disconnect()
                }}
              >
                {t('断开连接', 'Disconnect')}
              </button>
            </div>
          )}
        </>
      ) : wallet?.connected ? (
        <>
          <p>
            {t(
              '钱包余额加载失败，请刷新或断开连接。',
              'Wallet balances unavailable. Refresh or disconnect.',
            )}
          </p>
          <div className="cancel-actions">
            <button
              onClick={() => {
                onClose()
                wallet.disconnect()
              }}
            >
              {t('断开连接', 'Disconnect')}
            </button>
          </div>
        </>
      ) : (
        <p>
          {readOnly
            ? t(
                '只读模式。设置 VITE_WATCH_ADDRESS 可查看测试网地址余额和委托。',
                'Set VITE_WATCH_ADDRESS to inspect testnet balances and orders in read-only mode.',
              )
            : t('钱包未连接，当前仅可浏览行情。', 'Connect a wallet to trade.')}
        </p>
      )}
    </Dialog>
  )
}
