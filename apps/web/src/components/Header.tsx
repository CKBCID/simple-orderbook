import { useState } from 'react'
import type { Snapshot } from '../domain/market'
import { type Language, useLanguage, networkName } from '../i18n'
import { AccountPanel } from './AccountPanel'
import { Icon, Coin } from './Icon'

interface HeaderProps {
  snapshot: Snapshot
  simulated: boolean
  dark: boolean
  setDark: (dark: boolean) => void
  setLanguage: (language: Language) => void
}

export function Header({ snapshot, simulated, dark, setDark, setLanguage }: HeaderProps) {
  const { t, en } = useLanguage()
  const [walletOpen, setWalletOpen] = useState(false)
  const network = networkName(snapshot.network, en)
  const walletLabel = simulated ? t('模拟钱包', 'Demo wallet') : t('钱包', 'Wallet')
  const address = snapshot.account?.address
  const shortAddress =
    address && address.length > 14 ? address.slice(0, 6) + '…' + address.slice(-4) : address

  return (
    <>
      <header className="topbar">
        <div className="brand">
          <img src={import.meta.env.BASE_URL + 'mark.svg'} alt="" />
          <span>Orderbook</span>
          {simulated && <span className="demo">{t('模拟', 'Demo')}</span>}
        </div>
        <div className="top-actions row">
          <span className="network">{network}</span>
          <button
            id="account"
            title={address}
            aria-label={walletLabel}
            onClick={() => setWalletOpen(true)}
          >
            <Icon name="wallet" />
            <span>{shortAddress ?? t('未连接钱包', 'Disconnected')}</span>
          </button>
          <button id="lang" popoverTarget="languages" aria-label={t('选择语言', 'Choose language')}>
            <Icon name="globe" />
            {en ? 'English' : '简体中文'}
            <Icon name="down" />
          </button>
          <div id="languages" className="choice" popover="auto">
            {(['zh-CN', 'en'] as const).map((lang) => (
              <button
                key={lang}
                lang={lang}
                aria-pressed={(lang === 'en') === en}
                popoverTarget="languages"
                popoverTargetAction="hide"
                onClick={() => setLanguage(lang)}
              >
                {lang === 'en' ? 'English' : '简体中文'}
                {(lang === 'en') === en && <Icon name="check" />}
              </button>
            ))}
          </div>
          <div className="theme row" role="group" aria-label={t('外观', 'Appearance')}>
            <button
              id="sun"
              aria-pressed={!dark}
              onClick={() => setDark(false)}
              aria-label={t('浅色', 'Light')}
            >
              <Icon name="sun" />
            </button>
            <button
              id="moon"
              aria-pressed={dark}
              onClick={() => setDark(true)}
              aria-label={t('深色', 'Dark')}
            >
              <Icon name="moon" />
            </button>
          </div>
        </div>
      </header>
      {walletOpen && (
        <AccountPanel
          account={snapshot.account}
          network={network}
          walletLabel={walletLabel}
          walletNote={
            simulated
              ? t(
                  '演示余额仅在当前页面生效，刷新后重置。',
                  'Demo balances reset when you reload this page.',
                )
              : ''
          }
          onClose={() => setWalletOpen(false)}
        />
      )}
    </>
  )
}

// The adapter currently exposes one CKB / xUDT market.
export function PairSelector({ network }: { network: string }) {
  const { en, t } = useLanguage()
  return (
    <>
      <button
        id="pair"
        popoverTarget="markets"
        aria-label={t('选择交易对，当前 CKB / xUDT', 'Select pair, current CKB / xUDT')}
      >
        <span className="pair-coins">
          <Coin asset="CKB" />
          <Coin asset="xUDT" />
        </span>
        CKB / xUDT <Icon name="down" />
      </button>
      <div popover="auto" id="markets" className="choice">
        <div className="between">
          <strong>{t('选择交易对', 'Select pair')}</strong>
          <small>{networkName(network, en)}</small>
        </div>
        <button popoverTarget="markets" popoverTargetAction="hide" aria-current="true">
          CKB / xUDT <Icon name="check" />
        </button>
      </div>
    </>
  )
}
