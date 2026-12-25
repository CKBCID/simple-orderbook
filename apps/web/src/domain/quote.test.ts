import { describe, expect, it } from 'vitest'
import { type Draft, estimate, formatUnits, parseUnits } from './quote'

const balances = { CKB: 2400n * 10n ** 8n, xUDT: 4000n * 10n ** 18n }
const initial: Draft = {
  price: '1.0010',
  pay: 'xUDT',
  input: { asset: 'CKB', value: '500' },
  slippageBps: 50,
}
const preview = (changes: Partial<Draft> = {}) => estimate({ ...initial, ...changes }, balances, 3)

describe('fixed-point input', () => {
  it('round-trips all 18 decimal places without using floating point', () => {
    const amount = '1234.567890123456789123'
    const units = parseUnits(amount, 18)
    expect(units).toBe(1234567890123456789123n)
    expect(formatUnits(units!, 18)).toBe(amount)
  })

  it('supports intermediate decimal typing and rejects ambiguous or excessive precision', () => {
    expect(parseUnits('1.', 8)).toBe(100000000n)
    expect(parseUnits('.00000001', 8)).toBe(1n)
    for (const value of ['', '.', '-1', '1e3', '0.000000001', '2.3.4', '9'.repeat(100)]) {
      expect(parseUnits(value, 8)).toBeNull()
    }
  })
})

describe('full-fill estimates', () => {
  it('converts 8-decimal quote amounts using integer arithmetic at 8-decimal prices', () => {
    const calc = (changes: Partial<Draft>) => estimate({ ...initial, ...changes }, null, 3, 8)
    const input = { asset: 'xUDT', value: '1' } as const
    const buy = calc({ input, price: '3' })
    expect(buy.gross).toEqual({ CKB: 33333333n, xUDT: 100000000n })
    const sell = calc({ input, price: '3', pay: 'CKB' })
    expect(sell.gross).toEqual({ CKB: 33333334n, xUDT: 100000002n })
    expect(sell.fee).toBe(300000n)
    expect(calc({ input: { ...input, value: '0.000000001' } }).error).toBeTruthy()
    expect(calc({ input: { asset: 'CKB', value: '1' }, price: '0.00000001' }).gross.xUDT).toBe(1n)
    expect(
      calc({ input: { asset: 'CKB', value: '1.00000001' }, price: '0.5', pay: 'CKB' }).gross.xUDT,
    ).toBe(50000000n)
  })

  it('charges the fee on the asset received and applies slippage to the net', () => {
    const result = preview()
    expect(result.fields).toEqual({ CKB: '500', xUDT: '500.50' })
    expect(result.fee).toBe(150000000n)
    expect(result.net).toBe(49850000000n)
    expect(result.minimum).toBe(49600750000n)
    expect(result.error).toBe('')
  })

  it('keeps xUDT per CKB as the unit when selling CKB', () => {
    const result = preview({ pay: 'CKB', price: '0.9990' })
    expect(result.fields.xUDT).toBe('499.50')
    expect(formatUnits(result.net, 18)).toBe('498.0015')
  })

  it('preserves the last edited amount across changes to the limit', () => {
    const input = { asset: 'xUDT', value: '100.10' } as const
    expect(preview({ input }).fields.CKB).toBe('100')
    expect(preview({ input, price: '2.002' }).fields).toEqual({ CKB: '50', xUDT: '100.10' })
    expect(preview({ price: '0.998' }).fields).toEqual({ CKB: '500', xUDT: '499.00' })
  })

  it('floors a quote budget but rounds up the CKB required for a desired output', () => {
    const input = { asset: 'xUDT', value: '1' } as const
    expect(preview({ input, price: '3' }).fields.CKB).toBe('0.33333333')
    const sell = preview({ input, price: '3', pay: 'CKB' })
    expect(sell.fields.CKB).toBe('0.33333334')
    expect(formatUnits(sell.gross.xUDT, 18)).toBe('1.00000002')
  })

  it('handles one shannon and fees rounded down to zero', () => {
    const input = { asset: 'CKB', value: '0.00000001' } as const
    const result = preview({ input, price: '1' })
    expect(result.fee).toBe(0n)
    expect(result.net).toBe(1n)
    expect(result.minimum).toBe(0n)
    expect(estimate(initial, balances, 0).net).toBe(50000000000n)
  })

  it('prevents previews with invalid prices, insufficient funds or zero delivery', () => {
    expect(preview({ price: '0' }).error).toBeTruthy()
    expect(preview({ price: '0.123456789' }).error).toBeTruthy()
    expect(preview({ input: { asset: 'xUDT', value: '0.000000001' } }).error).toBeTruthy()
    expect(preview({ input: { asset: 'xUDT', value: '4000' } }).error).toBe('')
    expect(
      preview({ input: { asset: 'xUDT', value: '4000.000000000000000001' } }).error,
    ).toBeTruthy()
    expect(
      preview({ pay: 'CKB', input: { asset: 'CKB', value: '2400.00000001' } }).error,
    ).toBeTruthy()
  })
})
