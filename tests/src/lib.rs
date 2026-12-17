//! Guest-level end-to-end tests for the orderbook Process.
//!
//! Every test drives the **real RISC-V guest**: `Process.handle` +
//! `Process.assemble` run in the offline SSRI executor, and the transaction
//! they return is then verified in a native CKB-VM with the same guest as the
//! Process **lock**.
//!
//! Not a default workspace member — plain `cargo test` at the root stays
//! host-only. Build the guest first, then:
//!
//! ```bash
//! make -C contracts/simple_orderbook build
//! cargo test -p simple-orderbook-tests
//! ```

#[cfg(test)]
mod e2e;
#[cfg(test)]
mod fixture;
