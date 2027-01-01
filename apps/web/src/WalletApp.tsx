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

function permanentWalletError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  return /unsupported|Wrong testnet|data2/i.test(message)
}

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
  const [walletEpoch, setWalletEpoch] = useState(0)
  const [connection, setConnection] = useState<{
    signer: ccc.Signer
    wallet?: TradingWallet
    failReason?: string
  }>()
  useLayoutEffect(() => {
    let active = true
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    setConnection(undefined)
    if (signer) {
      const connect = async (attempt: number) => {
        try {
          if (!(await signer.isConnected())) throw new Error('Wallet is locked or unavailable')
          const wallet = await createTradingWallet(
            signer,
            () => active,
            feeRates,
            (step) => {
              if (active) setStage(step)
            },
          )
          if (!active) return
          setWatchAddress(undefined)
          setConnection({ signer, wallet })
        } catch (error: unknown) {
          if (!active) return
          if (!permanentWalletError(error) && attempt < 8) {
            retryTimer = setTimeout(() => void connect(attempt + 1), 400 * (attempt + 1))
            return
          }
          setConnection({
            signer,
            failReason: error instanceof Error ? error.message : undefined,
          })
        }
      }
      void connect(0)
    }
    return () => {
      active = false
      if (retryTimer) clearTimeout(retryTimer)
    }
  }, [signer, walletEpoch])
  const wallet = connection?.signer === signer ? connection?.wallet : undefined
  const connecting = !!signer && connection?.signer !== signer
  useEffect(() => {
    if (!signer || wallet || connecting) return
    const retry = () => {
      if (document.visibilityState === 'hidden') return
      setWalletEpoch((n) => n + 1)
    }
    const timer = window.setInterval(retry, 2000)
    window.addEventListener('focus', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', retry)
      document.removeEventListener('visibilitychange', retry)
    }
  }, [signer, wallet, connecting])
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
        connecting,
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
