const market = ['network', 'market', 'orders', 'verify', 'depth'] as const
export const flows = {
  startup: ['module', ...market],
  market,
  wallet: ['address', 'deployment', 'balance', 'verify'],
  history: ['state', 'settlements'],
  preview: ['rate', 'build', 'fee'],
  refund: ['recheck', 'cell', 'reclaim', 'fee'],
  place: ['recheck', 'build', 'fee', 'sign', 'send'],
  cancel: ['recheck', 'cell', 'reclaim', 'fee', 'sign', 'send'],
  confirmation: ['send', 'confirm', 'index'],
} as const
export type Flow = keyof typeof flows
export type Stage = (typeof flows)[Flow][number]
export type Report = (stage: Stage) => void
