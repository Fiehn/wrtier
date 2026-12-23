//! The files Device sync carries whole (ADR 0029): what this Vault folder has of them, which
//! version each is, and what becomes of one another Device sent.
//!
//! - The files have no History. Each has a version instead: how many times each Device changed
//!   it. A version that counts everything another does replaces it; two that don't were made
//!   without seeing each other, and the later one wins, the other becoming a Conflict copy.
//! - A deletion is a version too, so it's carried. It remembers what it deleted: it wins over an
//!   unchanged file, but an edit made without seeing it brings the file back.
//! - The files are looked at when a sync session starts; nothing else needs to tell this module
//!   that one changed.
//! - Contents travel by hash, in chunks, and wait in the sync file until they're whole.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};

use crate::carried::{self, Carried};
use crate::conflicts;
use crate::ids::DeviceId;
use crate::images::{self, hash_of, ImageValue};
use crate::storage;
use crate::sync::{Reader, Result, Writer};

/// How much of a file's contents one chunk holds, before compression.
pub(crate) const CHUNK: usize = 64 * 1024;

pub(crate) const SCHEMA: &str = "
    -- The files carried whole, as this Vault folder has them; deleted ones too.
    CREATE TABLE IF NOT EXISTS files (
        key TEXT PRIMARY KEY,      -- the path in lowercase: capitals don't tell two files apart
        path TEXT NOT NULL,
        format INTEGER NOT NULL,
        deleted INTEGER NOT NULL,
        hash TEXT NOT NULL,        -- of its contents; of what was deleted, for a deletion
        size INTEGER NOT NULL,
        versions BLOB NOT NULL,
        changed_ms INTEGER NOT NULL,
        by_device INTEGER NOT NULL,
        seen_size INTEGER,         -- the file on disk when last read, to tell if it changed
        seen_time INTEGER
    );
    -- Contents on their way here.
    CREATE TABLE IF NOT EXISTS chunks (
        hash TEXT NOT NULL,
        at INTEGER NOT NULL,
        bytes BLOB NOT NULL,
        added_ms INTEGER NOT NULL,
        PRIMARY KEY (hash, at)
    );
    -- Files of a kind from a newer app, as they came: passed on, never written into the Vault.
    CREATE TABLE IF NOT EXISTS kept_files (hash TEXT PRIMARY KEY, bytes BLOB NOT NULL);
    -- Refused files, with the Device that sent them if it's known.
    CREATE TABLE IF NOT EXISTS refused (
        path TEXT NOT NULL,
        hash TEXT NOT NULL,
        device INTEGER,
        reason TEXT NOT NULL
    );
    -- Files here that Device sync doesn't send, as last looked at.
    CREATE TABLE IF NOT EXISTS not_synced (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        time INTEGER NOT NULL,
        reason TEXT NOT NULL
    );
    -- Pictures with too many pixels to be sent, by hash, and those looked at that are fine.
    CREATE TABLE IF NOT EXISTS pictures_checked (hash TEXT PRIMARY KEY, too_large INTEGER NOT NULL);
    -- Current pictures of Images here that aren't sent.
    CREATE TABLE IF NOT EXISTS withheld (work TEXT NOT NULL, hash TEXT NOT NULL, name TEXT NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY (work, hash, name));
    -- Pictures Images here were given that haven't arrived, with the Device that gave them.
    CREATE TABLE IF NOT EXISTS missing (work TEXT NOT NULL, hash TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
        device INTEGER NOT NULL, PRIMARY KEY (work, hash, name));
    -- Works that took in Changes to their Images: their replaced pictures are still to be set aside.
    CREATE TABLE IF NOT EXISTS unsettled (work TEXT PRIMARY KEY);
";

/// The Works of a Vault folder, as they are at one moment.
#[derive(Default)]
pub(crate) struct Works {
    /// Each one's path without `.db` and its History file, by Work ID.
    pub by_id: BTreeMap<String, (String, PathBuf)>,
    /// Which History file holds each picture: read only if it's needed.
    held: std::cell::OnceCell<BTreeMap<String, PathBuf>>,
}

impl Works {
    pub fn new(by_id: BTreeMap<String, (String, PathBuf)>) -> Works {
        Works { by_id, held: Default::default() }
    }

    fn holding(&self, hash: &str) -> Option<&PathBuf> {
        self.held.get_or_init(|| {
            self.by_id.values()
                .flat_map(|(_, db)| storage::picture_hashes(db).unwrap_or_default().into_iter().map(|hash| (hash, db.clone())))
                .collect()
        }).get(hash)
    }
}

/// A file another Device sent that this one wouldn't take in.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RefusedFile {
    /// Its path in the Vault, as the other Device sent it.
    pub path: String,
    pub reason: String,
    /// The Device that sent it, if it's known.
    pub from: Option<DeviceId>,
}

/// A file in this Vault folder that Device sync doesn't send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotSynced {
    pub path: String,
    pub reason: String,
}

/// How long contents that never became whole are kept for.
const KEEP_CHUNKS_MS: u64 = 7 * 24 * 3600 * 1000;

/// How many times each Device changed a file.
type Versions = BTreeMap<DeviceId, u64>;

