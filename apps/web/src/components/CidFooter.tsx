import { memo, useEffect, useRef, useState } from 'react'
import { useLanguage } from '../i18n'
import { CellIcon, Icon } from './Icon'
import { CidLandscape } from './CidLandscape'
import { SproutGame } from './game/SproutGame'
import './cidFooter.css'

const protocol = 'https://github.com/CKBCID/ckb-common-intention-dispatcher'
const orderbook = 'https://github.com/CKBCID/simple-orderbook'

function CidChip() {
  return (
    <svg className="cid-chip pixel-icon" viewBox="0 0 76 54" aria-hidden="true">
      <path fill="#e5b542" d="M3 10H73V14H3zM3 21H73V25H3zM3 32H73V36H3zM3 43H73V47H3z" />
      <path fill="#061d19" d="M13 3H63V7H67V48H63V52H13V48H9V7H13z" />
      <path fill="#518669" d="M13 3H63V7H67V46H63V49H13V46H9V7H13z" />
      <path fill="#183c32" d="M14 7H62V10H64V44H61V46H14V44H12V10H14z" />
      <path fill="#98ad7c" d="M15 10h3v3h-3zM58 40h3v3h-3z" />
      <path
        fill="#fcf2bc"
        fillRule="evenodd"
        d="M21 19H30V22H22V31H30V34H21V32H19V21H21zM33 19h9v3h-3v9h3v3h-9v-3h3v-9h-3zM45 19h9v2h2v11h-2v2h-9zM48 22v9h5v-9z"
      />
    </svg>
  )
}

function MatchIcon() {
  return (
    <svg className="pixel-icon" viewBox="0 0 18 18" aria-hidden="true">
      <path fill="var(--sell)" d="M1 4h10V1h2v1h1v1h1v1h1v1h1v1h-1v1h-1v1h-1v1h-1v1h-2V7H1z" />
      <path fill="var(--g)" d="M17 11H7V8H5v1H4v1H3v1H2v1H1v1h1v1h1v1h1v1h1v1h2v-3h10z" />
    </svg>
  )
}

function VerifyIcon() {
  return (
    <svg className="pixel-icon" viewBox="0 0 18 18" aria-hidden="true">
      <path d="M7 0h4v1h3v1h3v9h-1v2h-2v2h-2v1h-2v1H8v-1H6v-1H4v-2H2v-2H1V2h3V1h3z" />
      <path fill="var(--cube-lite)" d="M7 2h4v1h3v1h1v6h-1v2h-2v1h-2v2H8v-2H6v-1H4v-2H3V4h1V3h3z" />
      <path
        fill="var(--flag-base)"
        d="M5 8h2v1h1V8h1V7h1V6h1V5h2v2h-1v1h-1v1h-1v1H9v1H8v1H7v-1H6v-1H5z"
      />
    </svg>
  )
}

export const CidFooter = memo(function CidFooter({ dark }: { dark: boolean }) {
  const { t } = useLanguage()
  const [expanded, setExpanded] = useState(false)
  const [gameOpen, setGameOpen] = useState(false)
  const [paused, setPaused] = useState(false)
  const footer = useRef<HTMLElement>(null)

  useEffect(() => {
    if (expanded) {
      footer.current?.scrollIntoView({
        block: 'nearest',
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches
          ? 'instant'
          : 'smooth',
      })
    }
  }, [expanded])

  const steps = [
    {
      icon: <CellIcon />,
      title: t('意图上链', 'On-chain intent'),
      text: t(
        '挂单时，你要卖出的资产锁在 Cell 中，限价和滑点也记录在其中。',
        'The Cell holds the assets you’re selling and records your limit price and slippage tolerance.',
      ),
    },
    {
      icon: <MatchIcon />,
      title: t('链下批量撮合', 'Off-chain matching'),
      text: t(
        '每批委托先比价格，同价时较早的委托优先。成交时无需再次签名。',
        'Orders in each batch match by price, then by time. You don’t need to sign again for a fill.',
      ),
    },
    {
      icon: <VerifyIcon />,
      title: t('链上复核', 'On-chain verification'),
      text: t(
        '订单簿合约在 CKB 上重算撮合结果，核对到账金额、手续费和剩余委托。',
        'The orderbook contract replays the match on CKB to verify payouts, fees and unfilled amounts.',
      ),
    },
  ]
  return (
    <>
      <footer ref={footer} className="cid-footer" aria-labelledby="cid-title">
        <div className="cid-credit">
          <CidChip />
          <h2 id="cid-title" lang="en">
            Built with <strong>CID</strong>
          </h2>
          <p>
            {t(
              '每笔挂单都对应一枚由 CID 锁定的 CKB Cell。',
              'CID locks each order in its own CKB Cell.',
            )}
          </p>
          <div className="cid-arcade" data-paused={paused || gameOpen}>
            <button
              type="button"
              className="cid-play"
              aria-label={t('玩小芽快跑', 'Play Sprout Run')}
              aria-haspopup="dialog"
              onClick={() => setGameOpen(true)}
            >
              <CidLandscape />
            </button>
            <button
              type="button"
              className="cid-pause"
              aria-label={
                paused ? t('播放像素小芽', 'Play Sprout') : t('暂停像素小芽', 'Pause Sprout')
              }
              onClick={() => setPaused(!paused)}
            >
              <Icon name={paused ? 'play' : 'pause'} />
            </button>
          </div>
          <button
            type="button"
            className="cid-about"
            aria-expanded={expanded}
            aria-controls="cid-guide"
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? t('收起介绍', 'Show less') : t('了解 CID', 'About CID')}
            <Icon name="down" />
          </button>
          <nav className="cid-links" aria-label={t('项目源码', 'Source code')}>
            <a href={protocol} target="_blank" rel="noopener noreferrer">
              {t('协议源码', 'CID source')} <Icon name="external" />
            </a>
            <a href={orderbook} target="_blank" rel="noopener noreferrer">
              {t('订单簿源码', 'Orderbook source')} <Icon name="external" />
            </a>
          </nav>
          <span className="cid-grille" aria-hidden="true" />
        </div>
        <div className="cid-guide" id="cid-guide" hidden={!expanded}>
          <div className="cid-intro">
            <h3 lang="en">Common Intention Dispatch</h3>
            <p>
              {t(
                'CID 是 CKB 上的通用意图协议。你设定交易条件，CID 将委托绑定到你指定的订单簿合约。',
                'CID is an intent protocol for CKB. You set the terms, and CID binds your order to the orderbook contract you choose.',
              )}
            </p>
          </div>
          <ol aria-label={t('委托如何成交', 'How an order is filled')}>
            {steps.map(({ icon, title, text }) => (
              <li key={title}>
                <h3>
                  {icon}
                  {title}
                </h3>
                <p>{text}</p>
              </li>
            ))}
          </ol>
        </div>
      </footer>
      {gameOpen && <SproutGame dark={dark} onClose={() => setGameOpen(false)} />}
    </>
  )
})
