# simple-orderbook

CID Process for a CKB ↔ xUDT orderbook. Spec: Notion「CID Orderbook 开发细节 Spec（grill）」.

## Layout

| Path | Role |
|------|------|
| `crates/simple-orderbook-policy/` | Payload v0, state cell, fixed-point price (10^8), matching, fees |
| `contracts/simple_orderbook/` | RISC-V Process lock + SSRI (`new_context` / `batch` / `handle` / `assemble` / `init_state`) |

## Grill highlights (2026-12-17)

- Trading pair: state cell lists `[base, quote]` type hashes (CKB = zeros).
- Price: 1 base display = `price / 10^8` quote display; CKB 8 decimals, xUDT 18.
- Slippage on **net** receipt after fees; zero-delivery bump to ≥1 min unit.
- Partial fills with residual sequence; residual `order_time` verified on-chain.
- `handle` argv: context, then Intention list (each Intention includes confirmation height).

## Build / test

```bash
cargo test -p simple-orderbook-policy
make -C contracts/simple_orderbook prepare
make -C contracts/simple_orderbook build
```

Do not deploy unless asked. On-chain tests are testnet only.
