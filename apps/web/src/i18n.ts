import { createContext, useContext } from 'react'

export type Language = 'zh-CN' | 'en'

export const LanguageContext = createContext<Language>('zh-CN')

export function useLanguage() {
  const en = useContext(LanguageContext) === 'en'
  return { en, t: (zh: string, english: string) => en ? english : zh }
}

export function networkName(network: string, english: boolean) {
  if (english && network === 'CKB 测试网') return 'CKB Testnet'
  if (english && network === 'CKB 主网') return 'CKB Mainnet'
  return network
}
