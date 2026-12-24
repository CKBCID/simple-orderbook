import { transactionUrl } from '../domain/explorer'

// Only pass public transaction fields. Never forward signer objects, witnesses,
// transport errors or RPC URLs. Diagnostics must never change the write result.
export function logTransaction(
  event: 'transaction' | 'broadcast' | 'status' | 'submissionFailed',
  txHash: string | undefined,
  details: () => Record<string, unknown>,
) {
  try {
    console.info('[Orderbook] ' + event, {
      network: 'testnet',
      ...(txHash && { txHash, explorer: transactionUrl('testnet', txHash) }),
      ...details(),
    })
  } catch {
    // Logging can be disabled by the browser or a wallet extension.
  }
}
