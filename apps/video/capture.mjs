// Refresh the measured transaction fields only after both VM assertions pass.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'

const test = 'e2e::partial_fill_preserves_priority_and_verifies_payment_locks'
const log = execFileSync(
  'cargo',
  ['test', '--locked', '-p', 'simple-orderbook-tests', test, '--', '--exact', '--nocapture'],
  { encoding: 'utf8' }
)
process.stdout.write(log)
function fields(pattern) {
  const match = log.match(pattern)
  if (!match) throw new Error('Missing test result for ' + pattern)
  return match.slice(1)
}

const [inputs, outputs] = fields(/capacities \(shannons\): (\[.*?\]) -> (\[.*?\])/).map((x) => JSON.parse(x))
const [stateHash, alice, bob] = fields(/state type hash: (0x[0-9a-f]{64}), user args: \[(\w+)\] \/ \[(\w+)\]/)
const [bytes, minerFee, cellDeps, headerDeps, cycles] = fields(
  /(\d+) bytes, (\d+) shannons, (\d+) cell deps, (\d+) header deps, (\d+) cycles/
).map(Number)
const [rejection] = fields(/redirected payment rejected with exit (\d+)/).map(Number)
const captured = {
  inputs,
  outputs,
  stateHash,
  alice,
  bob,
  bytes,
  minerFee,
  cellDeps,
  headerDeps,
  cycles,
  rejection,
}
writeFileSync(new URL('./src/trace.json', import.meta.url), JSON.stringify(captured, null, 2) + '\n')
