//! The interface's TypeScript types for what the commands take and return (`app/src/bindings/`),
//! generated from the Rust structs by ts-rs and checked in. The backend's table
//! (`app/src/backend/table.ts`) names them, so a struct changed here stops the TypeScript build
//! wherever it matters.
//!
//! `cargo test` writes them, and fails if what was checked in differed: run it again (and check
//! the TypeScript) after changing a struct that derives `TS`.

use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use ts_rs::{Config, TS};

/// The types the table names, at the top: ts-rs follows the types they contain.
fn export(cfg: &Config) -> Result<(), ts_rs::ExportError> {
    macro_rules! export {
        ($($t:ty),* $(,)?) => { $(<$t>::export_all(cfg)?;)* };
    }
    use crate::{folders, grammar, library, spelling, syncthing, themes, typeset, update, vault, work};
    export!(
        crate::AppInfo, crate::DownloadProgress, crate::Exported, crate::ExportedDocx, crate::Installed, crate::KnownVaultRow, crate::Startup,
        crate::SyncthingAt, crate::UninstallCheck, crate::VaultFolder, crate::VaultOpened,
        crate::WorkStatus, crate::WorkText,
        crate::colouring::Colour, crate::device::Layout,
        crate::devicesync::DeviceSyncView, crate::devicesync::InviteView, crate::devicesync::JoinAsk, folders::FolderListing, grammar::Found, grammar::Word,
        library::Keep, library::Library, library::Line, library::NewElement, library::Offer, spelling::Dictionaries, spelling::DictionaryFor,
        syncthing::Connection, syncthing::SyncStatus, themes::Imported, themes::Themes,
        typeset::Compiled, typeset::Completions, typeset::JumpTo, typeset::PagePicture, typeset::Spot,
        update::Checked,
        vault::ChapterChoice, vault::ComparisonView, vault::DetachedView, vault::HistoryView, vault::ImagesView,
        vault::InclusionNow, vault::InclusionView, vault::KeptPicture, vault::Listing, vault::MilestoneInfo,
        vault::ModSettings, vault::Mods, vault::OpenedWork, vault::PreambleView, vault::Reading,
        vault::RestorePreview, vault::ReturnPreview, vault::RevertPreview, vault::SnippetsView,
        vault::Reviewer, vault::Settings, vault::TextForFinding, vault::TrashedWork,
        work::Op, work::WorkState,
    );
    Ok(())
}

/// Into `dir`, with Rust's 64-bit numbers as `number`: serde_json writes them as plain JSON
/// numbers, and that's what the interface gets.
fn config(dir: &Path) -> Config {
    Config::new().with_large_int("number").with_out_dir(dir)
}

/// Each file in `dir` (recursively), by its path in it, with its line endings as LF (a checkout
/// may have turned them into CRLF).
fn files(dir: &Path) -> BTreeMap<String, String> {
    fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, String>) {
        let Ok(entries) = fs::read_dir(dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else {
                let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
                out.insert(name, fs::read_to_string(&path).unwrap_or_default().replace("\r\n", "\n"));
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

#[test]
fn the_checked_in_bindings_are_fresh() {
    let fresh = tempfile::tempdir().unwrap();
    export(&config(fresh.path())).unwrap();
    let fresh = files(fresh.path());
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../src/bindings");
    let checked_in = files(&dir);
    if fresh == checked_in {
        return;
    }
    let _ = fs::remove_dir_all(&dir);
    for (name, text) in &fresh {
        let path = dir.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }
    let changed: Vec<&str> = fresh.keys().chain(checked_in.keys())
        .filter(|name| fresh.get(*name) != checked_in.get(*name))
        .map(String::as_str).collect::<std::collections::BTreeSet<_>>().into_iter().collect();
    panic!("app/src/bindings was out of date ({}). They're regenerated now: check them in, with whatever the TypeScript needs.", changed.join(", "));
}
