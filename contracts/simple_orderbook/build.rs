use std::{env, fs, path::PathBuf};

// SSRI supplies the State script hash, but no executing lock script.
const TESTNET_PROCESS_CODE_HASH: &str =
    "2147ad4526f95e2a2a0545355c0882f99835d18b30bfb0cb2d314c1af2165943";

fn main() {
    println!("cargo:rerun-if-env-changed=ORDERBOOK_PROCESS_CODE_HASH");
    let hash = env::var("ORDERBOOK_PROCESS_CODE_HASH")
        .unwrap_or_else(|_| TESTNET_PROCESS_CODE_HASH.to_owned());
    let hex = hash.strip_prefix("0x").unwrap_or(&hash);
    assert!(
        hex.len() == 64 && hex.is_ascii(),
        "expected a 32-byte Process code hash"
    );
    let bytes = std::array::from_fn::<_, 32, _>(|i| {
        u8::from_str_radix(&hex[2 * i..2 * i + 2], 16).expect("invalid Process code hash")
    });
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap());
    fs::write(out.join("process_code_hash"), bytes).unwrap();
}
