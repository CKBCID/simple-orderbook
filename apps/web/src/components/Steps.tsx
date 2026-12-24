import { flows, type Flow, type Stage } from '../domain/progress'
import { useLanguage } from '../i18n'
import './steps.css'

const labels: Record<Stage, [string, string]> = {
  module: ['加载组件', 'App'],
  network: ['验证网络', 'Network'],
  market: ['交易对', 'Markets'],
  orders: ['读取挂单', 'Orders'],
  verify: ['核对区块', 'Index'],
  depth: ['核算深度', 'Depth'],
  address: ['钱包地址', 'Address'],
  deployment: ['验证合约', 'Contract'],
  balance: ['读取余额', 'Balances'],
  state: ['定位状态', 'State'],
  settlements: ['追溯成交', 'Settlements'],
  rate: ['账户与费率', 'Account & rate'],
  recheck: ['链上复核', 'Recheck'],
  cell: ['核对委托', 'Order Cell'],
  build: ['组装交易', 'Build'],
  reclaim: ['组装退款', 'Refund'],
  fee: ['核算费用', 'Fee'],
  sign: ['钱包签名', 'Sign'],
  send: ['广播交易', 'Send'],
  confirm: ['链上确认', 'Confirm'],
  index: ['同步委托', 'Index'],
}

export function Steps({ flow, stage, rounds }: { flow: Flow; stage?: Stage; rounds?: number }) {
  const { t } = useLanguage()
  const steps: readonly Stage[] = flows[flow]
  const at = Math.max(0, steps.indexOf(stage ?? steps[0]))
  return (
    <div className="task-progress">
      <div className="task-current" role="status" aria-atomic="true">
        <span>
          {t(...labels[steps[at]])}
          {flow === 'history' && !!rounds && t(' · 第 ' + rounds + ' 轮', ' · Round ' + rounds)}
        </span>
        <span>
          {at + 1} / {steps.length}
        </span>
      </div>
      <ol aria-label={t('处理步骤', 'Steps')}>
        {steps.map((key, i) => (
          <li
            key={key}
            data-complete={i < at || undefined}
            aria-current={i === at ? 'step' : undefined}
          >
            {t(...labels[key])}
          </li>
        ))}
      </ol>
    </div>
  )
}
