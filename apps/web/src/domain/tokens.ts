// Full type script hashes from the testnet xUDT deployment. The Process
// pins the same hashes and precisions in simple-orderbook-policy/price.rs.
export const testnetXudt = '0x25c29dc317811a6f6f3985a7a9ebc4838bd388d19d0feeecf0bcd60f6c0975bb'
const tokens = new Map([
  [
    '0xc4949ac9b3b322e1b35e87848e8013f69818d7a487bf0e135fc8cb94ba01d9d4',
    {
      symbol: 'DOSOPEOPLE',
      args: '0xbf906d29291d84b5f274a4388e19ef1875dfcdc7179f4a6e6992732f28cdf3dc',
    },
  ],
  [
    '0xd7532c00fd0928bd9c9132e16d827de036d38148319bc2bf47447eb70d39037f',
    { symbol: 'STT', args: '0xa64698de85da2d94cad8853f32e085a53f6bb8e30d1da91ffb9f6d052f132585' },
  ],
  [
    '0x4836629b460364887cfe2286e8b02b4a8c7f4ad8e5643faea9de89f49449cb6c',
    { symbol: 'BTTT', args: '0x7f4417b26f803ed049dc1d8cff0d244bad45852fc20ce9282317461f7adcf68d' },
  ],
  [
    '0xc6c701cc09545cff87294c900f8a8d5e5ca02ab4ab6fa407c3338042df03ec0a',
    { symbol: 'ABC', args: '0xc8dad273c2551fcabe9a9a2840daa7a2d858b7b591f1a666596a8e2571da0d7a' },
  ],
])

export function testnetTypeScript(hash: string) {
  const token = tokens.get(hash)
  return token && { code_hash: testnetXudt, hash_type: 'type' as const, args: token.args }
}

export function tokenFor(hash: string) {
  const symbol = tokens.get(hash)?.symbol
  return symbol
    ? { symbol, decimals: 8, testnetType: true }
    : { symbol: 'xUDT', decimals: 18, testnetType: false }
}
