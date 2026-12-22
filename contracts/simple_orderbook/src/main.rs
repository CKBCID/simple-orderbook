#![no_std]
#![no_main]

mod classify;
mod deposit;
mod host;
mod ssri;
mod verify;

pub use deposit::MIN_DEPOSIT_CAPACITY;

use ckb_cinnabar_verifier::{define_errors, CUSTOM_ERROR_START, TREE_ROOT};

const ERROR_PROCESS_PAIR_INVALID: i8 = 30;
const ERROR_BATCH_COUNT_INVALID: i8 = 31;
const ERROR_BENEFICIARY_MISSING: i8 = 32;
const ERROR_BENEFICIARY_AMOUNT_MISMATCH: i8 = 33;
const ERROR_UNSUPPORTED_ASSET: i8 = 34;
const ERROR_TYPE_ID_INVALID: i8 = 35;
const ERROR_HOST_QUERY_FAILED: i8 = 36;
const ERROR_CAPACITY_INSUFFICIENT: i8 = 37;
const ERROR_UNSUPPORTED_FUNDING_LOCK: i8 = 38;
const ERROR_DEPOSIT_BELOW_MINIMUM: i8 = 39;
const ERROR_CID_LOCK_MISMATCH: i8 = 40;
const ERROR_PROCESS_LOCK_ARGS_INVALID: i8 = 41;

define_errors!(ProcessError, {
    ReadFailed = CUSTOM_ERROR_START,  // 20
    IncompatibleBatch,                // 21
    ProcessPairInvalid = ERROR_PROCESS_PAIR_INVALID,    // 30
    BatchCountInvalid = ERROR_BATCH_COUNT_INVALID,      // 31
    BeneficiaryMissing = ERROR_BENEFICIARY_MISSING,     // 32
    BeneficiaryAmountMismatch = ERROR_BENEFICIARY_AMOUNT_MISMATCH, // 33
    UnsupportedAsset = ERROR_UNSUPPORTED_ASSET,         // 34
    TypeIdInvalid = ERROR_TYPE_ID_INVALID,              // 35
    HostQueryFailed = ERROR_HOST_QUERY_FAILED,          // 36
    CapacityInsufficient = ERROR_CAPACITY_INSUFFICIENT, // 37
    // The example Process only spends its state and Intention inputs.
    UnsupportedFundingLock = ERROR_UNSUPPORTED_FUNDING_LOCK, // 38
    // CKB deposit Intention capacity below Process MIN_DEPOSIT_CAPACITY.
    DepositBelowMinimum = ERROR_DEPOSIT_BELOW_MINIMUM, // 39
    // Intention lock code_hash/hash_type ≠ Process lock args CID identity.
    CidLockMismatch = ERROR_CID_LOCK_MISMATCH, // 40
    // Process state lock args malformed / unsupported hash_type.
    ProcessLockArgsInvalid = ERROR_PROCESS_LOCK_ARGS_INVALID, // 41
});

#[derive(Default)]
struct Context;

// ckb-std's default heap is 516 KiB, which cannot hold one chain-legal
// `get_transaction` payload (up to 597_024 bytes; buddy-rounded to 1 MiB).
// Lineage hash-checks each creating transaction, keeps only bounded facts
// (block height, short input lists, output lengths / type hashes, and cell
// copies only when both the output and its data are at most 2 KiB), and drops
// the raw payload before the next fetch. A spent parent cell is never cloned
// into the lineage hit unless that same 2 KiB bound holds. Cache entries are
// capped at 48 and retained metadata plus copies at 64 KiB; further histories
// are still hash-checked and scanned, but an uncached load returns only
// lengths. Lineage walks parents iteratively and drops those facts before the
// next generation. Witnesses, large
// outputs, large spent parent cells, and large `outputs_data` are never
// retained. Oversized input lists are re-read in 32-out-point batches after
// that drop. Peak usage is one raw 1 MiB payload plus the 64 KiB cache.
// 2560 KiB covers those blocks, while the ELF image + 1 MiB stack still fit
// in 4 MiB.
const GUEST_FIXED_HEAP: usize = 4 * 1024;
const GUEST_DYNAMIC_HEAP: usize = 2560 * 1024;
ckb_std::default_alloc!(GUEST_FIXED_HEAP, GUEST_DYNAMIC_HEAP, 64);
ckb_std::entry!(program_entry);

pub fn program_entry() -> i8 {
    match program_entry_inner() {
        Ok(()) => 0,
        Err(err) => err.into(),
    }
}

fn program_entry_inner() -> ckb_cinnabar_verifier::Result<()> {
    if ckb_cinnabar_verifier::re_exports::ckb_ssri_std::should_fallback()
        .map_err(ckb_cinnabar_verifier::Error::from)?
    {
        let mut ctx = Context::default();
        let mut verifier = ckb_cinnabar_verifier::TransactionVerifier::default();
        verifier.add_verifier(TREE_ROOT, alloc::boxed::Box::new(<verify::Root>::default()));
        verifier.run(&mut ctx)
    } else {
        let argv = ckb_std::env::argv();
        let bytes = {
            use ckb_cinnabar_verifier::Error;
            // `ssri_methods!` emits `Result<T, Error>`. Shadow the
            // verifier's one-argument `Result` alias if the contract imported it.
            use core::result::Result;
            ckb_cinnabar_verifier::expand_ssri_methods!(
                argv: &argv,
                invalid_method: Error::SSRIMethodsNotFound,
                invalid_args: Error::SSRIMethodsArgsInvalid,
                "Process.new_context" => ckb_cinnabar_verifier::ssri::export(&argv, ssri::new_context_handler),
                "Process.batch" => ckb_cinnabar_verifier::ssri::export(&argv, ssri::batch_handler),
                "Process.handle" => ckb_cinnabar_verifier::ssri::export(&argv, ssri::handle_handler),
                "Process.assemble" => ckb_cinnabar_verifier::ssri::export(&argv, ssri::assemble_handler),
                "Process.init_state" => ckb_cinnabar_verifier::ssri::export(&argv, ssri::init_state_handler),
            )?
        };
        let pipe = ckb_std::syscalls::pipe()?;
        ckb_std::syscalls::write(pipe.1, &bytes)?;
        Ok(())
    }
}
