import { createContext, useContext } from 'react'

import type { Stage } from '../domain/progress'

interface WalletControls {
  stage?: Stage
  connect: () => void
  disconnect: () => void
  connected: boolean
  connecting: boolean
  failed: boolean
  failReason?: string
}
export const WalletContext = createContext<WalletControls | null>(null)
export function useWallet() {
  return useContext(WalletContext)
}
