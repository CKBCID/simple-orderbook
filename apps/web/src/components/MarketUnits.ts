import { createContext, useContext } from 'react'
import { type Asset, decimals, formatUnits } from '../domain/quote'
import { tokenFor } from '../domain/tokens'

export const QuoteContext = createContext('')

export function useMarketUnits() {
  const token = tokenFor(useContext(QuoteContext))
  const symbols = { CKB: 'CKB', xUDT: token.symbol }
  const places = { CKB: decimals.CKB, xUDT: token.decimals }
  const describe = (value: bigint, asset: Asset) =>
    formatUnits(value, places[asset], 2, true) + ' ' + symbols[asset]
  return { symbols, places, describe }
}
