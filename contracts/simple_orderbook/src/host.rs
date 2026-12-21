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

/// CKB `MAX_BLOCK_BYTES` (`597 * 1000`). A committed packed `Transaction`
/// cannot exceed the block that carries it.
pub const MAX_BLOCK_BYTES: usize = 597_000;
/// serde_molecule overhead of `TransactionQueryResult { block_number, transaction }`:
/// table header (12) + `u64` (8) + `Bytes` length prefix (4).
pub const TX_QUERY_RESULT_OVERHEAD: usize = 24;
/// Upper bound on a host-returned `TransactionQueryResult` before the guest
/// allocates. Covers every chain-legal packed transaction plus the wrapper.
pub const MAX_TRANSACTION_BYTES: usize = MAX_BLOCK_BYTES + TX_QUERY_RESULT_OVERHEAD;

/// Syscall errno for transient host/RPC failure (`HostQueryError::Unavailable`).
pub const ERRNO_HOST_FAILURE: u64 = 5;
/// Syscall errno for item missing.
pub const ERRNO_ITEM_MISSING: u64 = 2;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GetTxError {
    /// Unknown / not committed.
    Missing,
    /// Transient host failure or inconsistent load. Guest must abort the round.
    Failed,
    /// History cannot be verified: payload exceeds the chain-legal bound, is
    /// empty, or cannot be decoded. Skip the residual; do not abort matching.
    Unreadable,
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

fn read_u32(bytes: &[u8], offset: usize) -> Result<usize, GetTxError> {
    let end = offset.checked_add(4).ok_or(GetTxError::Unreadable)?;
    let slice = bytes.get(offset..end).ok_or(GetTxError::Unreadable)?;
    Ok(u32::from_le_bytes(slice.try_into().map_err(|_| GetTxError::Unreadable)?) as usize)
}

/// Canonical 2-field `TransactionQueryResult` table:
/// header 12 + `block_number` 8 + `Bytes` length 4 + payload.
///
/// Matches `serde_molecule::from_slice(..., false)` for the host encoder, and
/// rejects any looser table (extra fields, non-canonical offsets, or a
/// `block_number` field that is not exactly 8 bytes).
fn parse_canonical_tx_query(bytes: &[u8]) -> Result<(u64, usize, usize), GetTxError> {
    if bytes.len() < TX_QUERY_RESULT_OVERHEAD || bytes.len() > MAX_TRANSACTION_BYTES {
        return Err(GetTxError::Unreadable);
    }
    let total = read_u32(bytes, 0)?;
    if total != bytes.len() {
        return Err(GetTxError::Unreadable);
    }
    let off_number = read_u32(bytes, 4)?;
    let off_tx = read_u32(bytes, 8)?;
    // first_offset / 4 - 1 == 2 fields ⇒ first offset must be 12.
    if off_number != 12 || off_tx != 20 || bytes.len() < 24 {
        return Err(GetTxError::Unreadable);
    }
    let number_bytes = bytes.get(12..20).ok_or(GetTxError::Unreadable)?;
    let block_number = u64::from_le_bytes(
        number_bytes
            .try_into()
            .map_err(|_| GetTxError::Unreadable)?,
    );
    let tx_len = read_u32(bytes, 20)?;
    let tx_start: usize = 24;
    let tx_end = tx_start.checked_add(tx_len).ok_or(GetTxError::Unreadable)?;
    if tx_len == 0 || tx_end != bytes.len() {
        return Err(GetTxError::Unreadable);
    }
    Ok((block_number, tx_start, tx_end))
}

fn decode_tx_result(bytes: &[u8]) -> Result<TransactionQueryResult, GetTxError> {
    let (block_number, tx_start, tx_end) = parse_canonical_tx_query(bytes)?;
    // Keep the `<= 4096` path aligned with serde_molecule as well: a payload
    // that the canonical parser accepts must also round-trip through serde.
    let serde_decoded: TransactionQueryResult =
        serde_molecule::from_slice(bytes, false).map_err(|_| GetTxError::Unreadable)?;
    if serde_decoded.block_number != block_number
        || serde_decoded.transaction.as_slice() != &bytes[tx_start..tx_end]
    {
        return Err(GetTxError::Unreadable);
    }
    Ok(serde_decoded)
}

/// Decode a large `TransactionQueryResult` in the load buffer itself.
///
/// ckb-std's buddy allocator rounds each request up to a power of two, so a
/// chain-legal ~597 KiB payload occupies a 1 MiB block. Copying that payload
/// out of the load buffer would need a second 1 MiB block. Draining the table
/// header keeps a single allocation. Validation is the same canonical 2-field
/// table required by [`parse_canonical_tx_query`].
fn decode_tx_result_owned(mut data: Vec<u8>) -> Result<TransactionQueryResult, GetTxError> {
    let (block_number, tx_start, _) = parse_canonical_tx_query(&data)?;
    // Shift the payload down in place. A second allocation would buddy-round
    // another 1 MiB block for a chain-legal transaction.
    data.copy_within(tx_start.., 0);
    data.truncate(data.len() - tx_start);
    Ok(TransactionQueryResult {
        block_number,
        transaction: data,
    })
}

/// Creating transaction of a cell, as a [`TransactionQueryResult`].
///
/// - [`GetTxError::Missing`] when the host does not know it (`ItemMissing`)
/// - [`GetTxError::Failed`] on transient RPC failure or an inconsistent load
/// - [`GetTxError::Unreadable`] when the payload exceeds
///   [`MAX_TRANSACTION_BYTES`], is empty, or cannot be decoded
///
/// Allocation stays bounded: a length above [`MAX_TRANSACTION_BYTES`] is
/// rejected without allocating that buffer. Large payloads are decoded in
/// the load buffer so the guest heap keeps a single raw copy, which lineage
/// drops after reading fields through `TransactionReader`.
pub fn get_transaction(tx_hash: &[u8; 32]) -> Result<TransactionQueryResult, GetTxError> {
    let mut buf = [0u8; 4096];
    match syscall_get_transaction(&mut buf, tx_hash) {
        LoadResult::Ok(len) => decode_tx_result(&buf[..len]),
        LoadResult::LengthNotEnough(needed) => {
            if needed == 0 || needed > MAX_TRANSACTION_BYTES {
                return Err(GetTxError::Unreadable);
            }
            let mut data = alloc::vec![0u8; needed];
            match syscall_get_transaction(&mut data, tx_hash) {
                LoadResult::Ok(len) => {
                    if len != needed {
                        return Err(GetTxError::Failed);
                    }
                    data.truncate(len);
                    decode_tx_result_owned(data)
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
