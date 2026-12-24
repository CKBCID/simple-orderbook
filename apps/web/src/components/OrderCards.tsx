import { useMarketUnits } from './MarketUnits'
import { type ReactNode, useRef, useState } from 'react'
import { transactionUrl } from '../domain/explorer'
import {
  type OrderCell,
  type PendingOrder,
  type OutPoint,
  type Trade,
  orderHistory,
  originalBase,
  outPointKey,
  priorityBlock,
  remainingBase,
} from '../domain/market'
import { decimals, formatUnits, priceText } from '../domain/quote'
import { networkName, useLanguage } from '../i18n'
import { Icon } from './Icon'
import './orders.css'

const ckb = (value: bigint) => formatUnits(value, decimals.CKB, 0, true)
const block = (value: bigint) => '#' + value.toLocaleString('en-US')
const shortHash = (hash: string) => hash.slice(0, 6) + '…' + hash.slice(-4)

export function shortPoint({ txHash, index }: OutPoint) {
  return shortHash(txHash) + ':' + index
}

interface ChainPointProps {
  outPoint: OutPoint
  network: string
  simulated?: boolean
  expanded?: boolean
}

export function ChainPoint({ outPoint, network, simulated, expanded }: ChainPointProps) {
  const { t } = useLanguage()
  const value = useRef<HTMLElement>(null)
  const [status, setStatus] = useState<'copied' | 'manual' | null>(null)
  const label = t('链上定位', 'Cell OutPoint')
  const full = outPointKey(outPoint)
  const short = shortPoint(outPoint)
  const url = transactionUrl(network, outPoint.txHash)
  const open = simulated
    ? t('在区块链浏览器中查看示例交易', 'View example transaction in explorer')
    : t('在区块链浏览器中查看交易', 'View transaction in explorer')
  const copyLabel = t('复制', 'Copy') + ' ' + label

  async function copy() {
    try {
      await navigator.clipboard.writeText(full)
      setStatus('copied')
    } catch {
      if (value.current) window.getSelection()?.selectAllChildren(value.current)
      setStatus('manual')
    }
  }

  const explorer = url && (
    <a
      href={url}
      className="tx-link"
      aria-label={expanded ? open : label + ' ' + short + ' · ' + open}
      title={expanded ? open : open + '\n' + full}
      target="_blank"
      rel="noopener noreferrer"
    >
      {!expanded && short}
      <Icon name="external" />
    </a>
  )
  return (
    <div
      className={expanded ? 'point full-point' : 'point'}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) setStatus(null)
      }}
    >
      {expanded ? (
        <>
          <b>{label}</b>
          <code className="tx-hash" ref={value}>
            {full}
          </code>
        </>
      ) : (
        explorer || <span title={full}>{short}</span>
      )}
      <button
        type="button"
        className="copy-point"
        title={expanded ? copyLabel : copyLabel + '\n' + full}
        aria-label={status === 'copied' ? t('已复制', 'Copied') : copyLabel}
        onClick={copy}
      >
        <Icon name={status === 'copied' ? 'check' : 'copy'} />
      </button>
      {expanded && explorer}
      {status === 'manual' && expanded && (
        <span role="status">{t('请手动复制', 'Copy manually')}</span>
      )}
      {status === 'manual' && !expanded && (
        <input
          autoFocus
          readOnly
          value={full}
          aria-label={t('请手动复制', 'Copy manually')}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setStatus(null)
          }}
        />
      )}
    </div>
  )
}

interface DetailsProps extends ChainPointProps {
  facts: [string, string | number][]
  children?: ReactNode
}