/// One version of a file, as Devices tell each other about it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Entry {
    pub path: String,
    pub format: u64,
    pub deleted: bool,
    pub hash: String,
    pub size: u64,
    pub versions: Versions,
    pub changed_ms: u64,
    /// The Device that made this version.
    pub by: DeviceId,
}

impl Entry {
    fn key(&self) -> String {
        self.path.to_lowercase()
    }

    /// Is it of a kind only a newer app knows?
    fn is_newer(&self) -> bool {
        self.format > carried::LIST_FORMAT && carried::check_name(&self.path).is_err()
    }

    /// Does this version count everything `other` does?
    fn covers(&self, other: &Entry) -> bool {
        other.versions.iter().all(|(device, n)| self.versions.get(device).is_some_and(|m| m >= n))
    }

    fn same_contents(&self, other: &Entry) -> bool {
        self.deleted == other.deleted && self.hash == other.hash
    }

    /// Of two versions made without seeing each other, is this the one to keep? Every Device
    /// answers the same.
    fn beats(&self, other: &Entry) -> bool {
        match (self.deleted, other.deleted) {
            (true, false) => self.hash == other.hash,
            (false, true) => self.hash != other.hash,
            _ => (self.changed_ms, &self.hash, &self.path) > (other.changed_ms, &other.hash, &other.path),
        }
    }

    fn encode(&self, w: &mut Writer) {
        w.str(&self.path);
        w.uint(self.format);
        w.uint(self.deleted as u64);
        w.str(&self.hash);
        w.uint(self.size);
        w.uint(self.versions.len() as u64);
        for (device, n) in &self.versions {
            w.uint(device.0 as u64);
            w.uint(*n);
        }
        w.uint(self.changed_ms);
        w.uint(self.by.0 as u64);
    }

    fn decode(r: &mut Reader) -> Result<Entry> {
        Ok(Entry {
            path: r.str()?,
            format: r.uint()?,
            deleted: r.uint()? != 0,
            hash: hash(r.str()?)?,
            size: r.uint()?,
            versions: {
                let n = r.len()?;
                (0..n).map(|_| Ok((DeviceId(r.u32()?), r.uint()?))).collect::<Result<_>>()?
            },
            changed_ms: r.uint()?,
            by: DeviceId(r.u32()?),
        })
    }
}

/// A hash a peer sent, if it's one.
pub(crate) fn hash(s: String) -> Result<String> {
    if s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')) {
        Ok(s)
    } else {
        Err("a hash that isn't one".into())
    }
}

pub(crate) fn encode_index(entries: &[Entry]) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    w.uint(entries.len() as u64);
    for entry in entries {
        entry.encode(&mut w);
    }
    w.0
}

pub(crate) fn decode_index(r: &mut Reader) -> Result<Vec<Entry>> {
    let n = r.len()?;
    (0..n).map(|_| Entry::decode(r)).collect()
}

/// The carried files of one Vault folder. Made for one step at a time, while nothing else
/// writes the sync file's tables.
pub(crate) struct Files<'a> {
    pub root: &'a Path,
    pub device: DeviceId,
    pub conn: &'a Connection,
    pub works: &'a Works,
    /// The Device at the other end, if it's known: whose a Refused file is.
    pub peer: Option<DeviceId>,
}

/// A picture an Image was given that isn't here.
pub(crate) struct Missing {
    /// The Work's ID.
    pub work: String,
    pub hash: String,
    pub name: String,
    pub size: u64,
    pub from: DeviceId,
    /// Why it isn't sent, if that's known.
    pub reason: Option<String>,
}

/// What to do about a version another Device has.
enum Step {
    Nothing,
    /// The same contents under another version: only the version is new.
    Note(Entry),
    /// Theirs replaces what's here; what's here becomes a Conflict copy first if `copy`.
    Take { entry: Entry, copy: bool },
}

