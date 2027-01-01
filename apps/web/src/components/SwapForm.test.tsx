import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Draft } from '../domain/quote'
import type { OrderRequest } from '../domain/market'
import { testRoot } from '../testRoot'
import { useSwapSubmission } from './SwapForm'

afterEach(() => vi.unstubAllGlobals())

it('blocks only successful submissions until an edit, including a round trip', async () => {
  const root = testRoot()
  const place = vi.fn().mockRejectedValueOnce(new Error('Rejected')).mockResolvedValue(undefined)
  let form!: ReturnType<typeof useSwapSubmission>
  function Probe({ draft }: { draft: Draft }) {
    form = useSwapSubmission(draft, place)
    return null
  }
  const draft: Draft = {
    pay: 'CKB', price: '1', input: { asset: 'CKB', value: '10' }, slippageBps: 50,
  }
  const request: OrderRequest = {
    address: 'wallet', marketId: 'pair', pay: 'CKB', amount: 1000000000n,
    price: 100000000n, slippageBps: 50, feePermille: 3,
  }
  await root.render(<Probe draft={draft} />)
  await expect(form.onPlace(request)).rejects.toThrow('Rejected')
  expect(form.submitted).toBe(false)
  await act(() => form.onPlace(request))
  await root.render(<Probe draft={draft} />)
  expect(form.submitted).toBe(true)
  await root.render(<Probe draft={{ ...draft, price: '2' }} />)
  await root.render(<Probe draft={draft} />)
  expect(form.submitted).toBe(false)
  root.unmount()
})