function DetailsPanel({ facts, children, ...point }: DetailsProps) {
  return (
    <div className="cell-body">
      <ChainPoint {...point} expanded />
      <dl>
        {facts.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {children}
    </div>
  )
}

type ChainContext = Pick<ChainPointProps, 'network' | 'simulated'>

export function TradeDetails({ trade, network, simulated }: ChainContext & { trade: Trade }) {
  const { en, t } = useLanguage()
  const { places, describe } = useMarketUnits()
  const { history, side, size, quote, fee } = trade
  const receive = side === 'bid' ? 'CKB' : 'xUDT'
  const gross = side === 'bid' ? size : quote
  // A better execution price can leave a bid with funds after filling its quoted CKB size.
  const remaining = history && remainingBase(history, places.xUDT)
  const facts: DetailsProps['facts'] = [
    [t('手续费', 'Fee'), describe(fee, receive)],
    [t('实际到账', 'Net received'), describe(gross - fee, receive)],
    [t('交易内成交序号', 'Fill index'), trade.fillIndex],
    [t('网络', 'Network'), networkName(network, en)],
    [
      t('原始委托量', 'Order size'),
      history ? ckb(originalBase(history, places.xUDT)) + ' CKB' : '—',
    ],
    [t('累计成交', 'Cumulative fill'), history ? ckb(history.filledBase) + ' CKB' : '—'],
    [
      t('成交后剩余', 'Remaining after fill'),
      remaining === undefined ? '—' : ckb(remaining) + ' CKB',
    ],
    [
      t('结算时委托状态', 'Order at settlement'),
      !history
        ? '—'
        : history.remainingInput === 0n
          ? t('全部成交', 'Filled')
          : t('部分成交', 'Partially filled'),
    ],
  ]
  return (
    <DetailsPanel
      network={network}
      simulated={simulated}
      outPoint={trade.payoutOutPoint}
      facts={facts}
    />
  )
}

interface CellProps extends ChainContext {
  cell: OrderCell | PendingOrder
  context: 'book' | 'ledger'
  compact?: boolean
}

export function CellDetails({ cell, network, simulated, context, compact }: CellProps) {
  const { en, t } = useLanguage()
  const { symbols, places, describe } = useMarketUnits()
  const bid = cell.side === 'bid'
  const history = orderHistory(cell)
  const facts: DetailsProps['facts'] = [
    [t('已成交', 'Filled'), history ? ckb(history.filledBase) + ' CKB' : '—'],
    [t('挂单资金', 'Locked'), describe(cell.amount, bid ? 'xUDT' : 'CKB')],
    [t('滑点容差', 'Slippage'), (cell.slippageBps / 100).toFixed(2) + '%'],
    [t('Cell 容量', 'Cell capacity'), ckb(cell.capacity) + ' CKB'],
    [t('Lock 脚本', 'Lock script'), 'CID Intention'],
    [t('Type 脚本', 'Type script'), bid ? symbols.xUDT : t('无', 'None')],
    [t('剩余单序号', 'Residual sequence'), cell.residualSeq.toString()],
    [t('网络', 'Network'), networkName(network, en)],
  ]
  if ('pendingStatus' in cell) {
    facts.unshift([t('输出序号', 'Output index'), cell.outPoint.index])
    if (compact) facts.unshift([t('委托量', 'Order size'), ckb(cell.remaining) + ' CKB'])
  } else if (context === 'book') {
    facts.unshift(
      [t('委托量', 'Order size'), history ? ckb(originalBase(history, places.xUDT)) + ' CKB' : '—'],
      [t('确认区块', 'Block'), block(cell.confirmationBlock)],
      [t('首次挂单区块', 'First order block'), block(priorityBlock(cell))],
      [t('输出序号', 'Output index'), cell.outPoint.index],
    )
  } else if (compact) {
    facts.unshift([t('可撤量', 'Open size'), ckb(cell.remaining) + ' CKB'])
  }
  return (
    <DetailsPanel network={network} outPoint={cell.outPoint} simulated={simulated} facts={facts}>
      {!history && (
        <p>
          {t(
            '原始委托量和已成交量需查询历史交易。',
            'Order size and fills require transaction history.',
          )}
        </p>
      )}
      {context === 'ledger' && !('pendingStatus' in cell) && cell.residualSeq > 0n && (
        <p>
          {t(
            '剩余委托转入新 Cell，仍按首次挂单区块 ' + block(priorityBlock(cell)) + ' 排队。',
            'The new residual Cell retains priority from the first order block ' +
              block(priorityBlock(cell)) +
              '.',
          )}
        </p>
      )}
    </DetailsPanel>
  )
}

interface OrderCardsProps {
  cells: readonly OrderCell[]
  network: string
  showOwner?: boolean
  simulated?: boolean
}

export function OrderCards({ cells, network, showOwner, simulated }: OrderCardsProps) {
  const { t } = useLanguage()
  const { symbols } = useMarketUnits()
  return cells.map((cell) => (
    <article className="order" data-side={cell.side} key={outPointKey(cell.outPoint)}>
      <details className="cell-details" open={showOwner || undefined}>
        <summary>
          <span className={cell.side === 'bid' ? 'g' : 'r'}>
            {cell.side === 'bid' ? t('买入', 'Buy') : t('卖出', 'Sell')}
            {showOwner && cell.mine ? t(' · 我的', ' · Mine') : ''}
          </span>
          <span>{ckb(cell.remaining)} CKB</span>
          <span>
            {priceText(cell.price)} {symbols.xUDT}
          </span>
          <small>
            {cell.residualSeq > 0n ? t('部分成交', 'Partially filled') : t('等待撮合', 'Open')}
          </small>
          <Icon name="down" />
        </summary>
        <CellDetails context="book" cell={cell} network={network} simulated={simulated} />
      </details>
    </article>
  ))
}
