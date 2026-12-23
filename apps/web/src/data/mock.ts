// Decimal strings are display units. The demo uses testnet example transactions
// for wallet links. The order amounts, ownership and executions are simulated.
interface SampleCell {
  txHash: string
  index: number
  block: number
  side: 'bid' | 'ask'
  price: string
  amount: string
  slippageBps: number
  mine?: boolean
  placedAt?: string
  residual?: { sequence: number; orderTime: number; history: typeof partialBid }
}

export const mockMarket = {
  network: 'CKB 测试网',
  // Fixture identities only. No deployed Process or token is referenced.
  networkId: 'mock-testnet',
  processTypeHash: '0x' + 'aa'.repeat(32),
  baseTypeHash: '0x' + '00'.repeat(32),
  quoteTypeHash: '0x' + 'dd'.repeat(32),
  timeoutBlocks: 25,
  networkFee: '0.00001',
  address: 'ckt1…7q2x',
  available: { CKB: '2400', xUDT: '4000' },
  feePermille: 3,
  last: '1.0000',
  previous: '0.9990',
  exampleSize: '500',
  occupied: { bid: '336', ask: '287' },
  tip: 17184296,
}

const partialBid = {
  orderOutPoint: { txHash: '0x' + '11'.repeat(32), index: 0 },
  limitPrice: '0.9980',
  originalInput: '499',
  remainingInput: '299.4',
  filledBase: '200',
}

// A bid holds xUDT and an ask offers free CKB. The same set feeds both views.
export const mockCells: readonly SampleCell[] = [
  {
    txHash: '0xc5fbe9b748155c650d7523e4842e86de1545ef2a07fcb22cfc976e278f0c3e4f',
    index: 3,
    block: 17184295,
    placedAt: '2025-05-14T03:55:48Z',
    side: 'bid',
    price: '0.9980',
    amount: partialBid.remainingInput,
    slippageBps: 50,
    mine: true,
    residual: { sequence: 1, orderTime: 17184280, history: partialBid },
  },
  {
    txHash: '0x07ab3221ef6eda4343cb50b6514b395e18838f08a01478e3265ef48c2f9ff06c',
    index: 2,
    block: 17184248,
    placedAt: '2025-05-14T03:52:16Z',
    side: 'ask',
    price: '1.0040',
    amount: '400',
    slippageBps: 50,
    mine: true,
  },
  // Multiple outputs of one transaction have distinct OutPoints.
  ...[
    ['1.0010', '500'],
    ['1.0020', '600'],
    ['1.0030', '700'],
    ['1.0050', '800'],
  ].map(([price, amount], index) => ({
    txHash: '0x7bd988089aa9f82a214d902bc75fe8d985b481dbdb1013c78c488303e2354ebc',
    index,
    block: 17184292,
    side: 'ask' as const,
    price,
    amount,
    slippageBps: 10,
  })),
  ...[
    ['0.9990', '799.2'],
    ['0.9980', '199.6'],
    ['0.9970', '897.3'],
    ['0.9960', '597.6'],
    ['0.9950', '447.75'],
  ].map(([price, amount], index) => ({
    txHash: '0xf80cc0a69d06192794bab5212568af9a74cb5d45a154e441667948c67fd8935d',
    index,
    block: 17184290,
    side: 'bid' as const,
    price,
    amount,
    slippageBps: 100,
  })),
]

// Each simulated settlement has one match: state, ask payout, bid payout,
// then any residual (the first bid above). Real batches can combine payouts.
export const mockTrades = [
  {
    txHash: mockCells[0].txHash,
    payoutIndex: 2,
    fillIndex: 0,
    block: mockCells[0].block,
    confirmedAt: '2025-05-14T03:57:29Z',
    history: partialBid,
    side: 'bid',
    price: '0.9980',
    size: '200',
    quote: '199.6',
    fee: '0.6',
  },
  {
    txHash: '0x92bb60212071eb6e654e082cf4286a248c7e2f271faf664dd835aa2934c341d2',
    payoutIndex: 1,
    fillIndex: 0,
    block: 17184291,
    confirmedAt: '2025-05-14T03:57:11Z',
    history: {
      orderOutPoint: { txHash: '0x' + '22'.repeat(32), index: 0 },
      limitPrice: '1.0020',
      originalInput: '120.5',
      remainingInput: '0',
      filledBase: '120.5',
    },
    side: 'ask',
    price: '1.0020',
    size: '120.5',
    quote: '120.741',
    fee: '0.362223',
  },
  {
    txHash: '0x12a74f12c69f86a7182999eb4258fc0d6765cf3a3c47efce185ce35e8514fd2e',
    payoutIndex: 2,
    fillIndex: 0,
    block: 17183762,
    confirmedAt: '2025-05-14T02:48:31Z',
    history: {
      orderOutPoint: { txHash: '0x' + '33'.repeat(32), index: 0 },
      limitPrice: '0.9970',
      originalInput: '348.95',
      remainingInput: '0',
      filledBase: '350',
    },
    side: 'bid',
    price: '0.9970',
    size: '350',
    quote: '348.95',
    fee: '1.05',
  },
] as const
