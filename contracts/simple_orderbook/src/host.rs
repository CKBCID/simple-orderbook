//! Process SDK wrappers over ckb-ssri-std host queries (mockable in the offline VM).
//!
//! Backend authors: implement the same syscall numbers / encodings documented in
//! `docs/ssri-backend-interface.md` (ckb-ssri-std catalog).

#![allow(dead_code)] // SDK surface for Process authors / future assemble paths

extern crate alloc;

use crate::ProcessError;
use alloc::vec::Vec;
use ckb_ssri_std::high_level::{
    find_cell_by_out_point, find_cell_data_by_out_point, get_block_hash, get_cells,
    get_header_by_number,
};
use ckb_ssri_std::indexer::{Order, SearchKey};
use ckb_std::ckb_types::packed::{Byte32, CellOutput, Header, OutPoint};

/// Cell loaded from the SSRI host by out point.
#[derive(Clone, Debug)]
pub struct HostCell {
    pub output: CellOutput,
    pub data: Vec<u8>,
}

pub fn get_cell_by_out_point(out_point: &OutPoint) -> Result<HostCell, ProcessError> {
    let output =
        find_cell_by_out_point(out_point.clone()).map_err(|_| ProcessError::HostQueryFailed)?;
    let data = find_cell_data_by_out_point(out_point.clone())
        .map_err(|_| ProcessError::HostQueryFailed)?;
    Ok(HostCell { output, data })
}

/// Indexer `get_cells` with explicit order and opaque cursor.
///
/// `order` is [`Order::Asc`] / [`Order::Desc`]. `last_cursor` is an opaque
/// indexer cursor of arbitrary length (empty = first page); pass through
/// `Pagination.last_cursor` from the previous page unchanged.
pub fn get_cells_by_search_key(
    search_key: &SearchKey,
    order: Order,
    limit: u64,
    last_cursor: &[u8],
) -> Result<ckb_ssri_std::indexer::Pagination, ProcessError> {
    get_cells(search_key, order, limit, last_cursor).map_err(|_| ProcessError::HostQueryFailed)
}

/// Tip / header helpers. Pass the tip height the backend advertises (or a
/// header-dep height from the assemble tx).
pub fn header_by_number(block_number: u64) -> Result<Header, ProcessError> {
    get_header_by_number(block_number).map_err(|_| ProcessError::HostQueryFailed)
}

pub fn block_hash(block_number: u64) -> Result<Byte32, ProcessError> {
    get_block_hash(block_number).map_err(|_| ProcessError::HostQueryFailed)
}

/// CID host extension: packed molecule `Transaction` by tx hash (syscall 2377,
/// same register layout and `syscall_load` convention as `get_header`).
/// Served by the offline SSRI executor and the CID backend host; hosts without
/// it answer with an error, which callers treat as "unknown".
pub const SYS_GET_TRANSACTION: u64 = 2377;

#[cfg(target_arch = "riscv64")]
unsafe fn ecall_load(buf: &mut [u8], hash: &[u8; 32], len: &mut usize) -> u64 {
    let mut a0 = buf.as_mut_ptr() as u64;
    core::arch::asm!(
        "ecall",
        inout("a0") a0,
        in("a1") len as *mut usize as u64,
        in("a2") hash.as_ptr() as u64,
        in("a3") 32u64,
        in("a4") 0u64,
        in("a5") 0u64,
        in("a6") 0u64,
        in("a7") SYS_GET_TRANSACTION,
    );
    a0
}

#[cfg(not(target_arch = "riscv64"))]
unsafe fn ecall_load(_buf: &mut [u8], _hash: &[u8; 32], _len: &mut usize) -> u64 {
    u64::MAX
}

fn syscall_get_transaction(buf: &mut [u8], hash: &[u8; 32]) -> Result<usize, u64> {
    let mut actual = buf.len();
    let errno = unsafe { ecall_load(buf, hash, &mut actual) };
    match errno {
        0 if actual > buf.len() => Err(u64::MAX - 1), // LengthNotEnough marker
        0 => Ok(actual),
        other => Err(other),
    }
}

/// Creating transaction of a cell, as packed molecule `Transaction` bytes.
/// `None` when the host does not know it or the query fails.
pub fn get_transaction(tx_hash: &[u8; 32]) -> Option<Vec<u8>> {
    let mut buf = [0u8; 4096];
    match syscall_get_transaction(&mut buf, tx_hash) {
        Ok(len) => Some(buf[..len].to_vec()),
        Err(e) if e == u64::MAX - 1 => {
            // Learn the real size from the first call.
            let mut probe_len = buf.len();
            let errno = unsafe { ecall_load(&mut buf, tx_hash, &mut probe_len) };
            if errno != 0 || probe_len <= buf.len() {
                return None;
            }
            let mut data = alloc::vec![0u8; probe_len];
            let len = syscall_get_transaction(&mut data, tx_hash).ok()?;
            if len != probe_len {
                return None;
            }
            data.truncate(len);
            Some(data)
        }
        Err(_) => None,
    }
}
