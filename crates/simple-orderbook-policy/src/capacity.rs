//! Occupied-capacity estimates for settlement planning (host-testable).

/// Shannons per byte of occupied capacity (CKB consensus).
pub const SHANNONS_PER_BYTE: u64 = 100_000_000;

/// Estimate occupied capacity (shannons) for a cell layout.
///
/// Formula: 8 (capacity field) + lock(32+1+args) + optional type(32+1+args) + data,
/// times SHANNONS_PER_BYTE.
pub fn occupied_capacity_shannons(
    lock_args_len: usize,
    type_args_len: Option<usize>,
    data_len: usize,
) -> u64 {
    let mut bytes = 8usize + 32 + 1 + lock_args_len + data_len;
    if let Some(ta) = type_args_len {
        bytes = bytes.saturating_add(32 + 1 + ta);
    }
    (bytes as u64).saturating_mul(SHANNONS_PER_BYTE)
}

/// Free CKB in a cell: capacity minus occupied (floored at 0).
#[inline]
pub fn free_ckb(capacity: u64, occupied: u64) -> u64 {
    capacity.saturating_sub(occupied)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn occupied_grows_with_args_and_data() {
        let base = occupied_capacity_shannons(32, None, 0);
        let bigger = occupied_capacity_shannons(64, Some(32), 16);
        assert!(bigger > base);
        assert_eq!(base % SHANNONS_PER_BYTE, 0);
    }
}
