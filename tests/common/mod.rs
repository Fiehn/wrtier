//! What the Device sync tests share: Vault folders, and an in-memory two-way connection that
//! can be cut off.

#![allow(dead_code)]

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc;

use wrtier::change::Change;
use wrtier::doc::Doc;
use wrtier::ids::DeviceId;
use wrtier::storage;
use wrtier::sync::{self, Bundles};

// ---- An in-memory two-way connection ----

/// The reading half of one end of an in-memory connection.
pub struct Incoming {
    from: mpsc::Receiver<Vec<u8>>,
    pending: Vec<u8>,
}

impl Read for Incoming {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.pending.is_empty() {
            match self.from.recv() {
                Ok(bytes) => self.pending = bytes,
                Err(_) => return Ok(0), // the other end is gone: end of stream
            }
        }
        let n = buf.len().min(self.pending.len());
        buf[..n].copy_from_slice(&self.pending[..n]);
        self.pending.drain(..n);
        Ok(n)
    }
}

/// The writing half: what it writes, the other end reads, until it's cut off.
pub struct Outgoing {
    to: Option<mpsc::Sender<Vec<u8>>>,
    /// Bytes it may still write before the connection is cut (None: never cut).
    budget: Option<usize>,
}

impl Write for Outgoing {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let cut = || std::io::Error::new(std::io::ErrorKind::ConnectionReset, "cut off");
        let Some(to) = &self.to else { return Err(cut()) };
        let n = match &mut self.budget {
            Some(budget) => {
                let n = buf.len().min(*budget);
                *budget -= n;
                n
            }
            None => buf.len(),
        };
        if n > 0 {
            to.send(buf[..n].to_vec()).map_err(|_| cut())?;
        }
        if n < buf.len() {
            self.to = None; // dropping the sender ends the other side's stream
            return Err(cut());
        }
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// A connection whose ends may write `cut_a` and `cut_b` bytes before each is cut off.
pub fn connection(cut_a: Option<usize>, cut_b: Option<usize>) -> ((Incoming, Outgoing), (Incoming, Outgoing)) {
    let (a_to, b_from) = mpsc::channel();
    let (b_to, a_from) = mpsc::channel();
    (
        (Incoming { from: a_from, pending: Vec::new() }, Outgoing { to: Some(a_to), budget: cut_a }),
        (Incoming { from: b_from, pending: Vec::new() }, Outgoing { to: Some(b_to), budget: cut_b }),
    )
}

/// Runs a sync session between two Vault folders, each side on its own thread.
/// The results: whether each side finished without error.
pub fn sync_with(a: &mut Bundles, b: &mut Bundles, cut_a: Option<usize>, cut_b: Option<usize>) -> (bool, bool) {
    let ((read_a, write_a), (read_b, write_b)) = connection(cut_a, cut_b);
    std::thread::scope(|s| {
        let left = s.spawn(move || sync::session(a, read_a, write_a).is_ok());
        let right = s.spawn(move || sync::session(b, read_b, write_b).is_ok());
        (left.join().unwrap(), right.join().unwrap())
    })
}

pub fn sync_fully(a: &mut Bundles, b: &mut Bundles) {
    assert_eq!(sync_with(a, b, None, None), (true, true), "a session over a good connection fails");
}

// ---- Vault folders ----

pub struct Vault {
    _dir: tempfile::TempDir,
    pub root: PathBuf,
    pub device: DeviceId,
}

pub fn vault(device: u32) -> Vault {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    Vault { _dir: dir, root, device: DeviceId(device) }
}

impl Vault {
    pub fn bundles(&self) -> Bundles {
        Bundles::open(&self.root, self.device).unwrap()
    }

    /// Makes a Work at `path` (from the Vault's folder, without `.db`) with `text`, as the app
    /// does: given a Work ID first.
    pub fn make_work(&self, path: &str, id: &str, text: &str) {
        let mut doc = Doc::new(self.device);
        let mut changes = vec![doc.set_field_local(storage::WORK_RECORD, storage::WORK_ID_FIELD, id, 1_000)];
        changes.extend(doc.type_text(0, text, 2_000));
        changes.extend(doc.close_burst(3_000));
        let db = self.db(path);
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        storage::save(&db, &changes, &doc).unwrap();
    }

    /// Makes Changes in the Work at `path` and saves them, as the app would.
    pub fn edit(&self, path: &str, make: impl FnOnce(&mut Doc) -> Vec<Change>) {
        let db = self.db(path);
        let (_, mut doc) = storage::load(&db, self.device).unwrap();
        let changes = make(&mut doc);
        storage::save(&db, &changes, &doc).unwrap();
    }

    pub fn db(&self, path: &str) -> PathBuf {
        self.root.join(format!("{path}.db"))
    }

    pub fn text(&self, path: &str) -> String {
        text_of(&self.db(path), self.device)
    }
}

pub fn text_of(db: &Path, device: DeviceId) -> String {
    storage::load(db, device).unwrap().1.text()
}
