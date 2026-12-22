//! Device sync's bundles (ADR 0026): a Device's Changes, numbered, and the sync session that
//! swaps them between two Vault folders over any two-way connection.
//!
//! - Each Device numbers its bundles in one sequence per Vault, with no gaps: 1, 2, 3...
//!   Bundle numbers aren't Change counters, which can legitimately skip.
//! - Each bundle says what it builds on: the highest bundle its Device had from each Device.
//!   One whose prerequisites haven't arrived waits. That matters: the engine panics on text
//!   whose parent it hasn't seen, and a Doc's version records only the highest counter per
//!   Device, so a gap would be misreported as having everything.
//! - Taking one in is all or nothing: its Changes go into its Work's History in one transaction.
//! - What a Vault folder holds is kept in its sync file, beside `vault.db`.
//!
//! For now a bundle carries one Work's Changes, or `vault.db`'s. Text files are never sent:
//! each Device writes its own from the History.

use std::collections::BTreeMap;
use std::error::Error;
use std::io::{Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};

use rusqlite::{params, Connection, OptionalExtension};

use crate::change::{Change, ChangeKind, CharRange, InsertRun, NoticeKey, Span};
use crate::doc::Doc;
use crate::ids::{ChangeId, CharId, DeviceId, Hlc, Side};
use crate::storage;

pub(crate) type Result<T> = std::result::Result<T, Box<dyn Error + Send + Sync>>;

/// The sync file: what this Vault folder holds of Device sync. Hidden, so it's never a Work.
pub const SYNC_FILE: &str = ".sync.db";
/// The file that makes a folder a Vault (the app's `VAULT_FILE`).
pub const VAULT_FILE: &str = "vault.db";
/// The newest bundle format this app reads and writes.
pub const BUNDLE_FORMAT: u64 = 1;
/// How a bundle names `vault.db` instead of a Work ID.
const VAULT_KEY: &str = "vault";

/// Held while bundling or taking a bundle in: two sync sessions at once (one each way, or with
/// two Devices) mustn't give two bundles one number, or write one History together.
static WRITING: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn writing() -> std::sync::MutexGuard<'static, ()> {
    WRITING.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// What a Vault folder holds: the highest bundle it has from each Device. It has every bundle
/// below that too, since a bundle is only taken in after the one before it.
pub type Holdings = BTreeMap<DeviceId, u64>;

/// What became of a bundle that arrived.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TakeIn {
    /// Its Changes are in its Work's History.
    Taken,
    /// What it builds on hasn't arrived: it's kept until that has, and nothing is written.
    Waiting,
    /// This Vault folder had it already.
    AlreadyHad,
    /// It's in a newer format than this app reads, or its Work is waiting on one that is: it's
    /// kept as it came, passed on, and its Work reported as a Sync problem.
    KeptUnread,
}

/// A Work this Vault folder can't take in yet.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncProblem {
    /// The Work's path in the Vault, without `.db`, as the Device that sent it had it.
    pub work: String,
    /// It was sent in a newer format: updating the app takes it in.
    pub newer: bool,
}

/// One Vault folder's side of Device sync, as `device`.
pub struct Bundles {
    root: PathBuf,
    device: DeviceId,
}

/// The part of a bundle every format keeps the same, so that an app can pass on, and report,
/// a bundle it can't read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Header {
    pub format: u64,
    pub device: DeviceId,
    pub number: u64,
    /// The highest bundle its Device had from each Device when making it.
    pub builds_on: Vec<(DeviceId, u64)>,
    /// The Work's ID, or `vault` for `vault.db`.
    pub work: String,
    /// The Work's path in the sending Vault, without `.db`: where it goes in a Vault folder that
    /// doesn't have it yet.
    pub path: String,
}

impl Header {
    /// The header followed by `body`, as a bundle's bytes.
    pub fn encode(&self, body: &[u8]) -> Vec<u8> {
        let mut w = Writer(Vec::new());
        w.uint(self.format);
        w.uint(self.device.0 as u64);
        w.uint(self.number);
        w.uint(self.builds_on.len() as u64);
        for (device, number) in &self.builds_on {
            w.uint(device.0 as u64);
            w.uint(*number);
        }
        w.str(&self.work);
        w.str(&self.path);
        w.0.extend_from_slice(body);
        w.0
    }

