//! Process SDK wrappers over ckb-ssri-std host queries (mockable in the offline VM).
//!
//! Backend authors: implement the same syscall numbers / encodings documented in
//! the dispatcher `docs/ssri-backend-interface.md` (ckb-ssri-std catalog + CID
//! `get_transaction` extension).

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
use serde::{Deserialize, Serialize};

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

/// CID host extension: serde_molecule `TransactionQueryResult` by tx hash
/// (syscall 2377, same register layout and `syscall_load` convention as
/// `get_header`). Served by the offline SSRI executor and the CID backend
/// host.
pub const SYS_GET_TRANSACTION: u64 = 2377;

/// Must match `cid_process_executor::TransactionQueryResult`.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct TransactionQueryResult {
    pub block_number: u64,
    pub transaction: Vec<u8>,
}

/// Upper bound on a host-returned transaction before the guest allocates.
pub const MAX_TRANSACTION_BYTES: usize = 512 * 1024;

/// Syscall errno for transient host/RPC failure (`HostQueryError::Unavailable`).
pub const ERRNO_HOST_FAILURE: u64 = 5;
/// Syscall errno for item missing.
pub const ERRNO_ITEM_MISSING: u64 = 2;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GetTxError {
    /// Unknown / not committed.
    Missing,
    /// Transient host failure or undecodable / oversized payload.
    Failed,
}

enum LoadResult {
    Ok(usize),
    LengthNotEnough(usize),
    Err(u64),
}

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

fn syscall_get_transaction(buf: &mut [u8], hash: &[u8; 32]) -> LoadResult {
    let mut actual = buf.len();
    let errno = unsafe { ecall_load(buf, hash, &mut actual) };
    match errno {
        0 if actual > buf.len() => LoadResult::LengthNotEnough(actual),
        0 => LoadResult::Ok(actual),
        other => LoadResult::Err(other),
    }
}

fn decode_tx_result(bytes: &[u8]) -> Result<TransactionQueryResult, GetTxError> {
    serde_molecule::from_slice(bytes, false).map_err(|_| GetTxError::Failed)
}

/// Creating transaction of a cell, as a [`TransactionQueryResult`].
///
/// - [`GetTxError::Missing`] when the host does not know it (`ItemMissing`)
/// - [`GetTxError::Failed`] on transient RPC failure, bad encoding, or when the
///   returned payload exceeds [`MAX_TRANSACTION_BYTES`]
pub fn get_transaction(tx_hash: &[u8; 32]) -> Result<TransactionQueryResult, GetTxError> {
    let mut buf = [0u8; 4096];
    match syscall_get_transaction(&mut buf, tx_hash) {
        LoadResult::Ok(len) => decode_tx_result(&buf[..len]),
        LoadResult::LengthNotEnough(needed) => {
            if needed == 0 || needed > MAX_TRANSACTION_BYTES {
                return Err(GetTxError::Failed);
            }
            let mut data = alloc::vec![0u8; needed];
            match syscall_get_transaction(&mut data, tx_hash) {
                LoadResult::Ok(len) => {
                    if len != needed {
                        return Err(GetTxError::Failed);
                    }
                    data.truncate(len);
                    decode_tx_result(&data)
                }
                LoadResult::LengthNotEnough(_) => Err(GetTxError::Failed),
                LoadResult::Err(e) => Err(map_errno(e)),
            }
        }
        LoadResult::Err(e) => Err(map_errno(e)),
    }
}

fn map_errno(errno: u64) -> GetTxError {
    if errno == ERRNO_ITEM_MISSING {
        GetTxError::Missing
    } else {
        GetTxError::Failed
    }
}
