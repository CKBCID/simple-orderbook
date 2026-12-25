import { ccc } from '@ckb-ccc/connector-react'
import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import { App } from './App'
import type { Stage } from './domain/progress'
import type { Language } from './i18n'
import { createTestnetAdapterFromEnv } from './adapters/testnet'
import { createFeeRateCache } from './adapters/feeRate'
import { createTradingWallet, type TradingWallet } from './adapters/wallet'
import { WalletContext } from './components/WalletContext'

const env: Record<string, string | undefined> = import.meta.env
const owner = ccc.ClientPublicTestnet.open({
  urls: [env.VITE_CKB_RPC_URL || 'https://testnet.ckb.dev/rpc'],
})
const feeRates = createFeeRateCache(owner.value)
const clients = [{ name: 'CKB Testnet', client: owner.value }]
if (import.meta.hot) import.meta.hot.dispose(() => void owner.dispose())

function ConnectedApp({ onLanguageChange }: { onLanguageChange: (language: Language) => void }) {
  const selectedSigner = ccc.useSigner()
  const [disconnecting, setDisconnecting] = useState(false)
  const signer = disconnecting ? undefined : selectedSigner
  const [watchAddress, setWatchAddress] = useState<string | undefined>(env.VITE_WATCH_ADDRESS)
  useLayoutEffect(() => {
    if (!selectedSigner) setDisconnecting(false)
  }, [selectedSigner])
  const { open, disconnect } = ccc.useCcc()
  const [stage, setStage] = useState<Stage>('address')
  const [connection, setConnection] = useState<{
    signer: ccc.Signer
    wallet?: TradingWallet
    failReason?: string
  }>()
  useLayoutEffect(() => {
    let active = true
    setConnection(undefined)
    if (signer) {
      createTradingWallet(
        signer,
        () => active,
        feeRates,
        (step) => {
          if (active) setStage(step)
        },
      ).then(
        (wallet) => {
          if (active) {
            setWatchAddress(undefined)
            setConnection({ signer, wallet })
          }
        },
        (error: unknown) => {
          if (active)
            setConnection({
              signer,
              failReason: error instanceof Error ? error.message : undefined,
            })
        },
      )
    }
    return () => {
      active = false
    }
  }, [signer])
  const wallet = connection?.signer === signer ? connection?.wallet : undefined
  const adapter = useMemo(
    () => createTestnetAdapterFromEnv({ ...env, VITE_WATCH_ADDRESS: watchAddress }, wallet),
    [wallet, watchAddress],
  )
  return (
    <WalletContext.Provider
      value={{
        connect: open,
        disconnect: () => {
          setDisconnecting(true)
          disconnect()
        },
        stage,
        connected: !!wallet,
        connecting: !!signer && connection?.signer !== signer,
        failed: !!signer && connection?.signer === signer && !wallet,
        failReason: connection?.signer === signer ? connection?.failReason : undefined,
      }}
    >
      <App adapter={adapter} onLanguageChange={onLanguageChange} />
    </WalletContext.Provider>
  )
}

export default function WalletApp() {
  const [language, setLanguage] = useState<Language>('zh-CN')
  useEffect(() => feeRates.start(), [])
  return (
    <ccc.Provider
      name="Orderbook"
      defaultClient={owner.value}
      clientOptions={clients}
      locale={language === 'en' ? 'en' : 'zh-Hans'}
    >
      <ConnectedApp onLanguageChange={setLanguage} />
    </ccc.Provider>
  )
}