    /// A bundle's header, and where its body starts.
    pub fn decode(bytes: &[u8]) -> Result<(Header, usize)> {
        let mut r = Reader { bytes, at: 0 };
        let format = r.uint()?;
        let device = DeviceId(r.u32()?);
        let number = r.uint()?;
        let n = r.len()?;
        let builds_on = (0..n).map(|_| Ok((DeviceId(r.u32()?), r.uint()?))).collect::<Result<Vec<_>>>()?;
        let work = r.str()?;
        let path = r.str()?;
        Ok((Header { format, device, number, builds_on, work, path }, r.at))
    }
}

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS bundles (
        device INTEGER NOT NULL,
        number INTEGER NOT NULL,
        state TEXT NOT NULL,       -- 'taken', 'waiting' or 'kept' (kept unread)
        work TEXT NOT NULL,
        path TEXT NOT NULL,
        held INTEGER,              -- the order bundles came to be held in (NULL while waiting)
        bytes BLOB NOT NULL,
        PRIMARY KEY (device, number)
    );
    -- This Device's Changes that are in a bundle already, by Work.
    CREATE TABLE IF NOT EXISTS bundled (
        work TEXT NOT NULL,
        change TEXT NOT NULL,
        PRIMARY KEY (work, change)
    );
";

impl Bundles {
    pub fn open(root: &Path, device: DeviceId) -> Result<Bundles> {
        let bundles = Bundles { root: root.to_path_buf(), device };
        bundles.conn()?;
        Ok(bundles)
    }

    /// The Vault's folder.
    pub fn root(&self) -> &Path {
        &self.root
    }

    fn conn(&self) -> Result<Connection> {
        let conn = Connection::open(self.root.join(SYNC_FILE))?;
        conn.execute_batch(SCHEMA)?;
        Ok(conn)
    }

