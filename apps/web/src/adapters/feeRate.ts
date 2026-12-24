import type { ccc } from '@ckb-ccc/core'

// One cache per RPC client, shared across markets and CCC sessions. The
// fee *rate* is public. The fee for an individual transaction is never cached.
export function createFeeRateCache(client: Pick<ccc.Client, 'getFeeRate'>) {
  const interval = 30_000
  let latest: { rate: bigint; at: number } | undefined
  let pending: Promise<bigint> | undefined
  function refresh() {
    pending ??= client
      .getFeeRate()
      .then((rate) => {
        latest = { rate, at: Date.now() }
        return rate
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
  function poll() {
    // Do not block market rendering or discard a recent successful read.
    void refresh().catch(() => {})
  }
  return {
    start() {
      poll()
      const timer = setInterval(poll, interval)
      return () => clearInterval(timer)
    },
    async get() {
      if (latest && Date.now() - latest.at < 2 * interval) return latest.rate
      return refresh()
    },
  }
}
