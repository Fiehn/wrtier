//! A file's stamp: when it was last modified, and its size. If either changes, the file was
//! written (by the app, another program or Syncthing) since the stamp was taken, which is how
//! the app notices changes without reading whole files.

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// When a file was last modified, how big it is, and for a History, how many times it was
/// written: Windows may give two writes a few milliseconds apart one time, and a History often
/// stays the same size.
pub type Stamp = (SystemTime, u64, u32);

/// `path`'s stamp; None if there's no such file (or it can't be looked at right now).
pub fn file_stamp(path: &Path) -> Option<Stamp> {
    let meta = std::fs::metadata(path).ok()?;
    let writes = if path.extension().is_some_and(|e| e == "db") { writes(path).unwrap_or(0) } else { 0 };
    Some((meta.modified().ok()?, meta.len(), writes))
}

/// How many times an SQLite file was written, as it says itself (its "file change counter").
fn writes(path: &Path) -> std::io::Result<u32> {
    let mut counter = [0u8; 4];
    let mut file = std::fs::File::open(path)?;
    file.seek(SeekFrom::Start(24))?;
    file.read_exact(&mut counter)?;
    Ok(u32::from_be_bytes(counter))
}

/// Each of `paths` with its stamp: what a folder of files (the Style library, the themes) is
/// compared by, to notice when any of them was added, changed or removed.
pub fn file_stamps(paths: Vec<PathBuf>) -> Vec<(PathBuf, Option<Stamp>)> {
    paths.into_iter().map(|path| {
        let stamp = file_stamp(&path);
        (path, stamp)
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrtier::{doc::Doc, ids::DeviceId, storage};

    #[test]
    fn a_history_written_twice_at_one_moment_has_changed() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("Rain.db");
        let mut doc = Doc::new(DeviceId(1));
        storage::save(&db, &[doc.insert_local(0, "Rain", 1_000)], &doc).unwrap();
        let before = file_stamp(&db);
        storage::save(&db, &[doc.insert_local(4, ".", 2_000)], &doc).unwrap();
        // Windows may give both writes one time, and the size stays the same.
        std::fs::File::options().write(true).open(&db).unwrap().set_modified(before.unwrap().0).unwrap();
        assert_eq!(std::fs::metadata(&db).unwrap().len(), before.unwrap().1);
        assert_ne!(file_stamp(&db), before);
    }
}
