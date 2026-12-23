import type { Account } from '../domain/market'
import { decimals, formatUnits } from '../domain/quote'
import { Dialog } from './Dialog'
import { useLanguage } from '../i18n'

interface Props {
  account: Account | null
  walletLabel: string
  walletNote: string
  network: string
  onClose: () => void
}

export function AccountPanel({ account, network, walletLabel, walletNote, onClose }: Props) {
  const { t } = useLanguage()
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
                {t('可用', 'Available')} {asset}
              </span>
              <b>{formatUnits(account.balances[asset], decimals[asset], 0, true)}</b>
            </div>
          ))}
          {walletNote && <p>{walletNote}</p>}
        </>
      ) : (
        <p>{t('钱包未连接，当前仅可浏览行情。', 'Connect a wallet to trade.')}</p>
      )}
    </Dialog>
  )
}
