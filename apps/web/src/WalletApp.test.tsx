import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import WalletApp from './WalletApp'
import { useWallet } from './components/WalletContext'
import { testRoot } from './testRoot'

const { signer, disconnect, createWallet } = vi.hoisted(() => ({
  signer: { isConnected: vi.fn() },
  disconnect: vi.fn(),
  createWallet: vi.fn(),
}))
vi.mock('@ckb-ccc/connector-react', () => ({
  ccc: {
    ClientPublicTestnet: { open: () => ({ value: {} }) },
    Provider: ({ children }: React.PropsWithChildren) => children,
    useSigner: () => signer,
    useCcc: () => ({ disconnect }),
  },
}))
vi.mock('./adapters/feeRate', () => ({ createFeeRateCache: () => ({ start: vi.fn() }) }))
vi.mock('./adapters/testnet', () => ({ createTestnetAdapterFromEnv: vi.fn() }))
vi.mock('./adapters/wallet', () => ({ createTradingWallet: createWallet }))
let wallet: ReturnType<typeof useWallet>
vi.mock('./App', () => ({
  App() {
    wallet = useWallet()
    return null
  },
}))

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('leaves a locked wallet idle until visible focus and ignores a late connection after disconnect', async () => {
  vi.useFakeTimers()
  const root = testRoot()
  signer.isConnected.mockResolvedValue(false)
  await root.render(<WalletApp />)
  await act(async () => { await vi.advanceTimersByTimeAsync(14400) })
  expect(wallet?.failed).toBe(true)
  expect(signer.isConnected).toHaveBeenCalledTimes(9)
  await act(async () => { await vi.advanceTimersByTimeAsync(60000) })
  expect(signer.isConnected).toHaveBeenCalledTimes(9)
  expect(wallet?.connecting).toBe(false)
  Object.assign(document, { visibilityState: 'hidden' })
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(signer.isConnected).toHaveBeenCalledTimes(9)
  Object.assign(document, { visibilityState: 'visible' })
  let unlock!: () => void
  signer.isConnected.mockReturnValue(new Promise<boolean>((resolve) => {
    unlock = () => resolve(true)
  }))
  await act(async () => { window.dispatchEvent(new Event('focus')) })
  expect(wallet?.connecting).toBe(true)
  expect(signer.isConnected).toHaveBeenCalledTimes(10)
  act(() => wallet?.disconnect())
  expect(disconnect).toHaveBeenCalledOnce()
  await act(async () => unlock())
  expect(createWallet).not.toHaveBeenCalled()
  expect(wallet?.connecting).toBe(false)
  expect(wallet?.connected).toBe(false)
  root.unmount()
})