impl Files<'_> {
    /// Where the file called `path` is in this Vault folder. None for a Past picture of a Work
    /// that isn't here.
    fn place(&self, path: &str) -> Option<PathBuf> {
        match path.split('/').collect::<Vec<_>>().as_slice() {
            [carried::PAST, work, name] => self.works.by_id.get(*work).map(|(_, db)| images::past_dir(db).join(name)),
            _ => Some(self.root.join(path)),
        }
    }

    /// `path` as the Author knows it: a Past picture by where its Work is.
    fn shown(&self, path: String) -> String {
        match path.split('/').collect::<Vec<_>>().as_slice() {
            [carried::PAST, work, name] => {
                let work = self.works.by_id.get(*work).map_or(*work, |(path, _)| path);
                format!("{work}.images/{}/{name}", images::PAST)
            }
            _ => path,
        }
    }

    /// Every file here that may be one Device sync carries.
    fn on_disk(&self) -> Result<Vec<(String, PathBuf)>> {
        let mut found = files_in(self.root)?;
        for (work, (_, db)) in &self.works.by_id {
            let folder = images::past_dir(db);
            if behind_link(self.root, &folder) {
                continue;
            }
            for entry in std::fs::read_dir(folder).into_iter().flatten() {
                let entry = entry?;
                let Ok(name) = entry.file_name().into_string() else { continue };
                if !name.starts_with('.') && entry.file_type()?.is_file() {
                    found.push((format!("{}/{work}/{name}", carried::PAST), entry.path()));
                }
            }
        }
        Ok(found)
    }

    /// Every version this Vault folder has, by path.
    pub fn index(&self) -> Result<Vec<Entry>> {
        let mut stmt = self.conn.prepare("SELECT path, format, deleted, hash, size, versions, changed_ms, by_device FROM files ORDER BY key")?;
        let rows = stmt.query_map([], entry_of)?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    fn entry(&self, key: &str) -> Result<Option<Entry>> {
        Ok(self.conn
            .query_row("SELECT path, format, deleted, hash, size, versions, changed_ms, by_device FROM files WHERE key = ?1", [key], entry_of)
            .optional()?)
    }

    fn record(&self, entry: &Entry, seen: Option<(u64, i64)>) -> Result<()> {
        self.conn.execute(
            "INSERT OR REPLACE INTO files (key, path, format, deleted, hash, size, versions, changed_ms, by_device, seen_size, seen_time)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
            params![entry.key(), entry.path, entry.format as i64, entry.deleted, entry.hash, entry.size as i64, versions_bytes(&entry.versions),
                    entry.changed_ms as i64, entry.by.0 as i64, seen.map(|s| s.0 as i64), seen.map(|s| s.1)],
        )?;
        Ok(())
    }

    /// Looks at the files on disk: each changed, new or gone since last time gets a new version.
    pub fn look(&self) -> Result<()> {
        self.at_once(|| self.look_at_each())
    }

    /// Runs `work` with everything it records written to the disk once, at its end. What it
    /// recorded before an error stays: the files it's about have changed by then.
    fn at_once<T>(&self, work: impl FnOnce() -> Result<T>) -> Result<T> {
        let tx = storage::writing(self.conn)?;
        let done = work();
        tx.commit()?;
        done
    }

    fn look_at_each(&self) -> Result<()> {
        self.conn.execute("DELETE FROM chunks WHERE added_ms < ?1", [now_ms().saturating_sub(KEEP_CHUNKS_MS) as i64])?;
        self.place_kept()?;
        let mut here = HashSet::new();
        let mut not_synced: Vec<(String, (u64, i64), String)> = Vec::new();
        for (path, file) in self.on_disk()? {
            let key = path.to_lowercase();
            let Ok(meta) = std::fs::metadata(&file) else { continue };
            let seen = seen(&meta);
            if !here.insert(key.clone()) {
                not_synced.push((path, seen, "another file has this name in other capitals".into()));
                continue;
            }
            if let Err(reason) = carried::check_name(&path).and_then(|_| carried::check_size(&path, meta.len())) {
                not_synced.push((path, seen, reason));
                continue;
            }
            let last = self.entry(&key)?;
            if last.as_ref().is_some_and(|l| !l.deleted && l.path == path) && self.seen_before("files", &path, seen)? {
                continue;
            }
            if self.seen_before("not_synced", &path, seen)? {
                let reason = self.conn.query_row("SELECT reason FROM not_synced WHERE path = ?1", [&path], |r| r.get(0))?;
                not_synced.push((path, seen, reason));
                continue;
            }
            // Being written by something else just now: looked at again next time.
            let Ok(bytes) = std::fs::read(&file) else { continue };
            if let Err(reason) = carried::check(&path, &bytes) {
                not_synced.push((path, seen, reason));
                continue;
            }
            let hash = hash_of(&bytes);
            if let Some(last) = last.as_ref().filter(|l| !l.deleted && l.hash == hash && l.path == path) {
                self.record(last, Some(seen))?;
                continue;
            }
            let entry = self.next(last, Entry {
                path,
                format: carried::LIST_FORMAT,
                deleted: false,
                size: bytes.len() as u64,
                hash,
                versions: Versions::new(),
                changed_ms: (seen.1 / 1_000_000).max(0) as u64,
                by: self.device,
            });
            self.record(&entry, Some(seen))?;
        }
        for last in self.index()? {
            let Some(place) = self.place(&last.path) else { continue }; // its Work isn't here
            if !last.deleted && !last.is_newer() && !here.contains(&last.key()) && !behind_link(self.root, &place) {
                let gone = Entry { deleted: true, changed_ms: now_ms(), by: self.device, ..last.clone() };
                self.record(&self.next(Some(last), gone), None)?;
            }
        }
        self.conn.execute("DELETE FROM not_synced", [])?;
        for (path, seen, reason) in not_synced {
            self.conn.execute("INSERT INTO not_synced (path, size, time, reason) VALUES (?1, ?2, ?3, ?4)", params![path, seen.0 as i64, seen.1, reason])?;
        }
        Ok(())
    }

    /// Was the file at `path` exactly so when it was last read?
    fn seen_before(&self, table: &str, path: &str, seen: (u64, i64)) -> Result<bool> {
        let (size, time) = if table == "files" { ("seen_size", "seen_time") } else { ("size", "time") };
        let sql = format!("SELECT COUNT(*) FROM {table} WHERE path = ?1 AND {size} = ?2 AND {time} = ?3");
        Ok(self.conn.query_row(&sql, params![path, seen.0 as i64, seen.1], |r| r.get::<_, i64>(0))? > 0)
    }

    /// Writes the files kept from a newer app that this one, updated since, knows.
    fn place_kept(&self) -> Result<()> {
        let kept: HashSet<String> = {
            let mut stmt = self.conn.prepare("SELECT hash FROM kept_files")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        if kept.is_empty() {
            return Ok(());
        }
        for entry in self.index()? {
            if entry.deleted || entry.is_newer() || !kept.contains(&entry.hash) {
                continue;
            }
            let Some(bytes) = self.contents(&entry.hash)? else { continue };
            let Some(file) = self.place(&entry.path) else { continue };
            let refusal = carried::check(&entry.path, &bytes).err()
                .or_else(|| behind_link(self.root, &file).then(|| BEHIND_LINK.to_string()));
            if let Some(reason) = refusal {
                self.refuse(&entry, &reason)?;
                self.conn.execute("DELETE FROM files WHERE key = ?1", [entry.key()])?;
            } else if !file.exists() {
                write_whole(&file, &bytes)?;
                self.record(&entry, std::fs::metadata(&file).ok().map(|m| seen(&m)))?;
            }
        }
        self.drop_kept()
    }

    /// Lets go of kept contents no file has any more.
    fn drop_kept(&self) -> Result<()> {
        let used: HashSet<String> = self.index()?.into_iter().filter(|e| !e.deleted && e.is_newer()).map(|e| e.hash).collect();
        let kept: Vec<String> = {
            let mut stmt = self.conn.prepare("SELECT hash FROM kept_files")?;
            let rows = stmt.query_map([], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        for hash in kept.iter().filter(|h| !used.contains(*h)) {
            self.conn.execute("DELETE FROM kept_files WHERE hash = ?1", [hash])?;
        }
        Ok(())
    }

    fn refuse(&self, entry: &Entry, reason: &str) -> Result<()> {
        self.refuse_as(&entry.path, &entry.hash, reason)
    }

    fn refuse_as(&self, path: &str, hash: &str, reason: &str) -> Result<()> {
        self.conn.execute("DELETE FROM refused WHERE path = ?1 AND hash = ?2 AND device IS ?3", params![path, hash, self.peer.map(|d| d.0)])?;
        self.conn.execute("INSERT INTO refused (path, hash, device, reason) VALUES (?1, ?2, ?3, ?4)", params![path, hash, self.peer.map(|d| d.0), reason])?;
        Ok(())
    }

    /// What of `theirs` (every version the peer has) this Device may take in. The rest is
    /// refused, whatever the peer says about it; what it no longer offers is forgotten.
    pub fn sift(&self, theirs: Vec<Entry>) -> Result<Vec<Entry>> {
        self.at_once(|| self.sift_each(theirs))
    }

    fn sift_each(&self, theirs: Vec<Entry>) -> Result<Vec<Entry>> {
        let mut before: HashSet<(String, String)> = {
            let mut stmt = self.conn.prepare("SELECT path, hash FROM refused WHERE device IS ?1")?;
            let rows = stmt.query_map([self.peer.map(|d| d.0)], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let mut allowed = Vec::new();
        for entry in theirs {
            let rules = if entry.is_newer() { Ok(()) } else { carried::check_name(&entry.path).map(|_| ()) };
            match rules.and_then(|()| if entry.deleted { Ok(()) } else { carried::check_size(&entry.path, entry.size) }) {
                Err(_) if entry.deleted => {}
                Err(reason) => {
                    before.remove(&(entry.path.clone(), entry.hash.clone()));
                    self.refuse(&entry, &reason)?;
                }
                // Refused before for what it holds: not sent for again.
                Ok(()) if !entry.deleted && before.remove(&(entry.path.clone(), entry.hash.clone())) => {}
                Ok(()) => allowed.push(entry),
            }
        }
        for (path, hash) in before {
            self.conn.execute("DELETE FROM refused WHERE path = ?1 AND hash = ?2 AND device IS ?3", params![path, hash, self.peer.map(|d| d.0)])?;
        }
        Ok(allowed)
    }

    /// The Refused files, sorted.
    pub fn refused(&self) -> Result<Vec<RefusedFile>> {
        let mut stmt = self.conn.prepare("SELECT path, reason, device FROM refused ORDER BY path, device")?;
        let rows = stmt.query_map([], |r| Ok(RefusedFile { path: self.shown(r.get(0)?), reason: r.get(1)?, from: r.get::<_, Option<u32>>(2)?.map(DeviceId) }))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The files here that aren't sent, sorted.
    pub fn not_synced(&self) -> Result<Vec<NotSynced>> {
        let mut stmt = self.conn.prepare("SELECT path, reason FROM not_synced ORDER BY path")?;
        let rows = stmt.query_map([], |r| Ok(NotSynced { path: self.shown(r.get(0)?), reason: r.get(1)? }))?;
        let mut found: Vec<NotSynced> = rows.collect::<rusqlite::Result<_>>()?;
        let mut stmt = self.conn.prepare("SELECT work, hash, name, reason FROM withheld")?;
        let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?)))?;
        for row in rows {
            let (work, hash, name, reason) = row?;
            let Some((path, db)) = self.works.by_id.get(&work) else { continue };
            if self.is_current(db, &name, &hash) && images::bytes_of(db, &hash).is_some() {
                found.push(NotSynced { path: format!("{path}.images/{name}"), reason });
            }
        }
        found.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(found)
    }

    /// Is `hash` the picture the Image `name` has now?
    fn is_current(&self, db: &Path, name: &str, hash: &str) -> bool {
        storage::load(db, self.device).is_ok_and(|(_, doc)| images::image_of(&doc, name).is_some_and(|v| v.hash == hash))
    }

    // ---- The pictures of Works' Images, which travel with the Changes that give them ----

    /// Why the picture `value` isn't sent, if it isn't: known from another Device, or looked at.
    pub fn withheld(&self, value: &ImageValue) -> Result<Option<String>> {
        if let Err(reason) = carried::check_picture_size(value.size) {
            return Ok(Some(reason));
        }
        let known: Option<bool> = self.conn.query_row("SELECT too_large FROM pictures_checked WHERE hash = ?1", [&value.hash], |r| r.get(0)).optional()?;
        let too_large = match known {
            Some(known) => known,
            None => {
                let Some(bytes) = self.contents(&value.hash)? else { return Ok(None) };
                let too_large = carried::check_picture(&value.name, &bytes) == Err(carried::too_many_pixels());
                self.note_checked(&value.hash, too_large)?;
                too_large
            }
        };
        Ok(too_large.then(carried::too_many_pixels))
    }

    pub fn note_checked(&self, hash: &str, too_large: bool) -> Result<()> {
        self.conn.execute("INSERT OR REPLACE INTO pictures_checked (hash, too_large) VALUES (?1, ?2)", params![hash, too_large])?;
        Ok(())
    }

    /// Notes a picture given to an Image here that won't be sent, for the Author.
    pub fn note_withheld(&self, work: &str, value: &ImageValue) -> Result<()> {
        if let Some(reason) = self.withheld(value)? {
            self.conn.execute("INSERT OR REPLACE INTO withheld (work, hash, name, reason) VALUES (?1, ?2, ?3, ?4)", params![work, value.hash, value.name, reason])?;
        }
        Ok(())
    }

    /// The picture `value` of the Work called `work` at `path`, to go into its History with the
    /// Change that `from` gave it with. None, and noted as missing, if it isn't here or isn't one.
    pub fn picture_for(&self, work: &str, path: &str, value: &ImageValue, from: DeviceId) -> Result<Option<Vec<u8>>> {
        if let Some(bytes) = self.contents(&value.hash)? {
            match carried::check_picture(&value.name, &bytes) {
                Ok(()) => return Ok(Some(bytes)),
                Err(reason) => self.refuse_as(&format!("{path}.images/{}", value.name), &value.hash, &reason)?,
            }
        }
        self.conn.execute("INSERT OR REPLACE INTO missing (work, hash, name, size, device) VALUES (?1, ?2, ?3, ?4, ?5)",
                          params![work, value.hash, value.name, value.size as i64, from.0])?;
        Ok(None)
    }

    /// Notes that a Work's replaced pictures are still to be set aside.
    pub fn note_unsettled(&self, work: &str) -> Result<()> {
        self.conn.execute("INSERT OR IGNORE INTO unsettled (work) VALUES (?1)", [work])?;
        Ok(())
    }

    /// Sets aside the replaced pictures of the Works that took in Changes to their Images, before
    /// anything is done to their Past pictures: one deleted elsewhere must be here to be deleted.
    pub fn settle(&self) -> Result<()> {
        for work in self.column("SELECT work FROM unsettled")? {
            if let Some((_, db)) = self.works.by_id.get(&work) {
                let settled = storage::load(db, self.device).and_then(|(_, doc)| images::settle(db, &doc));
                settled.map_err(|e| e.to_string())?;
            }
            self.conn.execute("DELETE FROM unsettled WHERE work = ?1", [&work])?;
        }
        Ok(())
    }

    fn column(&self, sql: &str) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(sql)?;
        let rows = stmt.query_map([], |r| r.get(0))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The pictures Images here were given that still aren't here, forgetting those that no
    /// longer matter: found meanwhile, or replaced.
    pub fn missing(&self) -> Result<Vec<Missing>> {
        let rows: Vec<Missing> = {
            let mut stmt = self.conn.prepare("SELECT work, hash, name, size, device FROM missing ORDER BY work, name")?;
            let rows = stmt.query_map([], |r| Ok(Missing {
                work: r.get(0)?, hash: r.get(1)?, name: r.get(2)?, size: r.get::<_, i64>(3)? as u64, from: DeviceId(r.get(4)?), reason: None,
            }))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let mut missing = Vec::new();
        for mut m in rows {
            let Some((_, db)) = self.works.by_id.get(&m.work) else { continue };
            if !self.is_current(db, &m.name, &m.hash) || images::bytes_of(db, &m.hash).is_some() {
                self.conn.execute("DELETE FROM missing WHERE work = ?1 AND hash = ?2 AND name = ?3", params![m.work, m.hash, m.name])?;
                continue;
            }
            let kind = images::Kind::of_name(&m.name).unwrap_or(images::Kind::Png);
            m.reason = self.withheld(&ImageValue { name: m.name.clone(), kind, size: m.size, hash: m.hash.clone() })?;
            missing.push(m);
        }
        Ok(missing)
    }

    /// Puts pictures that were missing and have arrived into their Works.
    pub fn fill_missing(&self) -> Result<()> {
        for m in self.missing()? {
            let Some(bytes) = self.contents(&m.hash)? else { continue };
            let (path, db) = &self.works.by_id[&m.work];
            match carried::check_picture(&m.name, &bytes) {
                Ok(()) => storage::put_picture(db, &m.hash, &bytes).map_err(|e| e.to_string())?,
                Err(reason) => self.refuse_as(&format!("{path}.images/{}", m.name), &m.hash, &reason)?,
            }
        }
        Ok(())
    }

    /// Lets go of arrived contents that are in their place now.
    pub fn drop_placed(&self, hashes: &[(String, u64)]) -> Result<()> {
        for (hash, _) in hashes {
            let placed: i64 = self.conn.query_row("SELECT COUNT(*) FROM files WHERE hash = ?1 AND NOT deleted", [hash], |r| r.get(0))?;
            if placed > 0 || self.works.holding(hash).is_some() {
                self.conn.execute("DELETE FROM chunks WHERE hash = ?1", [hash])?;
            }
        }
        Ok(())
    }

    /// The files of a kind from a newer app, by path.
    pub fn newer(&self) -> Result<Vec<String>> {
        Ok(self.index()?.into_iter().filter(|e| !e.deleted && e.is_newer()).map(|e| e.path).collect())
    }

    /// `entry` as this Device's next version of the file after `last`.
    fn next(&self, last: Option<Entry>, mut entry: Entry) -> Entry {
        if let Some(last) = last {
            entry.changed_ms = entry.changed_ms.max(last.changed_ms + 1);
            entry.versions = last.versions;
        }
        let n = entry.versions.entry(self.device).or_insert(0);
        *n = n.saturating_add(1);
        entry
    }

    fn step(&self, theirs: &Entry) -> Result<Step> {
        // The file here is one that isn't sent: it's never written over.
        let own: i64 = self.conn.query_row("SELECT COUNT(*) FROM not_synced WHERE LOWER(path) = LOWER(?1)", [&theirs.path], |r| r.get(0))?;
        if own > 0 {
            return Ok(Step::Nothing);
        }
        let Some(mine) = self.entry(&theirs.key())? else {
            return Ok(Step::Take { entry: theirs.clone(), copy: false });
        };
        let (covers, covered) = (mine.covers(theirs), theirs.covers(&mine));
        let same = mine.same_contents(theirs) && mine.path == theirs.path;
        let mut merged = theirs.clone();
        for (device, n) in &mine.versions {
            let m = merged.versions.entry(*device).or_insert(0);
            *m = (*m).max(*n);
        }
        Ok(if covers && (!covered || same) {
            Step::Nothing
        } else if same {
            merged.changed_ms = merged.changed_ms.max(mine.changed_ms);
            merged.by = merged.by.max(mine.by);
            Step::Note(merged)
        } else if covered && !covers {
            Step::Take { entry: merged, copy: false }
        } else if theirs.beats(&mine) {
            let copy = !mine.deleted && !theirs.deleted && mine.hash != theirs.hash && !matches!(carried::check_name(&mine.path), Ok(Carried::Dictionary | Carried::PastPicture));
            Step::Take { entry: merged, copy }
        } else {
            Step::Nothing // the Device with the other version takes this one
        })
    }

    /// The contents to ask for, to take in what a Device with `theirs` has: each hash and size.
    pub fn wanted(&self, theirs: &[Entry]) -> Result<Vec<(String, u64)>> {
        let mut wanted: Vec<(String, u64)> = Vec::new();
        for entry in theirs {
            if let Step::Take { entry, .. } = self.step(entry)? {
                if !entry.deleted && !wanted.iter().any(|(h, _)| *h == entry.hash) && self.contents(&entry.hash)?.is_none() {
                    wanted.push((entry.hash, entry.size));
                }
            }
        }
        Ok(wanted)
    }

    /// A file's contents by hash, if they're here: in a file, or arrived whole.
    pub fn contents(&self, hash: &str) -> Result<Option<Vec<u8>>> {
        let paths: Vec<String> = {
            let mut stmt = self.conn.prepare("SELECT path FROM files WHERE hash = ?1 AND NOT deleted")?;
            let rows = stmt.query_map([hash], |r| r.get(0))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        for path in paths {
            if let Some(bytes) = self.place(&path).and_then(|file| std::fs::read(file).ok()).filter(|b| hash_of(b) == hash) {
                return Ok(Some(bytes));
            }
        }
        if let Some(bytes) = self.conn.query_row("SELECT bytes FROM kept_files WHERE hash = ?1", [hash], |r| r.get(0)).optional()? {
            return Ok(Some(bytes));
        }
        let bytes = joined(self.conn, hash)?;
        if hash_of(&bytes) == hash {
            return Ok(Some(bytes));
        }
        Ok(self.works.holding(hash).and_then(|db| storage::picture(db, hash).ok()?))
    }

    /// Takes in what it can of the versions another Device has. True if it made a Conflict copy,
    /// which that Device doesn't have yet.
    pub fn take_in(&self, theirs: &[Entry]) -> Result<bool> {
        self.at_once(|| self.take_in_each(theirs))
    }

    fn take_in_each(&self, theirs: &[Entry]) -> Result<bool> {
        let mut made_copy = false;
        for theirs in theirs {
            match self.step(theirs)? {
                Step::Nothing => {}
                Step::Note(entry) => {
                    self.conn.execute("UPDATE files SET versions = ?2, changed_ms = ?3, by_device = ?4 WHERE key = ?1",
                                      params![entry.key(), versions_bytes(&entry.versions), entry.changed_ms as i64, entry.by.0 as i64])?;
                }
                Step::Take { entry, copy } => made_copy |= self.take(&entry, copy)?,
            }
        }
        Ok(made_copy)
    }

    fn take(&self, entry: &Entry, copy: bool) -> Result<bool> {
        if entry.is_newer() {
            if !entry.deleted {
                let Some(bytes) = self.contents(&entry.hash)? else { return Ok(false) };
                self.conn.execute("INSERT OR IGNORE INTO kept_files (hash, bytes) VALUES (?1, ?2)", params![entry.hash, bytes])?;
                self.conn.execute("DELETE FROM chunks WHERE hash = ?1", [&entry.hash])?;
            }
            self.record(entry, None)?;
            self.drop_kept()?;
            return Ok(false);
        }
        // A Past picture of a Work that hasn't arrived waits for it.
        let Some(file) = self.place(&entry.path) else { return Ok(false) };
        let mine = self.entry(&entry.key())?.filter(|m| !m.deleted);
        let old = mine.as_ref().and_then(|m| self.place(&m.path));
        let on_disk = old.as_ref().and_then(|file| std::fs::read(file).ok());
        // Changed since it was looked at: next time it's a version of its own.
        if on_disk.as_ref().map(|b| hash_of(b)) != mine.as_ref().map(|m| m.hash.clone()) {
            return Ok(false);
        }
        if mine.is_none() && !entry.deleted && file.exists() {
            return Ok(false); // made since
        }
        if behind_link(self.root, &file) {
            if !entry.deleted {
                self.refuse(entry, BEHIND_LINK)?;
            }
            return Ok(false);
        }
        if entry.deleted {
            if let Some(old) = old {
                if std::fs::remove_file(&old).is_err() {
                    return Ok(false); // in use: tried again next time
                }
                self.drop_empty_folders(&old);
            }
            self.record(entry, None)?;
            return Ok(false);
        }
        let Some(bytes) = self.contents(&entry.hash)? else { return Ok(false) };
        if let Err(reason) = carried::check(&entry.path, &bytes) {
            self.refuse(entry, &reason)?;
            self.conn.execute("DELETE FROM chunks WHERE hash = ?1", [&entry.hash])?;
            return Ok(false);
        }
        let copied = match (&mine, &on_disk) {
            (Some(mine), Some(bytes)) if copy => {
                // A second later in its name for each other copy that has it already.
                let copy = (0..).map(|s| self.root.join(conflicts::copy_name(&mine.path, mine.changed_ms + s * 1000, mine.by)))
                    .find(|copy| std::fs::read(copy).map_or(!copy.exists(), |there| there == *bytes))
                    .expect("some name is free");
                write_whole(&copy, bytes)?;
                true
            }
            _ => false,
        };
        if let Some(old) = old.filter(|old| *old != file) {
            let _ = std::fs::remove_file(old); // the same name in other capitals
        }
        if write_whole(&file, &bytes).is_err() {
            return Ok(copied); // in use: tried again next time, its contents kept
        }
        self.record(entry, std::fs::metadata(&file).ok().map(|m| seen(&m)))?;
        self.conn.execute("DELETE FROM chunks WHERE hash = ?1", [&entry.hash])?;
        Ok(copied)
    }

    /// Removes the folders a deleted file leaves empty, up to the folder of its kind.
    fn drop_empty_folders(&self, file: &Path) {
        let mut folder = file.parent();
        while let Some(dir) = folder.filter(|d| d.parent().is_some_and(|p| p != self.root) && *d != self.root) {
            if std::fs::remove_dir(dir).is_err() {
                return; // not empty
            }
            folder = dir.parent();
        }
    }

    /// How much of `hash` has arrived.
    pub fn arrived(&self, hash: &str) -> Result<u64> {
        Ok(self.conn.query_row("SELECT COALESCE(SUM(LENGTH(bytes)), 0) FROM chunks WHERE hash = ?1", [hash], |r| r.get::<_, i64>(0))? as u64)
    }
}

/// What has arrived of a file's contents.
fn joined(conn: &Connection, hash: &str) -> Result<Vec<u8>> {
    let mut stmt = conn.prepare("SELECT bytes FROM chunks WHERE hash = ?1 ORDER BY at")?;
    let mut bytes = Vec::new();
    for chunk in stmt.query_map([hash], |r| r.get::<_, Vec<u8>>(0))? {
        bytes.extend(chunk?);
    }
    Ok(bytes)
}

/// Is what arrived really the file with this hash?
pub(crate) fn arrived_whole(conn: &Connection, hash: &str) -> Result<bool> {
    Ok(hash_of(&joined(conn, hash)?) == hash)
}

fn entry_of(r: &rusqlite::Row) -> rusqlite::Result<Entry> {
    let bytes: Vec<u8> = r.get(5)?;
    let mut reader = Reader { bytes: &bytes, at: 0 };
    let mut versions = Versions::new();
    while let (Ok(device), Ok(n)) = (reader.u32(), reader.uint()) {
        versions.insert(DeviceId(device), n);
    }
    Ok(Entry {
        path: r.get(0)?,
        format: r.get::<_, i64>(1)? as u64,
        deleted: r.get(2)?,
        hash: r.get(3)?,
        size: r.get::<_, i64>(4)? as u64,
        versions,
        changed_ms: r.get::<_, i64>(6)? as u64,
        by: DeviceId(r.get::<_, i64>(7)? as u32),
    })
}

fn versions_bytes(versions: &Versions) -> Vec<u8> {
    let mut w = Writer(Vec::new());
    for (device, n) in versions {
        w.uint(device.0 as u64);
        w.uint(*n);
    }
    w.0
}

/// A file's size and time (ns since 1970) as it is now.
fn seen(meta: &std::fs::Metadata) -> (u64, i64) {
    let time = meta.modified().ok().and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map_or(0, |d| d.as_nanos() as i64);
    (meta.len(), time)
}

/// The files in the folders Device sync carries files from, as their paths in the Vault, sorted.
/// Hidden files, those still being written and links are left out.
pub fn files_in(root: &Path) -> Result<Vec<(String, PathBuf)>> {
    let mut found = Vec::new();
    let mut folders: Vec<(String, PathBuf)> = carried::FOLDERS.iter().map(|f| (f.to_string(), root.join(f))).collect();
    // The Vault's folder itself gone (an unplugged drive) must not read as everything deleted.
    std::fs::read_dir(root)?;
    while let Some((path, folder)) = folders.pop() {
        match std::fs::symlink_metadata(&folder) {
            Ok(meta) if meta.is_dir() => {}
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e.into()),
            _ => continue,
        }
        for entry in std::fs::read_dir(&folder)? {
            let entry = entry?;
            let Ok(name) = entry.file_name().into_string() else { continue };
            if name.starts_with('.') || name.ends_with(".part") {
                continue;
            }
            let (path, kind) = (format!("{path}/{name}"), entry.file_type()?);
            if kind.is_dir() {
                folders.push((path, entry.path()));
            } else if kind.is_file() {
                found.push((path, entry.path()));
            }
        }
    }
    found.sort();
    Ok(found)
}

const BEHIND_LINK: &str = "its place here is a link to another folder";

/// Does the way from `root` to `file` go through a link (or a junction)? Nothing is written, or
/// taken for deleted, on its other side.
fn behind_link(root: &Path, file: &Path) -> bool {
    let mut at = root.to_path_buf();
    file.strip_prefix(root).unwrap_or(file).components().any(|part| {
        at.push(part);
        std::fs::symlink_metadata(&at).is_ok_and(|m| m.file_type().is_symlink())
    })
}

/// Writes a file whole: beside its place first, then renamed into it.
fn write_whole(file: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    let folder = file.parent().ok_or("a file without a folder")?;
    std::fs::create_dir_all(folder)?;
    let partial = folder.join(format!(".{}.writing", &hash_of(bytes)[..16]));
    let written = (|| {
        let mut out = std::fs::File::create(&partial)?;
        out.write_all(bytes)?;
        out.sync_all()?;
        drop(out);
        std::fs::rename(&partial, file)
    })();
    if written.is_err() {
        let _ = std::fs::remove_file(&partial);
    }
    Ok(written?)
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Not reachable from outside: it takes an app that is updated between two sessions.
    #[test]
    fn a_kept_file_is_written_once_the_app_knows_its_kind() {
        let dir = tempfile::tempdir().unwrap();
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        let works = Works::default();
        let files = Files { root: dir.path(), device: DeviceId(1), conn: &conn, works: &works, peer: None };
        let entry = Entry {
            path: "styles/A5.typ".into(), format: carried::LIST_FORMAT, deleted: false, hash: hash_of(b"x"), size: 1,
            versions: Versions::from([(DeviceId(2), 1)]), changed_ms: 1, by: DeviceId(2),
        };
        files.record(&entry, None).unwrap();
        conn.execute("INSERT INTO kept_files (hash, bytes) VALUES (?1, ?2)", params![entry.hash, b"x"]).unwrap();
        files.look().unwrap();
        assert_eq!(std::fs::read(dir.path().join("styles/A5.typ")).unwrap(), b"x");
        assert_eq!(files.index().unwrap(), [entry], "it's the same version still");
    }
}
