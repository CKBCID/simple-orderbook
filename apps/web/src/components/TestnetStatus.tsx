import { TestnetSetupError } from '../adapters/testnet'
import { transactionUrl } from '../domain/explorer'
import { decimals, formatUnits } from '../domain/quote'
import { useLanguage, type Language } from '../i18n'
import { Steps } from './Steps'
import type { Stage } from '../domain/progress'
import { GardenScene } from './GardenScene'

interface Props {
  deploymentTxHash?: string
  deploymentIndex?: number
  error: unknown
  stage?: Stage
  refresh: () => void
  setLanguage?: (language: Language) => void
}

export function TestnetStatus({
  error,
  stage,
  refresh,
  setLanguage,
  deploymentTxHash,
  deploymentIndex,
}: Props) {
  const { t, en } = useLanguage()
  const setup = error instanceof TestnetSetupError ? error : undefined
  const state = setup?.state
  const reasons = {
    'no-state': t('合约已部署，未找到状态单元', 'Contract deployed. No matching State Cell yet.'),
    'invalid-state': t('无法解码 Orderbook 状态单元', 'Cannot decode the Orderbook State Cell.'),
    'no-pair':
      state?.pairCount === 0
        ? t('状态单元尚未配置交易对', 'No trading pairs configured in this State Cell.')
        : t(
            '状态单元中没有匹配的 CKB / xUDT 交易对',
            'No matching CKB / xUDT pair in this State Cell.',
          ),
    ambiguous: t(
      '发现多个候选项，请指定实例或代币类型哈希',
      'Multiple matches. Specify the Process or xUDT type hash.',
    ),
    network: t('请使用 CKB 测试网节点', 'Use a CKB testnet node.'),
    code: t('未能验证已部署的合约代码单元', 'Could not verify the deployed code Cell.'),
    config: t('请检查类型哈希和测试网观察地址', 'Check the type hashes and testnet watch address.'),
  }
  const message = setup
    ? reasons[setup.reason]
    : error
      ? t(
          '测试网行情加载失败，请检查节点连接。',
          'Testnet data unavailable. Check the RPC connection.',
        )
      : stage === 'module'
        ? t('正在加载交易组件…', 'Loading trading interface…')
        : t('正在查询测试网…', 'Querying testnet…')
  return (
    <main className="testnet-status">
      <div className="garden-sky" data-playing="false">
        <GardenScene dusk={false} />
      </div>
      <div className="testnet-info">
        <div className="between">
          <strong>Orderbook · {t('CKB 测试网', 'CKB Testnet')}</strong>
          {setLanguage && (
            <button onClick={() => setLanguage(en ? 'zh-CN' : 'en')}>
              {en ? '简体中文' : 'English'}
            </button>
          )}
        </div>
        <h1 role="status">{message}</h1>
        {(!error || stage) && <Steps flow="startup" stage={stage} />}
        {setup?.tip !== undefined && (
          <p>
            {t('索引高度', 'Indexed block')} #{setup.tip.toLocaleString('en-US')} ·{' '}
            {t('每 15 秒刷新', 'Updates every 15s')}
          </p>
        )}
        {setup?.reason === 'no-state' && (
          <p>
            {t(
              '创建含交易对的状态单元后，此页会自动加载盘口。',
              'The book will load automatically once a State Cell with a trading pair is available.',
            )}
          </p>
        )}
        {state && (
          <>
            <dl className="state-info">
              <div>
                <dt>{t('交易对', 'Pairs')}</dt>
                <dd>{state.pairCount}</dd>
              </div>
              <div>
                <dt>{t('手续费率', 'Fee rate')}</dt>
                <dd>{state.feePermille}‰</dd>
              </div>
              <div>
                <dt>{t('超时', 'Timeout')}</dt>
                <dd>
                  {String(state.timeoutBlocks)} {t('个区块', 'blocks')}
                </dd>
              </div>
              <div>
                <dt>{t('容量', 'Capacity')}</dt>
                <dd>{formatUnits(state.capacity, decimals.CKB)} CKB</dd>
              </div>
            </dl>
            <p>
              {t('State TYPE_ID 脚本哈希', 'State TYPE_ID script hash')}
              <br />
              <code>{state.processTypeHash}</code>
            </p>
            {state.pairCount === 0 && (
              <p>
                {t(
                  '交易对在创建时固定。请将 VITE_PROCESS_TYPE_HASH 设为已配置交易对的 State 脚本哈希，并重启前端。',
                  'Trading pairs are fixed at creation. Set VITE_PROCESS_TYPE_HASH to the State script hash of an instance with markets and restart the app.',
                )}
              </p>
            )}
          </>
        )}
        {state && setup.choices.length > 0 && (
          <p>{t('可选的代币类型哈希', 'Available token type hashes')} (VITE_XUDT_TYPE_HASH)</p>
        )}
        {setup?.choices.map((hash) => (
          <code key={hash}>{hash}</code>
        ))}
        <div className="testnet-links">
          {state && (
            <a
              href={transactionUrl('testnet', state.outPoint.txHash)}
              target="_blank"
              rel="noreferrer"
            >
              {t('查看状态单元', 'View State Cell')} #{state.outPoint.index} ↗
            </a>
          )}
          {deploymentTxHash && (
            <a href={transactionUrl('testnet', deploymentTxHash)} target="_blank" rel="noreferrer">
              {t('查看合约部署交易', 'View deployment transaction')} #{deploymentIndex} ↗
            </a>
          )}
        </div>
        <div className="between">
          <a href="?source=mock">{t('切换到演示', 'Open demo')}</a>
          {!!error && (
            <button className="retry" onClick={refresh} disabled={!!stage}>
              {t('重新加载', 'Reload')}
            </button>
          )}
        </div>
      </div>
    </main>
  )
}