    /// What this Vault folder holds.
    pub fn holds(&self) -> Result<Holdings> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT device, MAX(number) FROM bundles WHERE state != 'waiting' GROUP BY device")?;
        let rows = stmt.query_map([], |r| Ok((DeviceId(r.get::<_, i64>(0)? as u32), r.get::<_, i64>(1)? as u64)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }

    /// The bundles a Vault folder holding `theirs` lacks, in an order it can take them in.
    pub fn lacking(&self, theirs: &Holdings) -> Result<Vec<Vec<u8>>> {
        let conn = self.conn()?;
        let mut stmt = conn.prepare("SELECT device, number, bytes FROM bundles WHERE state != 'waiting' ORDER BY held")?;
        let rows = stmt.query_map([], |r| Ok((DeviceId(r.get::<_, i64>(0)? as u32), r.get::<_, i64>(1)? as u64, r.get::<_, Vec<u8>>(2)?)))?;
        let mut lacking = Vec::new();
        for row in rows {
            let (device, number, bytes) = row?;
            if number > theirs.get(&device).copied().unwrap_or(0) {
                lacking.push(bytes);
            }
        }
        Ok(lacking)
    }

    /// Turns this Device's Changes that aren't in a bundle yet into bundles: one per Work.
    pub fn bundle_new(&mut self) -> Result<()> {
        let _writing = writing();
        let conn = self.conn()?;
        for (key, path, db) in self.histories()? {
            let changes = storage::read_all(&db).map_err(|e| e.to_string())?;
            let bundled: std::collections::HashSet<String> = {
                let mut stmt = conn.prepare("SELECT change FROM bundled WHERE work = ?1")?;
                let rows = stmt.query_map([&key], |r| r.get::<_, String>(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            let new: Vec<Change> = changes.into_iter()
                .filter(|c| c.id.device == self.device && !bundled.contains(&c.id.to_string()))
                .collect();
            if new.is_empty() {
                continue;
            }
            let holds = self.holds()?;
            let number = holds.get(&self.device).copied().unwrap_or(0) + 1;
            let header = Header {
                format: BUNDLE_FORMAT,
                device: self.device,
                number,
                builds_on: holds.into_iter().collect(),
                work: key.clone(),
                path,
            };
            let mut body = Writer(Vec::new());
            body.uint(new.len() as u64);
            for change in &new {
                body.change(change);
            }
            let tx = conn.unchecked_transaction()?;
            store(&tx, &header, "taken", &header.encode(&body.0))?;
            for change in &new {
                tx.execute("INSERT OR IGNORE INTO bundled (work, change) VALUES (?1, ?2)", params![key, change.id.to_string()])?;
            }
            tx.commit()?;
        }
        Ok(())
    }

    /// Takes in a bundle that arrived, and any waiting one it lets through.
    pub fn take_in(&mut self, bytes: &[u8]) -> Result<TakeIn> {
        let _writing = writing();
        let (header, _) = Header::decode(bytes)?;
        let conn = self.conn()?;
        let state: Option<String> = conn
            .query_row("SELECT state FROM bundles WHERE device = ?1 AND number = ?2",
                       params![header.device.0 as i64, header.number as i64], |r| r.get(0))
            .optional()?;
        match state.as_deref() {
            Some("waiting") => return Ok(TakeIn::Waiting),
            Some(_) => return Ok(TakeIn::AlreadyHad),
            None => {}
        }
        let outcome = self.take_in_ready(&conn, &header, bytes)?;
        if outcome == TakeIn::Waiting {
            store(&conn, &header, "waiting", bytes)?;
        } else {
            self.take_in_waiting(&conn)?;
        }
        Ok(outcome)
    }

    /// Takes in the waiting bundles that can be now, until none can.
    fn take_in_waiting(&mut self, conn: &Connection) -> Result<()> {
        loop {
            let waiting: Vec<Vec<u8>> = {
                let mut stmt = conn.prepare("SELECT bytes FROM bundles WHERE state = 'waiting' ORDER BY device, number")?;
                let rows = stmt.query_map([], |r| r.get::<_, Vec<u8>>(0))?;
                rows.collect::<rusqlite::Result<_>>()?
            };
            let mut progress = false;
            for bytes in waiting {
                let (header, _) = Header::decode(&bytes)?;
                if self.take_in_ready(conn, &header, &bytes)? != TakeIn::Waiting {
                    progress = true;
                }
            }
            if !progress {
                return Ok(());
            }
        }
    }

    /// Takes a bundle in if what it builds on is here, and records it as held. Waiting if not
    /// (nothing recorded).
    fn take_in_ready(&mut self, conn: &Connection, header: &Header, bytes: &[u8]) -> Result<TakeIn> {
        let holds = self.holds()?;
        let held = |device: DeviceId| holds.get(&device).copied().unwrap_or(0);
        let ready = held(header.device) + 1 == header.number
            && header.builds_on.iter().all(|&(device, number)| held(device) >= number);
        if !ready {
            return Ok(TakeIn::Waiting);
        }
        if header.format > BUNDLE_FORMAT || self.builds_on_unread(conn, header)? {
            store(conn, header, "kept", bytes)?;
            return Ok(TakeIn::KeptUnread);
        }
        let (_, body_at) = Header::decode(bytes)?;
        let changes = decode_changes(&bytes[body_at..])?;
        let db = self.history_of(&header.work, &header.path)?;
        let device = self.device;
        let written = catch_unwind(AssertUnwindSafe(|| -> std::result::Result<bool, String> {
            let mut doc = if db.exists() { storage::load(&db, device).map_err(|e| e.to_string())?.1 } else { Doc::new(device) };
            let mut new: Vec<Change> = changes.into_iter().filter(|c| !doc.has(c.id)).collect();
            // Changes that reached the sender some other way (through Syncthing) aren't in what
            // its bundle says it builds on: until they're here too, the engine mustn't see it.
            let here = |id: ChangeId| doc.has(id) || new.iter().any(|c| c.id == id);
            if new.iter().any(|c| refers_to(c).into_iter().any(|id| !here(id))) {
                return Ok(false);
            }
            new.sort_by_key(|c| c.order_key()); // what `apply_all` needs, whatever the sender did
            doc.apply_all(&new);
            if let Some(parent) = db.parent() {
                std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            storage::save(&db, &new, &doc).map_err(|e| e.to_string())?;
            Ok(true)
        }));
        match written {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => return Ok(TakeIn::Waiting),
            Ok(Err(e)) => return Err(e.into()),
            Err(_) => return Err(format!("bundle {}:{} couldn't be taken in", header.device, header.number).into()),
        }
        store(conn, header, "taken", bytes)?;
        Ok(TakeIn::Taken)
    }

    /// Does this bundle build on one for the same Work that this app couldn't read? Then it may
    /// build on Changes this Vault folder doesn't have.
    fn builds_on_unread(&self, conn: &Connection, header: &Header) -> Result<bool> {
        let mut stmt = conn.prepare("SELECT device, number FROM bundles WHERE state = 'kept' AND work = ?1")?;
        let rows = stmt.query_map([&header.work], |r| Ok((DeviceId(r.get::<_, i64>(0)? as u32), r.get::<_, i64>(1)? as u64)))?;
        for row in rows {
            let (device, number) = row?;
            if header.builds_on.iter().any(|&(d, n)| d == device && n >= number) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// The Works with bundles this app couldn't read: each is a Sync problem until the app is
    /// updated.
    pub fn problems(&self) -> Result<Vec<SyncProblem>> {
        let conn = self.conn()?;
        let kept: Vec<(String, String)> = {
            let mut stmt = conn.prepare("SELECT DISTINCT work, path FROM bundles WHERE state = 'kept' ORDER BY work")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<_>>()?
        };
        let here = self.histories()?;
        let mut problems: Vec<SyncProblem> = Vec::new();
        for (work, sent_as) in kept {
            // Its place here if this Vault folder has it, else where the sender had it.
            let path = here.iter().find(|(key, _, _)| *key == work).map_or(sent_as, |(_, path, _)| path.clone());
            let problem = SyncProblem { work: path, newer: true };
            if !problems.contains(&problem) {
                problems.push(problem);
            }
        }
        Ok(problems)
    }

    /// Where a Work's History is in this Vault folder: found by its ID; if it isn't here yet,
    /// at its place in `vault.db` (which a sender sends first), or else at `path`, where the
    /// sender has it. Never another Work's: where one is there already (two Works given the
    /// same place on two Devices), at `(2)`, `(3)`… until it's moved to its place.
    fn history_of(&self, key: &str, path: &str) -> Result<PathBuf> {
        if key == VAULT_KEY {
            return Ok(self.root.join(VAULT_FILE));
        }
        for (found, _, db) in self.histories()? {
            if found == key {
                return Ok(db);
            }
        }
        let vault = self.root.join(VAULT_FILE);
        let recorded = if vault.exists() {
            let (_, doc) = storage::load(&vault, self.device).map_err(|e| e.to_string())?;
            crate::places::places(&doc).get(key).map(|place| place.path())
        } else {
            None
        };
        let path = recorded.as_deref().unwrap_or(path);
        for n in 1.. {
            let free = if n == 1 { path.to_string() } else { format!("{path} ({n})") };
            let db = self.root.join(format!("{free}.db"));
            if !db.exists() && !self.root.join(format!("{free}.typ")).exists() {
                return Ok(db);
            }
        }
        unreachable!("some number is free")
    }

    /// Every History in the Vault folder: its key (Work ID, or `vault`), its path without `.db`,
    /// and its file.
    fn histories(&self) -> Result<Vec<(String, String, PathBuf)>> {
        let mut found = Vec::new();
        let vault = self.root.join(VAULT_FILE);
        if vault.is_file() {
            found.push((VAULT_KEY.to_string(), "vault".to_string(), vault));
        }
        let mut folders = vec![self.root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder)? {
                let path = entry?.path();
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
                // Hidden files are never Works, but the trash's are (so it can be restored anywhere).
                let trash = folder == self.root && name == crate::places::TRASH;
                if (name.starts_with('.') && !trash) || name.ends_with(".images") {
                    continue;
                }
                if path.is_dir() {
                    folders.push(path);
                } else if name.ends_with(".db") && path != self.root.join(VAULT_FILE) && crate::conflicts::main_of(&path).is_none() {
                    let Some(key) = storage::identity_cached(&path).map_err(|e| e.to_string())? else { continue };
                    let relative = path.strip_prefix(&self.root).unwrap_or(&path).with_extension("");
                    let relative = relative.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
                    found.push((key, relative, path));
                }
            }
        }
        Ok(found)
    }
}

/// Records a bundle in the sync file, in `state`.
fn store(conn: &Connection, header: &Header, state: &str, bytes: &[u8]) -> Result<()> {
    let held: Option<i64> = if state == "waiting" {
        None
    } else {
        Some(conn.query_row("SELECT COALESCE(MAX(held), 0) + 1 FROM bundles", [], |r| r.get(0))?)
    };
    conn.execute(
        "INSERT OR REPLACE INTO bundles (device, number, state, work, path, held, bytes) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![header.device.0 as i64, header.number as i64, state, header.work, header.path, held, bytes],
    )?;
    Ok(())
}

/// The Changes a Change refers to: those the engine must have seen before it.
fn refers_to(change: &Change) -> Vec<ChangeId> {
    let chars = |ids: &mut Vec<ChangeId>, id: Option<CharId>| ids.extend(id.map(|c| c.change));
    let mut ids = Vec::new();
    match &change.kind {
        ChangeKind::Insert(run) => {
            for id in [run.parent, run.right_origin, run.into] {
                chars(&mut ids, id);
            }
        }
        ChangeKind::Delete(ranges) => ids.extend(ranges.iter().map(|r| r.first.change)),
        ChangeKind::Replace { deleted, inserted } => {
            ids.extend(deleted.iter().map(|r| r.first.change));
            for id in [inserted.parent, inserted.right_origin, inserted.into] {
                chars(&mut ids, id);
            }
        }
        ChangeKind::Revert { targets } => ids.extend(targets),
        ChangeKind::Move { pieces, parent, right_origin, into, .. } => {
            for piece in pieces {
                ids.extend([piece.first.change, piece.last.change]);
                chars(&mut ids, piece.from);
            }
            for id in [*parent, *right_origin, *into] {
                chars(&mut ids, id);
            }
        }
        ChangeKind::Dismiss { notice } => match *notice {
            NoticeKey::Overlap { later, earlier } | NoticeKey::ConcurrentField { later, earlier } => ids.extend([later, earlier]),
            NoticeKey::Loop { skipped } => ids.push(skipped),
            NoticeKey::UnknownTextFile { session } => ids.push(session),
        },
        ChangeKind::SetField { replaces, .. } => ids.extend(replaces),
        ChangeKind::Milestone { .. } => {}
        ChangeKind::Comment { pieces, .. } => {
            for piece in pieces {
                ids.extend([piece.first.change, piece.last.change]);
                chars(&mut ids, piece.from);
            }
        }
        ChangeKind::Reply { comment, .. } => ids.push(*comment),
    }
    ids
}

fn decode_changes(body: &[u8]) -> Result<Vec<Change>> {
    let mut r = Reader { bytes: body, at: 0 };
    let n = r.len()?;
    let changes = (0..n).map(|_| r.change()).collect::<Result<Vec<_>>>()?;
    if r.at != body.len() {
        return Err("trailing bytes in a bundle".into());
    }
    Ok(changes)
}

// ---- The sync session ----

const FRAME_HOLDS: u8 = 1;
const FRAME_BUNDLE: u8 = 2;
const FRAME_DONE: u8 = 3;

/// One sync session with a peer: each side states what it holds, then sends what the other
/// lacks, and takes in what arrives. `read` and `write` are the two halves of one connection.
/// A connection cut off mid-way leaves every bundle taken in so far, and none half taken in;
/// the next session picks up from there.
pub fn session(bundles: &mut Bundles, mut read: impl Read, mut write: impl Write + Send) -> Result<()> {
    bundles.bundle_new()?;
    let mut holds = Writer(Vec::new());
    let mine = bundles.holds()?;
    holds.uint(mine.len() as u64);
    for (device, number) in &mine {
        holds.uint(device.0 as u64);
        holds.uint(*number);
    }
    write_frame(&mut write, FRAME_HOLDS, &holds.0)?;
    let (kind, body) = read_frame(&mut read)?;
    if kind != FRAME_HOLDS {
        return Err("the peer didn't say what it holds".into());
    }
    let theirs: Holdings = {
        let mut r = Reader { bytes: &body, at: 0 };
        let n = r.len()?;
        (0..n).map(|_| Ok((DeviceId(r.u32()?), r.uint()?))).collect::<Result<_>>()?
    };
    let lacking = bundles.lacking(&theirs)?;
    std::thread::scope(|s| {
        let sending = s.spawn(move || -> Result<()> {
            for bundle in &lacking {
                write_frame(&mut write, FRAME_BUNDLE, bundle)?;
            }
            write_frame(&mut write, FRAME_DONE, &[])?;
            write.flush()?;
            Ok(())
        });
        let receiving = (|| -> Result<()> {
            loop {
                let (kind, body) = read_frame(&mut read)?;
                match kind {
                    FRAME_BUNDLE => {
                        bundles.take_in(&body)?;
                    }
                    FRAME_DONE => return Ok(()),
                    other => return Err(format!("unknown frame {other}").into()),
                }
            }
        })();
        let sent = sending.join().map_err(|_| "sending panicked")?;
        receiving.and(sent)
    })
}

pub(crate) fn write_frame(write: &mut impl Write, kind: u8, body: &[u8]) -> Result<()> {
    let len = u32::try_from(body.len() + 1)?;
    write.write_all(&len.to_be_bytes())?;
    write.write_all(&[kind])?;
    write.write_all(body)?;
    Ok(())
}

pub(crate) fn read_frame(read: &mut impl Read) -> Result<(u8, Vec<u8>)> {
    let mut len = [0u8; 4];
    read.read_exact(&mut len)?;
    let len = u32::from_be_bytes(len) as usize;
    if len == 0 {
        return Err("an empty frame".into());
    }
    let mut frame = vec![0u8; len];
    read.read_exact(&mut frame)?;
    let body = frame.split_off(1);
    Ok((frame[0], body))
}

// ---- Changes in binary: varints for numbers, length-prefixed strings ----

pub(crate) struct Writer(pub(crate) Vec<u8>);

impl Writer {
    fn byte(&mut self, b: u8) {
        self.0.push(b);
    }
    pub(crate) fn uint(&mut self, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                self.0.push(b);
                return;
            }
            self.0.push(b | 0x80);
        }
    }
    pub(crate) fn str(&mut self, s: &str) {
        self.uint(s.len() as u64);
        self.0.extend_from_slice(s.as_bytes());
    }
    fn change_id(&mut self, id: ChangeId) {
        self.uint(id.device.0 as u64);
        self.uint(id.counter as u64);
    }
    fn char_id(&mut self, id: CharId) {
        self.change_id(id.change);
        self.uint(id.offset as u64);
    }
    fn opt_char(&mut self, id: Option<CharId>) {
        match id {
            None => self.byte(0),
            Some(id) => {
                self.byte(1);
                self.char_id(id);
            }
        }
    }
    fn opt_change(&mut self, id: Option<ChangeId>) {
        match id {
            None => self.byte(0),
            Some(id) => {
                self.byte(1);
                self.change_id(id);
            }
        }
    }
    fn side(&mut self, side: Side) {
        self.byte(match side {
            Side::Left => 0,
            Side::Right => 1,
        });
    }
    fn ranges(&mut self, ranges: &[CharRange]) {
        self.uint(ranges.len() as u64);
        for r in ranges {
            self.char_id(r.first);
            self.uint(r.len as u64);
        }
    }
    fn run(&mut self, run: &InsertRun) {
        self.str(&run.text);
        self.opt_char(run.parent);
        self.side(run.side);
        self.opt_char(run.right_origin);
        self.opt_char(run.into);
    }
    fn spans(&mut self, spans: &[Span]) {
        self.uint(spans.len() as u64);
        for s in spans {
            self.char_id(s.first);
            self.char_id(s.last);
            self.opt_char(s.from);
        }
    }
    fn seen(&mut self, seen: &[(DeviceId, u32)]) {
        self.uint(seen.len() as u64);
        for (d, c) in seen {
            self.uint(d.0 as u64);
            self.uint(*c as u64);
        }
    }
    fn change(&mut self, c: &Change) {
        self.change_id(c.id);
        self.uint(c.hlc.0);
        self.change_id(c.session);
        match &c.kind {
            ChangeKind::Insert(run) => {
                self.byte(0);
                self.run(run);
            }
            ChangeKind::Delete(ranges) => {
                self.byte(1);
                self.ranges(ranges);
            }
            ChangeKind::Replace { deleted, inserted } => {
                self.byte(2);
                self.ranges(deleted);
                self.run(inserted);
            }
            ChangeKind::Revert { targets } => {
                self.byte(3);
                self.uint(targets.len() as u64);
                for t in targets {
                    self.change_id(*t);
                }
            }
            ChangeKind::Move { pieces, parent, side, right_origin, seen, into } => {
                self.byte(4);
                self.spans(pieces);
                self.opt_char(*parent);
                self.side(*side);
                self.opt_char(*right_origin);
                self.seen(seen);
                self.opt_char(*into);
            }
            ChangeKind::Dismiss { notice } => {
                self.byte(5);
                match *notice {
                    NoticeKey::Overlap { later, earlier } => {
                        self.byte(0);
                        self.change_id(later);
                        self.change_id(earlier);
                    }
                    NoticeKey::Loop { skipped } => {
                        self.byte(1);
                        self.change_id(skipped);
                    }
                    NoticeKey::UnknownTextFile { session } => {
                        self.byte(2);
                        self.change_id(session);
                    }
                    NoticeKey::ConcurrentField { later, earlier } => {
                        self.byte(3);
                        self.change_id(later);
                        self.change_id(earlier);
                    }
                }
            }
            ChangeKind::SetField { record, field, value, replaces } => {
                self.byte(6);
                self.str(record);
                self.str(field);
                self.str(value);
                self.opt_change(*replaces);
            }
            ChangeKind::Milestone { name, seen } => {
                self.byte(7);
                self.str(name);
                self.seen(seen);
            }
            ChangeKind::Comment { pieces, quote, sender, body } => {
                self.byte(8);
                self.spans(pieces);
                self.str(quote);
                self.str(sender);
                self.str(body);
            }
            ChangeKind::Reply { comment, sender, body } => {
                self.byte(9);
                self.change_id(*comment);
                self.str(sender);
                self.str(body);
            }
        }
    }
}

pub(crate) struct Reader<'a> {
    pub(crate) bytes: &'a [u8],
    pub(crate) at: usize,
}

impl Reader<'_> {
    fn byte(&mut self) -> Result<u8> {
        let b = *self.bytes.get(self.at).ok_or("a bundle ends early")?;
        self.at += 1;
        Ok(b)
    }
    pub(crate) fn uint(&mut self) -> Result<u64> {
        let mut v: u64 = 0;
        for shift in (0..64).step_by(7) {
            let b = self.byte()?;
            v |= ((b & 0x7f) as u64) << shift;
            if b & 0x80 == 0 {
                return Ok(v);
            }
        }
        Err("a number too long".into())
    }
    pub(crate) fn u32(&mut self) -> Result<u32> {
        Ok(u32::try_from(self.uint()?).map_err(|_| "a number too large")?)
    }
    /// A count, refused when it couldn't possibly fit in what's left (each item takes a byte).
    fn len(&mut self) -> Result<usize> {
        let n = self.uint()? as usize;
        if n > self.bytes.len() - self.at {
            return Err("a count larger than the bundle".into());
        }
        Ok(n)
    }
    pub(crate) fn str(&mut self) -> Result<String> {
        let n = self.len()?;
        let s = std::str::from_utf8(&self.bytes[self.at..self.at + n])?;
        self.at += n;
        Ok(s.to_string())
    }
    fn change_id(&mut self) -> Result<ChangeId> {
        Ok(ChangeId { device: DeviceId(self.u32()?), counter: self.u32()? })
    }
    fn char_id(&mut self) -> Result<CharId> {
        Ok(CharId { change: self.change_id()?, offset: self.u32()? })
    }
    fn opt_char(&mut self) -> Result<Option<CharId>> {
        Ok(if self.byte()? == 0 { None } else { Some(self.char_id()?) })
    }
    fn opt_change(&mut self) -> Result<Option<ChangeId>> {
        Ok(if self.byte()? == 0 { None } else { Some(self.change_id()?) })
    }
    fn side(&mut self) -> Result<Side> {
        Ok(if self.byte()? == 0 { Side::Left } else { Side::Right })
    }
    fn ranges(&mut self) -> Result<Vec<CharRange>> {
        let n = self.len()?;
        (0..n).map(|_| Ok(CharRange { first: self.char_id()?, len: self.u32()? })).collect()
    }
    fn run(&mut self) -> Result<InsertRun> {
        Ok(InsertRun {
            text: self.str()?,
            parent: self.opt_char()?,
            side: self.side()?,
            right_origin: self.opt_char()?,
            into: self.opt_char()?,
        })
    }
    fn spans(&mut self) -> Result<Vec<Span>> {
        let n = self.len()?;
        (0..n).map(|_| Ok(Span { first: self.char_id()?, last: self.char_id()?, from: self.opt_char()? })).collect()
    }
    fn seen(&mut self) -> Result<Vec<(DeviceId, u32)>> {
        let n = self.len()?;
        (0..n).map(|_| Ok((DeviceId(self.u32()?), self.u32()?))).collect()
    }
    fn change(&mut self) -> Result<Change> {
        let id = self.change_id()?;
        let hlc = Hlc(self.uint()?);
        let session = self.change_id()?;
        let kind = match self.byte()? {
            0 => ChangeKind::Insert(self.run()?),
            1 => ChangeKind::Delete(self.ranges()?),
            2 => ChangeKind::Replace { deleted: self.ranges()?, inserted: self.run()? },
            3 => {
                let n = self.len()?;
                ChangeKind::Revert { targets: (0..n).map(|_| self.change_id()).collect::<Result<_>>()? }
            }
            4 => ChangeKind::Move {
                pieces: self.spans()?,
                parent: self.opt_char()?,
                side: self.side()?,
                right_origin: self.opt_char()?,
                seen: self.seen()?,
                into: self.opt_char()?,
            },
            5 => ChangeKind::Dismiss {
                notice: match self.byte()? {
                    0 => NoticeKey::Overlap { later: self.change_id()?, earlier: self.change_id()? },
                    1 => NoticeKey::Loop { skipped: self.change_id()? },
                    2 => NoticeKey::UnknownTextFile { session: self.change_id()? },
                    3 => NoticeKey::ConcurrentField { later: self.change_id()?, earlier: self.change_id()? },
                    other => return Err(format!("unknown notice {other}").into()),
                },
            },
            6 => ChangeKind::SetField {
                record: self.str()?,
                field: self.str()?,
                value: self.str()?,
                replaces: self.opt_change()?,
            },
            7 => ChangeKind::Milestone { name: self.str()?, seen: self.seen()? },
            8 => ChangeKind::Comment { pieces: self.spans()?, quote: self.str()?, sender: self.str()?, body: self.str()? },
            9 => ChangeKind::Reply { comment: self.change_id()?, sender: self.str()?, body: self.str()? },
            other => return Err(format!("unknown Change kind {other}").into()),
        };
        Ok(Change { id, hlc, session, kind })
    }
}
