/** Estimates for a single full fill at the entered limit, in minimum units. */
export type Asset = 'CKB' | 'xUDT'
export type Balances = Readonly<Record<Asset, bigint>>
export interface Draft {
  pay: Asset
  price: string
  // Keep only the last edited amount. Repricing always preserves this field.
  input: { asset: Asset; value: string }
  slippageBps: number
}

export const decimals = { CKB: 8, xUDT: 18 } as const
export const PRICE_DECIMALS = 8
const QUOTE_FACTOR = 10n ** BigInt(decimals.xUDT - decimals.CKB - PRICE_DECIMALS)
const MAX_U128 = (1n << 128n) - 1n

export function parseUnits(text: string, places: number): bigint | null {
  // A u128 has at most 39 digits. Bound pasted input before parsing a BigInt.
  if (text.length > 40) return null
  if (!/^(?:\d+\.?\d*|\.\d+)$/.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  if (fraction.length > places) return null
  return BigInt(whole + fraction.padEnd(places, '0'))
}

export function formatUnits(value: bigint, places: number, minimum = 0, group = false) {
  const scale = 10n ** BigInt(places)
  const whole = value / scale
  const fraction = (value % scale)
    .toString()
    .padStart(places, '0')
    .replace(/0+$/, '')
    .padEnd(minimum, '0')
  return (
    (group ? whole.toLocaleString('en-US') : whole.toString()) + (fraction ? '.' + fraction : '')
  )
}

export function describe(value: bigint, asset: Asset) {
  return formatUnits(value, decimals[asset], 2, true) + ' ' + asset
}

export const priceText = (price: bigint) => formatUnits(price, PRICE_DECIMALS, 4)

export const otherAsset = (asset: Asset): Asset => (asset === 'CKB' ? 'xUDT' : 'CKB')

export function baseForQuote(amount: bigint, price: bigint, roundUp = false) {
  const rate = price * QUOTE_FACTOR
  return rate > 0n ? (amount + (roundUp ? rate - 1n : 0n)) / rate : 0n
}

export function estimate(draft: Draft, balances: Balances | null, feePermille: number) {
  const { pay, input, slippageBps } = draft
  const receive = otherAsset(pay)
  const price = parseUnits(draft.price, PRICE_DECIMALS) ?? 0n
  const rate = price * QUOTE_FACTOR
  const amount = parseUnits(input.value, decimals[input.asset]) ?? 0n

  // A quote budget buys whole shannons, while a desired quote output requires
  // rounding the CKB input up. A binding buyer spends any sub-shannon dust.
  let base = amount
  if (input.asset === 'xUDT') {
    base = baseForQuote(amount, price, pay === 'CKB')
  }
  const quote = input.asset === 'xUDT' && pay === 'xUDT' ? amount : base * rate
  const gross = { CKB: base, xUDT: quote }
  const fee = (gross[receive] * BigInt(feePermille)) / 1000n
  const net = gross[receive] - fee
  const minimum = (net * BigInt(10000 - slippageBps)) / 10000n

  let error = ''
  if (!price || !amount) error = '请检查金额和限价'
  else if (!base) error = '金额不足以兑换最小单位'
  else if (balances && gross[pay] > balances[pay]) error = '可用余额不足'
  // Rust price.rs checks the scaled product before dividing by PRICE_SCALE.
  else if (quote * 10n ** BigInt(PRICE_DECIMALS) > MAX_U128) error = '金额超出可计算范围'

  const fields = {
    CKB: base && price ? formatUnits(base, decimals.CKB) : '',
    xUDT: quote && price ? formatUnits(quote, decimals.xUDT, 2) : '',
  }
  fields[input.asset] = input.value
  return { price, pay, receive, fields, gross, feePermille, fee, net, minimum, error }
}

export type Estimate = ReturnType<typeof estimate>
