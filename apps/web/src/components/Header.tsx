import { useState } from 'react'
import { tokenFor } from '../domain/tokens'
import type { Market, Snapshot } from '../domain/market'
import { type Language, useLanguage, networkName } from '../i18n'
import { useWallet } from './WalletContext'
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
  const wallet = useWallet()
  const connect = snapshot.walletEnabled && wallet && !wallet.connected && !snapshot.account
  const connectLabel = wallet?.connecting
    ? t('连接中…', 'Connecting…')
    : t('连接钱包', 'Connect wallet')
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
          {snapshot.readOnly && <span className="demo">{t('只读', 'Read-only')}</span>}
        </div>
        <div className="top-actions row">
          <span className="network">{network}</span>
          <button
            id="account"
            title={address}
            aria-label={connect ? connectLabel : walletLabel}
            disabled={wallet?.connecting}
            onClick={() => (connect ? wallet?.connect() : setWalletOpen(true))}
          >
            <Icon name="wallet" />
            <span>
              {connect
                ? connectLabel
                : (shortAddress ??
                  (snapshot.readOnly ? t('只读', 'Read-only') : t('未连接钱包', 'Disconnected')))}
            </span>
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
          readOnly={snapshot.readOnly}
          network={network}
          walletLabel={walletLabel}
          walletNote={
            simulated
              ? t(
                  '演示余额仅在当前页面生效，刷新后重置。',
                  'Demo balances reset when you reload this page.',
                )
              : snapshot.readOnly
                ? t(
                    '只读观察地址。CKB 仅统计无类型且数据为空的 Cell。',
                    'Watch only. CKB includes only untyped Cells with empty data.',
                  )
                : t(
                    'CCC 测试网钱包。请保留一个同地址的普通 CKB Cell 用于超时撤单。',
                    'CCC testnet wallet. Keep a plain CKB Cell at this address for timeout refunds.',
                  )
          }
          onClose={() => setWalletOpen(false)}
        />
      )}
    </>
  )
}

export function PairSelector({
  snapshot,
  onChange,
}: {
  snapshot: Snapshot
  onChange?: (market: Market) => void
}) {
  const { en, t } = useLanguage()
  const { network, market, markets = [market] } = snapshot
  const pair = 'CKB / ' + tokenFor(market.quoteTypeHash).symbol
  return (
    <>
      <button
        id="pair"
        popoverTarget="markets"
        aria-label={t('选择交易对，当前 ', 'Select pair, current ') + pair}
      >
        <span className="pair-coins">
          <Coin asset="CKB" />
          <Coin asset="xUDT" />
        </span>
        {pair} <Icon name="down" />
      </button>
      <div popover="auto" id="markets" className="choice">
        <div className="between">
          <strong>{t('选择交易对', 'Select pair')}</strong>
          <small>{networkName(network, en)}</small>
        </div>
        {markets.map((option) => {
          const selected = market.id === option.id
          const token = tokenFor(option.quoteTypeHash)
          return (
            <button
              key={option.id}
              popoverTarget="markets"
              popoverTargetAction="hide"
              aria-current={selected}
              title={option.quoteTypeHash}
              onClick={() => {
                if (!selected) onChange?.(option)
              }}
            >
              CKB / {token.symbol}
              {!token.testnetType &&
                markets.length > 1 &&
                ' · ' + option.quoteTypeHash.slice(0, 10)}
              {selected && <Icon name="check" />}
            </button>
          )
        })}
      </div>
    </>
  )
}
