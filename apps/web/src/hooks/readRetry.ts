import { TestnetSetupError } from '../adapters/testnet'

export function abortedRead(signal: AbortSignal) {
  return signal.aborted
}

export function transientReadError(error: unknown) {
  if (error instanceof TestnetSetupError) return false
  const name = error instanceof Error ? error.name : ''
  const message = error instanceof Error ? error.message : String(error ?? '')
  if (name === 'AbortError' || name === 'TimeoutError') return true
  if (error instanceof TypeError) {
    return /^(failed to fetch|fetch failed|fetch$|load failed|network ?error|network request failed)\b/i.test(
      message,
    )
  }
  return /indexer moved|indexed block|failed to fetch|network|rpc failed|http 5\d\d|timeout|unavailable|temporar/i.test(
    message,
  )
}
