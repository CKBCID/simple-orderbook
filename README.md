# simple-orderbook

CID Process example renamed for the orderbook workstream. On-chain lock + SSRI
handlers follow the redesigned Process interface:

`Process.init_state` / `new_context` / `batch` / `handle` / `assemble`

| Path | Role |
|------|------|
| `contracts/simple_orderbook/` | RISC-V Process **lock** + SSRI (`new_context` / `batch` / `handle` / `assemble`, plus `init_state`) |
| `crates/simple-orderbook-policy/` | Process-owned business policy (deposit floor, fee, classification, lock args) |

Codecs for `batch` / `handle` / round context use `serde_molecule` (Process-internal).
The sequencer treats context as opaque bytes.

## Build

```bash
make -C contracts/simple_orderbook prepare
# release binary → build/release/simple_orderbook
make -C contracts/simple_orderbook build
```

## Test (host)

```bash
cargo test -p simple-orderbook-policy
```

## Next steps

1. Customize `crates/simple-orderbook-policy` (deposit minimum, fee rate, asset rules).
2. Adjust SSRI / Verify in `contracts/simple_orderbook/src/` as needed (orderbook matching lives in `handle` / `assemble` context).
3. `cid process build`, then `cid process deploy --contract simple_orderbook --tag v0.1.0`.
4. `cid process state create --contract simple_orderbook --tag v0.1.0` to mint the state cell
   (`Process.init_state` supplies initial data). Point `processTypeHash` /
   `--process-type-hash` at the printed state TYPE_ID script hash.

See **AGENTS.md** for the Process SSRI interface and on-chain verification expectations.
