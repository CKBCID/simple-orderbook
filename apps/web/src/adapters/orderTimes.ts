import { ckbRpc, quantity } from './ckb'

// Header lookups are optional metadata. Keep them off the wallet and signing paths.
export function orderTimeReader(url: string) {
  const cache = new Map<bigint, { iso: string; expires: number }>()
  return async (heights: readonly bigint[], signal: AbortSignal) => {
    const rpc = ckbRpc(url, AbortSignal.any([signal, AbortSignal.timeout(12000)]))
    const result = new Map<bigint, string>()
    const wanted = new Set(heights)
    for (const [height, entry] of cache) {
      if (!wanted.has(height) || entry.expires <= Date.now()) cache.delete(height)
      else result.set(height, entry.iso)
    }
    const queue = [...wanted].filter((height) => !result.has(height))
    async function worker() {
      while (queue.length) {
        signal.throwIfAborted()
        const height = queue.pop()!
        try {
          const header = await rpc.call<{ number: string; timestamp: string } | null>(
            'get_header_by_number',
            '0x' + height.toString(16),
          )
          if (!header || quantity(header.number) !== height) continue
          const iso = new Date(Number(quantity(header.timestamp))).toISOString()
          signal.throwIfAborted()
          cache.set(height, { iso, expires: Date.now() + 300_000 })
          result.set(height, iso)
        } catch {
          // Retry missing or malformed headers on the next snapshot.
          signal.throwIfAborted()
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker))
    return result
  }
}
