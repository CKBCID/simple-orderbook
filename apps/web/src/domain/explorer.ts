// A network label is display data, never a URL supplied by an adapter.
export function transactionUrl(network: string, hash: string): string | undefined {
  if (!/^0x[0-9a-f]{64}$/i.test(hash)) return
  switch (network.toLowerCase()) {
    case 'ckb 测试网':
    case 'ckb testnet':
    case 'testnet':
      return 'https://testnet.explorer.nervos.org/transaction/' + hash
    case 'ckb 主网':
    case 'ckb mainnet':
    case 'mainnet':
      return 'https://explorer.nervos.org/transaction/' + hash
  }
}
