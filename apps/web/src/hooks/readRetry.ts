import { TestnetSetupError } from '../adapters/testnet'

export function abortedRead(signal: AbortSignal) {
  return signal.aborted
}

export function transientReadError(error: unknown) {
  if (error instanceof TestnetSetupError) return false
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (name === 'AbortError' || name === 'TimeoutError') return true
  if (error instanceof TypeError) return true
  return /indexer moved|indexed block|failed to fetch|network|rpc failed|http 5\d\d|timeout|unavailable|temporar/i.test(
    message,
  )
}

export function waitForRetry(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
  })
}
