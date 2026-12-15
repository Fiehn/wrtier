//! Reads a lock log (`WRTIER_LOCK_LOG`, see the app's lock_log.rs) and prints, for each place a
//! lock was taken, how long it was waited for and held, with the waits on the main thread apart.
//! Places in lib.rs are named by their command, from lib.rs as it is now: read the log before
//! changing lib.rs, or name the lib.rs the app was built from.
//!
//!     cargo run -p wrtier_app --example lock_summary -- C:\temp\lock.log
//!     cargo run -p wrtier_app --example lock_summary -- C:\temp\lock.log path\to\lib.rs

use std::process::exit;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(log) = args.first() else {
        eprintln!("Usage: lock_summary <lock log> [lib.rs]");
        exit(2);
    };
    let lib_rs = args.get(1).cloned().unwrap_or_else(|| concat!(env!("CARGO_MANIFEST_DIR"), "/src/lib.rs").to_string());
    let read = |path: &str| {
        std::fs::read_to_string(path).unwrap_or_else(|e| {
            eprintln!("Couldn't read {path}: {e}");
            exit(1);
        })
    };
    print!("{}", wrtier_app_lib::lock_log::summary(&read(log), &read(&lib_rs)));
}
