# Test binaries

## `xudt`

Official xUDT RISC-V binary (mainnet = testnet), used as the **type** script of
the xUDT cells in the guest-level e2e tests (`tests/src/e2e.rs`). The orderbook
policy only accepts the standard xUDT type script
(`cid_protocol::is_standard_xudt` → `XUDT_CODE_HASH` + `Data1`), so the real
binary has to be present — an always-success stand-in would not exercise xUDT
amount conservation.

- Source: `tests/binaries/xudt` in
  [CKBCID/ckb-common-intention-dispatcher](https://github.com/CKBCID/ckb-common-intention-dispatcher)
  (vendored there from `skills/cinnabar-agent/binaries/xudt`).
- `sha256`: `e9b92e5783f692f6ee99ca20eeda5f3da282e0f4010eb4fbd3db4e3058239349`

`fixture::xudt_binary` asserts `blake2b_256(binary) == cid_protocol::XUDT_CODE_HASH`
on every run, so a swapped or corrupted file fails loudly instead of silently
changing what the tests prove.
