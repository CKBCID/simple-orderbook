import { describe, expect, it } from 'vitest'
import { TestnetSetupError } from '../adapters/testnet'
import { waitForRetry } from '../waitForRetry'
import { abortedRead, transientReadError } from './readRetry'

describe('market read recovery', () => {
  it('retries timeouts, aborted RPC and moving indexer snapshots', () => {
    expect(transientReadError(new DOMException('The operation was aborted.', 'AbortError'))).toBe(
      true,
    )
    expect(transientReadError(new DOMException('signal timed out', 'TimeoutError'))).toBe(true)
    expect(transientReadError(new TypeError('Failed to fetch'))).toBe(true)
    expect(transientReadError(new Error('Indexer moved during snapshot'))).toBe(true)
    expect(transientReadError(new Error('Cell ahead of indexed block'))).toBe(true)
    expect(transientReadError(new Error('get_cells RPC failed'))).toBe(true)
    expect(transientReadError(new TestnetSetupError('no-state'))).toBe(false)
    expect(transientReadError(new Error('Invalid hash'))).toBe(false)
  })

  it('limits TypeError recovery to transport failures', () => {
    for (const message of [
      'Load failed',
      'NetworkError when attempting to fetch resource.',
      'fetch failed',
      'fetch',
    ]) {
      expect(transientReadError(new TypeError(message))).toBe(true)
    }
    for (const message of [
      'Cannot read properties of undefined',
      'fetch is not a function',
      'Invalid network configuration',
    ]) {
      expect(transientReadError(new TypeError(message))).toBe(false)
    }
  })

  it('treats only the caller abort as a cancelled read', async () => {
    const controller = new AbortController()
    expect(abortedRead(controller.signal)).toBe(false)
    controller.abort()
    expect(abortedRead(controller.signal)).toBe(true)
    await expect(waitForRetry(20, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
})
