use std::error::Error;
use std::path::Path;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
use crate::change::{Change, ChangeKind, CharRange, InsertRun, NoticeKey, Span};
use crate::doc::Doc;
use crate::typst_body::{How, Inclusions, Read, Text, TypstBody};
use crate::ids::{ChangeId, CharId, Side, DeviceId, Hlc};
use std::collections::HashMap;
use rustc_hash::FxHashMap;


type Result<T> = std::result::Result<T, Box<dyn Error>>;

/// How a Side is written in the database.
fn side_to_str(side: Side) -> &'static str {
    match side {
        Side::Left => "L",
        Side::Right => "R",
    }
}

/// The other direction; anything else means the file is damaged.
fn side_from_str(s: &str) -> Result<Side> {
    match s {
        "L" => Ok(Side::Left),
        "R" => Ok(Side::Right),
        other => Err(format!("Invalid side: {other:?}").into()),
    }
}

const SCHEMA: &str = "
CREATE TABLE changes (
    id      TEXT PRIMARY KEY, -- '00000002a:1'
    device  TEXT NOT NULL,
    counter INTEGER NOT NULL,
    hlc     INTEGER NOT NULL, -- Ordering
    time    INTEGER NOT NULL, -- Readable copy of HLC
    kind    TEXT NOT NULL -- 'insert', 'delete', or 'replace'
);
CREATE TABLE insertions (
    change          TEXT PRIMARY KEY REFERENCES changes(id),
    text            TEXT NOT NULL,
    parent          TEXT, -- NULL = root
    side            TEXT NOT NULL CHECK (side IN ('L', 'R')),
    right_origin    TEXT
);
CREATE TABLE deletions (
    change          TEXT REFERENCES changes(id),
    first_char      TEXT NOT NULL,
    len             INTEGER NOT NULL,
    deleted_text    TEXT NOT NULL, -- readable copy
    PRIMARY KEY (change, first_char)
);
";

/// The newest storage version this app writes. A file with a higher one was written by a newer
/// app, which may store things this one doesn't understand, so it isn't touched.
pub const STORAGE_VERSION: i64 = 11;

/// What a `.db` file is, for listing a Vault.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Probe {
    /// A History this app can open.
    History,
    /// A History written by a newer version of the app (this storage version): it can't be opened.
    NewerHistory(i64),
    /// Some other program's database, or an empty file: not a Work.
    NotHistory,
    /// Couldn't be read (damaged, or being written right now): it may well be a Work.
    Unreadable(String),
}

/// Works out what a file is without changing it: opened read-only, so it's never created,
/// migrated or locked for writing. The same rule as `migrate`, next to the storage version.
pub fn probe(path: &Path) -> Probe {
    let inner = || -> Result<Probe> {
        let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        let has_changes: bool = conn.query_row(
            "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'changes')", [], |row| row.get(0))?;
        Ok(match (has_changes, version) {
            (true, v) if v > STORAGE_VERSION => Probe::NewerHistory(v),
            (true, v) if v >= 1 => Probe::History,
            _ => Probe::NotHistory,
        })
    };
    inner().unwrap_or_else(|e| Probe::Unreadable(e.to_string()))
}

// Inner functions take a connection
fn migrate(conn: &Connection) -> Result<()> {
    if conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i64>(0))? == STORAGE_VERSION {
        return Ok(());
    }
    // One at a time: a sync session may open a Work the app is just making.
    static MIGRATING: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _migrating = MIGRATING.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    migrate_to(conn, STORAGE_VERSION)
}

/// A transaction that writes. It waits for its turn to write before it reads anything: one that
/// read first and wrote later is refused at once ("database is locked") if another writes then.
pub(crate) fn writing(conn: &Connection) -> rusqlite::Result<Transaction<'_>> {
    Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
}

/// Brings a History up to storage version `target` (never past it): `STORAGE_VERSION` for real,
/// an older one in tests, to make the files older apps wrote.
fn migrate_to(conn: &Connection, target: i64) -> Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version > STORAGE_VERSION {
        return Err(format!("this History was written by a newer version of the app (storage version {version})").into());
    }
    if version == 0 {
        // Version 0 means a new, empty file. One that already has tables is some other
        // database: never turn it into a History (or merge it and delete it).
        let tables: i64 = conn.query_row("SELECT count(*) FROM sqlite_master", [], |row| row.get(0))?;
        if tables > 0 {
            return Err("this is not a History file".into());
        }
    }
    if version < 1 && 1 <= target {
        conn.execute_batch(&format!("BEGIN; {SCHEMA} PRAGMA user_version = 1; COMMIT;"))?;
    }
    if version < 2 && 2 <= target {
        conn.execute_batch("
        BEGIN;
        CREATE TABLE revert_targets (
            change TEXT NOT NULL REFERENCES changes(id),
            target TEXT NOT NULL REFERENCES changes(id),
            PRIMARY KEY (change, target)
        );
        PRAGMA user_version = 2;
        COMMIT;
        ")?;
    }
    if version < 3 && 3 <= target {
        conn.execute_batch("
        BEGIN;
        CREATE TABLE moves (
            change TEXT PRIMARY KEY REFERENCES changes(id),
            parent TEXT,
            side TEXT NOT NULL CHECK (side IN ('L', 'R')),
            right_origin TEXT
            );
        CREATE TABLE move_pieces (
            change TEXT NOT NULL REFERENCES changes(id),
            piece INTEGER NOT NULL, -- index of the piece in the move
            first_char TEXT NOT NULL,
            last_char TEXT NOT NULL,
            from_anchor TEXT, -- anchor of the piece it was selected from; NULL = the main text
            moved_text TEXT NOT NULL, -- readable copy of the text in the piece
            PRIMARY KEY (change, piece)
            );
        CREATE TABLE move_seen (
            change TEXT NOT NULL REFERENCES changes(id),
            device TEXT NOT NULL,
            counter INTEGER NOT NULL,
            PRIMARY KEY (change, device)
        );
        PRAGMA user_version = 3;
        COMMIT;
        ")?;
    }
    if version < 4 && 4 <= target {
        // The piece text was typed or dropped into. Existing rows get NULL: the main text.
        conn.execute_batch("
        BEGIN;
        ALTER TABLE insertions ADD COLUMN into_anchor TEXT;
        ALTER TABLE moves ADD COLUMN into_anchor TEXT;
        PRAGMA user_version = 4;
        COMMIT;
        ")?;
    }
    if version < 5 && 5 <= target {
        // Dismissed Merge notices. The notice is named by the Moves involved.
        conn.execute_batch("
        BEGIN;
        CREATE TABLE dismissals (
            change      TEXT PRIMARY KEY REFERENCES changes(id),
            notice      TEXT NOT NULL CHECK (notice IN ('overlap', 'loop')),
            move        TEXT NOT NULL, -- overlap: the later Move; loop: the skipped Move
            other_move  TEXT           -- overlap: the earlier Move; loop: NULL
        );
        PRAGMA user_version = 5;
        COMMIT;
        ")?;
    }
    if version < 6 && 6 <= target {
        // Sessions, record fields (such as Device names), and a readable view of the History.
        conn.execute_batch("
        BEGIN;
        ALTER TABLE changes ADD COLUMN session TEXT; -- the Session's first Change; NULL in older rows = its own
        CREATE TABLE fields (
            change  TEXT PRIMARY KEY REFERENCES changes(id),
            record  TEXT NOT NULL,  -- e.g. 'device/0000002a'
            field   TEXT NOT NULL,  -- e.g. 'name'
            value   TEXT NOT NULL
        );
        -- Every Change as a readable sentence: when, which Device, which Session, what kind, what text.
        -- (The Device's latest name; the engine itself also applies Reverts to names.)
        CREATE VIEW history AS
        SELECT
            c.time                          AS time,
            COALESCE(names.name, c.device)  AS device,
            COALESCE(c.session, c.id)       AS session,
            c.kind                          AS kind,
            COALESCE(
                i.text,
                (SELECT group_concat(d.deleted_text, '') FROM deletions d WHERE d.change = c.id),
                (SELECT group_concat(p.moved_text, ' | ') FROM move_pieces p WHERE p.change = c.id),
                (SELECT f.record || ' ' || f.field || ' = ' || f.value FROM fields f WHERE f.change = c.id)
            )                               AS text,
            c.id                            AS id
        FROM changes c
        LEFT JOIN insertions i ON i.change = c.id
        LEFT JOIN (
            SELECT substr(f.record, 8) AS device, f.value AS name, MAX(fc.hlc) AS hlc
            FROM fields f JOIN changes fc ON fc.id = f.change
            WHERE f.record LIKE 'device/%' AND f.field = 'name'
            GROUP BY f.record
        ) names ON names.device = c.device
        ORDER BY c.hlc, c.device;
        PRAGMA user_version = 6;
        COMMIT;
        ")?;
    }
    if version < 7 && 7 <= target {
        // Milestones, and the readable view rebuilt so a Milestone row shows its name.
        conn.execute_batch("
        BEGIN;
        CREATE TABLE milestones (
            change  TEXT PRIMARY KEY REFERENCES changes(id),
            name    TEXT NOT NULL        -- the name it was given (renames are fields)
        );
        CREATE TABLE milestone_seen (    -- what it holds: the highest counter seen from each Device
            change  TEXT NOT NULL REFERENCES changes(id),
            device  TEXT NOT NULL,
            counter INTEGER NOT NULL,
            PRIMARY KEY (change, device)
        );
        DROP VIEW history;
        CREATE VIEW history AS
        SELECT
            c.time                          AS time,
            COALESCE(names.name, c.device)  AS device,
            COALESCE(c.session, c.id)       AS session,
            c.kind                          AS kind,
            COALESCE(
                i.text,
                (SELECT group_concat(d.deleted_text, '') FROM deletions d WHERE d.change = c.id),
                (SELECT group_concat(p.moved_text, ' | ') FROM move_pieces p WHERE p.change = c.id),
                (SELECT f.record || ' ' || f.field || ' = ' || f.value FROM fields f WHERE f.change = c.id),
                (SELECT m.name FROM milestones m WHERE m.change = c.id)
            )                               AS text,
            c.id                            AS id
        FROM changes c
        LEFT JOIN insertions i ON i.change = c.id
        LEFT JOIN (
            SELECT substr(f.record, 8) AS device, f.value AS name, MAX(fc.hlc) AS hlc
            FROM fields f JOIN changes fc ON fc.id = f.change
            WHERE f.record LIKE 'device/%' AND f.field = 'name'
            GROUP BY f.record
        ) names ON names.device = c.device
        ORDER BY c.hlc, c.device;
        PRAGMA user_version = 7;
        COMMIT;
        ")?;
    }
    if version < 8 && 8 <= target {
        // Text files: every one the app writes is recorded with the version it was built from.
        // And `dismissals` accepts a third kind of notice; SQLite can't change a CHECK in place,
        // so the table is rebuilt.
        conn.execute_batch("
        BEGIN;
        CREATE TABLE text_files (
            hash     TEXT PRIMARY KEY,  -- SHA-256 of the file's contents
            version  TEXT NOT NULL,     -- what it was built from: 'device:counter' per Device, comma-separated
            device   TEXT NOT NULL,     -- which Device wrote it
            written  INTEGER NOT NULL,  -- when, in ms since 1970: the latest is the one to compare with
            time     TEXT NOT NULL      -- readable copy
        );
        CREATE TABLE dismissals_new (
            change      TEXT PRIMARY KEY REFERENCES changes(id),
            notice      TEXT NOT NULL CHECK (notice IN ('overlap', 'loop', 'unknown_text_file')),
            move        TEXT NOT NULL, -- overlap: the later Move; loop: the skipped Move; unknown_text_file: the Session
            other_move  TEXT           -- overlap: the earlier Move; otherwise NULL
        );
        INSERT INTO dismissals_new SELECT change, notice, move, other_move FROM dismissals;
        DROP TABLE dismissals;
        ALTER TABLE dismissals_new RENAME TO dismissals;
        PRAGMA user_version = 8;
        COMMIT;
        ")?;
    }
    if version < 9 && 9 <= target {
        // A field records which value it replaced, so two edits made without seeing each other
        // are known as such (older rows have none). And `dismissals` accepts the notice for
        // that; the table is rebuilt to change its CHECK.
        conn.execute_batch("
        BEGIN;
        ALTER TABLE fields ADD COLUMN replaces TEXT; -- the Change whose value this one replaced
        CREATE TABLE dismissals_new (
            change      TEXT PRIMARY KEY REFERENCES changes(id),
            notice      TEXT NOT NULL CHECK (notice IN ('overlap', 'loop', 'unknown_text_file', 'concurrent_field')),
            move        TEXT NOT NULL, -- overlap: the later Move; loop: the skipped Move; unknown_text_file: the Session; concurrent_field: the value shown
            other_move  TEXT           -- overlap: the earlier Move; concurrent_field: the value that lost; otherwise NULL
        );
        INSERT INTO dismissals_new SELECT change, notice, move, other_move FROM dismissals;
        DROP TABLE dismissals;
        ALTER TABLE dismissals_new RENAME TO dismissals;
        PRAGMA user_version = 9;
        COMMIT;
        ")?;
    }
    if version < 10 && 10 <= target {
        // Comments and Replies, and the readable view rebuilt so their rows read as sentences
        // ("Anna commented on "The rain had stopped": too abrupt?").
        conn.execute_batch("
        BEGIN;
        CREATE TABLE comments (
            change  TEXT PRIMARY KEY REFERENCES changes(id),
            sender  TEXT NOT NULL,  -- 'author' or 'reviewer/<id>' (later changes are fields)
            body    TEXT NOT NULL,  -- as first written (later edits are fields)
            quote   TEXT NOT NULL   -- the text it was attached to, as selected
        );
        CREATE TABLE comment_pieces (  -- what it covers: every node from first to last in the tree's fixed order
            change      TEXT NOT NULL REFERENCES changes(id),
            piece       INTEGER NOT NULL,
            first_char  TEXT NOT NULL,
            last_char   TEXT NOT NULL,
            PRIMARY KEY (change, piece)
        );
        CREATE TABLE replies (
            change  TEXT PRIMARY KEY REFERENCES changes(id),
            comment TEXT NOT NULL,  -- the Comment it answers
            sender  TEXT NOT NULL,
            body    TEXT NOT NULL
        );
        DROP VIEW history;
        CREATE VIEW history AS
        WITH sender_names AS (  -- a sender's latest recorded name: 'author' reads as Author
            SELECT f.record AS sender, f.value AS name, MAX(fc.hlc) AS hlc
            FROM fields f JOIN changes fc ON fc.id = f.change
            WHERE f.record LIKE 'reviewer/%' AND f.field = 'name'
            GROUP BY f.record
        )
        SELECT
            c.time                          AS time,
            COALESCE(names.name, c.device)  AS device,
            COALESCE(c.session, c.id)       AS session,
            c.kind                          AS kind,
            COALESCE(
                i.text,
                (SELECT group_concat(d.deleted_text, '') FROM deletions d WHERE d.change = c.id),
                (SELECT group_concat(p.moved_text, ' | ') FROM move_pieces p WHERE p.change = c.id),
                (SELECT f.record || ' ' || f.field || ' = ' || f.value FROM fields f WHERE f.change = c.id),
                (SELECT m.name FROM milestones m WHERE m.change = c.id),
                (SELECT CASE cm.sender WHEN 'author' THEN 'Author' ELSE COALESCE(sn.name, cm.sender) END
                        || ' commented on \"' || cm.quote || '\": ' || cm.body
                 FROM comments cm LEFT JOIN sender_names sn ON sn.sender = cm.sender WHERE cm.change = c.id),
                (SELECT CASE r.sender WHEN 'author' THEN 'Author' ELSE COALESCE(sn.name, r.sender) END
                        || ' replied: ' || r.body
                 FROM replies r LEFT JOIN sender_names sn ON sn.sender = r.sender WHERE r.change = c.id)
            )                               AS text,
            c.id                            AS id
        FROM changes c
        LEFT JOIN insertions i ON i.change = c.id
        LEFT JOIN (
            SELECT substr(f.record, 8) AS device, f.value AS name, MAX(fc.hlc) AS hlc
            FROM fields f JOIN changes fc ON fc.id = f.change
            WHERE f.record LIKE 'device/%' AND f.field = 'name'
            GROUP BY f.record
        ) names ON names.device = c.device
        ORDER BY c.hlc, c.device;
        PRAGMA user_version = 10;
        COMMIT;
        ")?;
    }
    if version < 11 && 11 <= target {
        // The bytes of the Work's Images' current pictures (ADR 0021), once per picture. Not
        // Changes: a Change says which picture an Image got; replaced ones leave for the
        // Past pictures folder beside the Work.
        conn.execute_batch("
        BEGIN;
        CREATE TABLE pictures (
            hash  TEXT PRIMARY KEY,  -- SHA-256 of the bytes, as hex
            bytes BLOB NOT NULL
        );
        PRAGMA user_version = 11;
        COMMIT;
        ")?;
        // A picture moved out to the Past pictures folder must give its space back, or the file
        // never shrinks: that takes incremental vacuuming, which an existing file only gets with
        // one full VACUUM (outside any transaction).
        conn.execute_batch("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;")?;
    }
    Ok(())
}
/// One row in `insertions`. Insert and Replace both write one.
fn write_insertion(conn: &Connection, change: ChangeId, run: &InsertRun) -> Result<()> {
    conn.prepare_cached(
        "INSERT OR IGNORE INTO insertions (change, text, parent, side, right_origin, into_anchor)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
    )?.execute(params![
        change.to_string(),
        run.text,
        run.parent.map(|id| id.to_string()),
        side_to_str(run.side),
        run.right_origin.map(|id| id.to_string()),
        run.into.map(|id| id.to_string()),
    ])?;
    Ok(())
}

/// One row in `deletions` per range, with the deleted text as a readable copy. Delete and
/// Replace both write them.
fn write_deletions(conn: &Connection, change: ChangeId, ranges: &[CharRange], doc: &Doc) -> Result<()> {
    let mut stmt = conn.prepare_cached(
        "INSERT OR IGNORE INTO deletions (change, first_char, len, deleted_text) VALUES (?1, ?2, ?3, ?4)")?;
    for range in ranges {
        stmt.execute(params![change.to_string(), range.first.to_string(), range.len, doc.text_of(range)])?;
    }
    Ok(())
}

/// Writes one Change. Every statement is prepared once per connection (`prepare_cached`), so
/// saving thousands of Changes at once (a Replace all over a novel) doesn't parse them again.
fn write_change(conn: &Connection, change: &Change, doc: &Doc) -> Result<()> {
    let id = change.id.to_string();
    conn.prepare_cached(
        "INSERT OR IGNORE INTO changes (id, device, counter, hlc, time, kind, session)
         VALUES (?1, ?2, ?3, ?4, datetime(?4 / 1000, 'unixepoch'), ?5, ?6)",
    )?.execute(params![
        id,
        change.id.device.to_string(),
        change.id.counter,
        change.hlc.0 as i64,
        match &change.kind {
            ChangeKind::Insert(_) => "insert",
            ChangeKind::Delete(_) => "delete",
            ChangeKind::Replace { .. } => "replace",
            ChangeKind::Revert { .. } => "revert",
            ChangeKind::Move { .. } => "move",
            ChangeKind::Dismiss { .. } => "dismiss",
            ChangeKind::SetField { .. } => "field",
            ChangeKind::Milestone { .. } => "milestone",
            ChangeKind::Comment { .. } => "comment",
            ChangeKind::Reply { .. } => "reply",
        },
        change.session.to_string(),
    ])?;
    match &change.kind {
        ChangeKind::Insert(run) => write_insertion(conn, change.id, run)?,
        ChangeKind::Delete(ranges) => write_deletions(conn, change.id, ranges, doc)?,
        ChangeKind::Replace { deleted, inserted } => {
            write_deletions(conn, change.id, deleted, doc)?;
            write_insertion(conn, change.id, inserted)?;
        }
        ChangeKind::Revert { targets } => {
            // One row per target
            let mut stmt = conn.prepare_cached("INSERT OR IGNORE INTO revert_targets (change, target) VALUES (?1, ?2)")?;
            for target in targets {
                stmt.execute(params![id, target.to_string()])?;
            }
        }
        ChangeKind::Move { pieces, parent, side, right_origin, seen, into } => {
            // Where the anchors go: the same fields an insertion has.
            conn.prepare_cached(
                "INSERT OR IGNORE INTO moves (change, parent, side, right_origin, into_anchor) VALUES (?1, ?2, ?3, ?4, ?5)",
            )?.execute(params![
                id,
                parent.map(|id| id.to_string()),
                side_to_str(*side),
                right_origin.map(|id| id.to_string()),
                into.map(|id| id.to_string()),
            ])?;
            // One row per piece; `piece` is its index, which keeps them in reading order.
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO move_pieces (change, piece, first_char, last_char, from_anchor, moved_text)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            )?;
            for (k, span) in pieces.iter().enumerate() {
                stmt.execute(params![
                    id,
                    k as i64,
                    span.first.to_string(),
                    span.last.to_string(),
                    span.from.map(|id| id.to_string()),
                    doc.piece_text(span),
                ])?;
            }
            // What the moving Device had seen: one row per Device.
            let mut stmt = conn.prepare_cached("INSERT OR IGNORE INTO move_seen (change, device, counter) VALUES (?1, ?2, ?3)")?;
            for (device, counter) in seen {
                stmt.execute(params![id, device.to_string(), counter])?;
            }
        }
        ChangeKind::Dismiss { notice } => {
            let (kind, mv, other) = match notice {
                NoticeKey::Overlap { later, earlier } => ("overlap", later, Some(earlier)),
                NoticeKey::Loop { skipped } => ("loop", skipped, None),
                NoticeKey::UnknownTextFile { session } => ("unknown_text_file", session, None),
                NoticeKey::ConcurrentField { later, earlier } => ("concurrent_field", later, Some(earlier)),
            };
            conn.prepare_cached("INSERT OR IGNORE INTO dismissals (change, notice, move, other_move) VALUES (?1, ?2, ?3, ?4)")?
                .execute(params![id, kind, mv.to_string(), other.map(|o| o.to_string())])?;
        }
        ChangeKind::SetField { record, field, value, replaces } => {
            conn.prepare_cached("INSERT OR IGNORE INTO fields (change, record, field, value, replaces) VALUES (?1, ?2, ?3, ?4, ?5)")?
                .execute(params![id, record, field, value, replaces.map(|r| r.to_string())])?;
        }
        ChangeKind::Milestone { name, seen } => {
            conn.prepare_cached("INSERT OR IGNORE INTO milestones (change, name) VALUES (?1, ?2)")?
                .execute(params![id, name])?;
            let mut stmt = conn.prepare_cached("INSERT OR IGNORE INTO milestone_seen (change, device, counter) VALUES (?1, ?2, ?3)")?;
            for (device, counter) in seen {
                stmt.execute(params![id, device.to_string(), counter])?;
            }
        }
        ChangeKind::Comment { pieces, quote, sender, body } => {
            conn.prepare_cached("INSERT OR IGNORE INTO comments (change, sender, body, quote) VALUES (?1, ?2, ?3, ?4)")?
                .execute(params![id, sender, body, quote])?;
            let mut stmt = conn.prepare_cached(
                "INSERT OR IGNORE INTO comment_pieces (change, piece, first_char, last_char) VALUES (?1, ?2, ?3, ?4)")?;
            for (k, span) in pieces.iter().enumerate() {
                stmt.execute(params![id, k as i64, span.first.to_string(), span.last.to_string()])?;
            }
        }
        ChangeKind::Reply { comment, sender, body } => {
            conn.prepare_cached("INSERT OR IGNORE INTO replies (change, comment, sender, body) VALUES (?1, ?2, ?3, ?4)")?
                .execute(params![id, comment.to_string(), sender, body])?;
        }
    }
    Ok(())
}

fn read_changes(conn: &Connection) -> Result<Vec<Change>> {
    read_changes_of(conn, false)
}

/// `read_changes`, or with `wanted`, only the Changes whose IDs are in the temporary table
/// `wanted` (see `read_new`).
fn read_changes_of(conn: &Connection, wanted: bool) -> Result<Vec<Change>> {
    let only = |column: &str| if wanted { format!(" WHERE {column} IN (SELECT id FROM temp.wanted)") } else { String::new() };
    // Read every row of deletions into a HashMap<ChangeId, Vec<CharRange>> 

    // Pass 1: every deletion range, grouped by the change it belongs to.
    // (The two big passes read text straight from SQLite's buffer instead of copying it into a String first.)
    let mut ranges: FxHashMap<ChangeId, Vec<CharRange>> = FxHashMap::default();
    let mut stmt = conn.prepare(&format!("SELECT change, first_char, len FROM deletions{} ORDER BY rowid", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let change: ChangeId = column(row, 0)?.parse()?;
        let first: CharId = column(row, 1)?.parse()?;
        ranges.entry(change).or_default().push(CharRange { first, len: row.get(2)? });
    }
    // Pass 2: read every row of revert_targets into a HashMap<ChangeId, Vec<ChangeId>>
    let mut revert_targets: HashMap<ChangeId, Vec<ChangeId>> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, target FROM revert_targets{} ORDER BY rowid", only("change")))?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    for row in rows {
        let (change, target) = row?;
        let change: ChangeId = change.parse()?;
        let target: ChangeId = target.parse()?;
        revert_targets.entry(change).or_default().push(target);
    }

    // Pass 3a: read every row of move_seen into a HashMap<ChangeId, Vec<(DeviceId, u32)>>
    let mut move_seen: HashMap<ChangeId, Vec<(DeviceId, u32)>> = HashMap::new();
    // Device IDs are fixed-width hex, so sorting the text sorts the numbers too.
    let mut stmt = conn.prepare(&format!("SELECT change, device, counter FROM move_seen{} ORDER BY change, device", only("change")))?;
    let rows = stmt.query_map([], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, u32>(2)?))
    })?;
    for row in rows {
        let (change, device, counter) = row?;
        let change: ChangeId = change.parse()?;
        let device: DeviceId = device.parse()?;
        move_seen.entry(change).or_default().push((device, counter));
    }
    // Pass 3b: where each Move's anchors go: (parent, side, right_origin, into).
    let mut moves: HashMap<ChangeId, (Option<CharId>, Side, Option<CharId>, Option<CharId>)> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, parent, side, right_origin, into_anchor FROM moves{}", only("change")))?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,         // change
            row.get::<_, Option<String>>(1)?, // parent
            row.get::<_, String>(2)?,         // side
            row.get::<_, Option<String>>(3)?, // right_origin
            row.get::<_, Option<String>>(4)?, // into_anchor
        ))
    })?;
    for row in rows {
        let (change, parent, side, right_origin, into) = row?;
        let change: ChangeId = change.parse()?;
        let parent: Option<CharId> = parent.map(|p| p.parse()).transpose()?;
        let side = side_from_str(&side)?;
        let right_origin: Option<CharId> = right_origin.map(|r| r.parse()).transpose()?;
        let into: Option<CharId> = into.map(|a| a.parse()).transpose()?;
        moves.insert(change, (parent, side, right_origin, into));
    }
    // Pass 3c: every piece, grouped by its Move, in piece order.
    // (moved_text is only a readable copy, so it isn't read back.)
    let mut move_pieces: HashMap<ChangeId, Vec<Span>> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, first_char, last_char, from_anchor FROM move_pieces{} ORDER BY change, piece", only("change")))?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,         // change
            row.get::<_, String>(1)?,         // first_char
            row.get::<_, String>(2)?,         // last_char
            row.get::<_, Option<String>>(3)?, // from_anchor
        ))
    })?;
    for row in rows {
        let (change, first, last, from) = row?;
        let change: ChangeId = change.parse()?;
        let first: CharId = first.parse()?;
        let last: CharId = last.parse()?;
        let from: Option<CharId> = from.map(|f| f.parse()).transpose()?;
        move_pieces.entry(change).or_default().push(Span { first, last, from });
    }

    // Pass 3d: which notice each Dismiss hides.
    let mut dismissals: HashMap<ChangeId, NoticeKey> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, notice, move, other_move FROM dismissals{}", only("change")))?;
    let rows = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,         // change
            row.get::<_, String>(1)?,         // notice
            row.get::<_, String>(2)?,         // move
            row.get::<_, Option<String>>(3)?, // other_move
        ))
    })?;
    for row in rows {
        let (change, notice, mv, other) = row?;
        let change: ChangeId = change.parse()?;
        let mv: ChangeId = mv.parse()?;
        let key = match (notice.as_str(), other) {
            ("overlap", Some(other)) => NoticeKey::Overlap { later: mv, earlier: other.parse()? },
            ("loop", None) => NoticeKey::Loop { skipped: mv },
            ("unknown_text_file", None) => NoticeKey::UnknownTextFile { session: mv },
            ("concurrent_field", Some(other)) => NoticeKey::ConcurrentField { later: mv, earlier: other.parse()? },
            (notice, other) => return Err(format!("Invalid dismissal: {notice} {other:?}").into()),
        };
        dismissals.insert(change, key);
    }

    // Pass 3e: which field each SetField sets.
    let mut fields: HashMap<ChangeId, (String, String, String, Option<ChangeId>)> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, record, field, value, replaces FROM fields{}", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let change: ChangeId = column(row, 0)?.parse()?;
        let replaces = parse_optional(optional_column(row, 4)?)?;
        fields.insert(change, (row.get(1)?, row.get(2)?, row.get(3)?, replaces));
    }

    // Pass 3f: Milestones: their names, and what each holds.
    let mut milestone_names: HashMap<ChangeId, String> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, name FROM milestones{}", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        milestone_names.insert(column(row, 0)?.parse()?, row.get(1)?);
    }
    let mut milestone_seen: HashMap<ChangeId, Vec<(DeviceId, u32)>> = HashMap::new();
    // Device IDs are fixed-width hex, so sorting the text sorts the numbers too.
    let mut stmt = conn.prepare(&format!("SELECT change, device, counter FROM milestone_seen{} ORDER BY change, device", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let change: ChangeId = column(row, 0)?.parse()?;
        let device: DeviceId = column(row, 1)?.parse()?;
        milestone_seen.entry(change).or_default().push((device, row.get(2)?));
    }

    // Pass 3g: Comments, what each covers, and Replies.
    let mut comments: HashMap<ChangeId, (String, String, String)> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, sender, body, quote FROM comments{}", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        comments.insert(column(row, 0)?.parse()?, (row.get(1)?, row.get(2)?, row.get(3)?));
    }
    let mut comment_pieces: HashMap<ChangeId, Vec<Span>> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, first_char, last_char FROM comment_pieces{} ORDER BY change, piece", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let change: ChangeId = column(row, 0)?.parse()?;
        let span = Span { first: column(row, 1)?.parse()?, last: column(row, 2)?.parse()?, from: None };
        comment_pieces.entry(change).or_default().push(span);
    }
    let mut replies: HashMap<ChangeId, (ChangeId, String, String)> = HashMap::new();
    let mut stmt = conn.prepare(&format!("SELECT change, comment, sender, body FROM replies{}", only("change")))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        replies.insert(column(row, 0)?.parse()?, (column(row, 1)?.parse()?, row.get(2)?, row.get(3)?));
    }

    // Pass 4: read every change
    let mut stmt = conn.prepare(&format!(
        "SELECT c.id, c.hlc, c.kind, i.text, i.parent, i.side, i.right_origin, i.into_anchor, c.session
        FROM changes c LEFT JOIN insertions i ON i.change = c.id{}
        ORDER BY c.hlc, c.device",
        only("c.id"),
    ))?;
    let mut changes = Vec::new();
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let id: ChangeId = column(row, 0)?.parse()?;
        let hlc: i64 = row.get(1)?;
        // Rows from before Sessions were stored count as a Session of their own.
        let session: ChangeId = parse_optional(optional_column(row, 8)?)?.unwrap_or(id);
        let kind = match column(row, 2)? {
            "insert" => ChangeKind::Insert(insert_run_from(row)?),
            "delete" => {
                // ChangeKind::Delete with ranges from the HashMap
                let ranges = ranges.remove(&id).ok_or(format!("Missing deletion ranges for change {}", id))?;
                ChangeKind::Delete(ranges)
            }
            "replace" => {
                // Both of the above
                let ranges = ranges.remove(&id).ok_or(format!("Missing deletion ranges for change {}", id))?;
                ChangeKind::Replace { deleted: ranges, inserted: insert_run_from(row)? }
            }
            "revert" => {
                let targets = revert_targets.remove(&id).ok_or(format!("Missing revert targets for change {}", id))?;
                ChangeKind::Revert { targets }
            }
            "move" => {
                let (parent, side, right_origin, into) = moves.remove(&id).ok_or(format!("Missing move info for change {}", id))?;
                let pieces = move_pieces.remove(&id).ok_or(format!("Missing move pieces for change {}", id))?;
                // A Move made before its Device had seen anything has no rows here; that's not an error.
                let seen = move_seen.remove(&id).unwrap_or_default();
                ChangeKind::Move { pieces, parent, side, right_origin, seen, into }
            }
            "dismiss" => {
                let notice = dismissals.remove(&id).ok_or(format!("Missing dismissal for change {}", id))?;
                ChangeKind::Dismiss { notice }
            }
            "field" => {
                let (record, field, value, replaces) = fields.remove(&id).ok_or(format!("Missing field for change {}", id))?;
                ChangeKind::SetField { record, field, value, replaces }
            }
            "milestone" => {
                let name = milestone_names.remove(&id).ok_or(format!("Missing Milestone name for change {}", id))?;
                // A Milestone made before its Device had seen anything holds nothing; that's not an error.
                let seen = milestone_seen.remove(&id).unwrap_or_default();
                ChangeKind::Milestone { name, seen }
            }
            "comment" => {
                let (sender, body, quote) = comments.remove(&id).ok_or(format!("Missing Comment for change {}", id))?;
                // A Work comment has no pieces (ADR 0017).
                let pieces = comment_pieces.remove(&id).unwrap_or_default();
                ChangeKind::Comment { pieces, quote, sender, body }
            }
            "reply" => {
                let (comment, sender, body) = replies.remove(&id).ok_or(format!("Missing Reply for change {}", id))?;
                ChangeKind::Reply { comment, sender, body }
            }
            other => return Err(format!("Unknown change kind: {}", other).into()),
        };
        changes.push(Change { id, hlc: Hlc(hlc as u64), session, kind });
    }
    Ok(changes)
}

/// Builds an InsertRun from columns 3..=7 of a Change row (text, parent, side, right_origin,
/// into_anchor). Insert and Replace both use it.
fn insert_run_from(row: &rusqlite::Row) -> Result<InsertRun> {
    Ok(InsertRun {
        text: optional_column(row, 3)?.ok_or("Missing text for an insertion")?.to_string(),
        parent: parse_optional(optional_column(row, 4)?)?,
        side: side_from_str(optional_column(row, 5)?.unwrap_or(""))?,
        right_origin: parse_optional(optional_column(row, 6)?)?,
        into: parse_optional(optional_column(row, 7)?)?,
    })
}

/// A text column, borrowed from SQLite's buffer (no copy).
fn column<'row>(row: &'row rusqlite::Row, i: usize) -> Result<&'row str> {
    Ok(row.get_ref(i)?.as_str()?)
}

/// A text column that may be NULL, borrowed from SQLite's buffer.
fn optional_column<'row>(row: &'row rusqlite::Row, i: usize) -> Result<Option<&'row str>> {
    Ok(row.get_ref(i)?.as_str_or_null()?)
}

/// Parses an optional ID; a damaged one is an error, never silently None.
fn parse_optional<T: std::str::FromStr<Err = String>>(s: Option<&str>) -> Result<Option<T>> {
    Ok(s.map(|s| s.parse::<T>()).transpose()?)
}

// public functions open the file do one thing then close it.
/// Saves Changes to a History. Saving one that's already there is fine (nothing happens), but a
/// different Change under the same ID is refused, and nothing is written: the file comes from a
/// copy of this History that went its own way, and mixing the two would break it (later Changes
/// would build on text the file doesn't have).
pub fn save(path: &Path, changes: &[Change], doc: &Doc) -> Result<()> {
    save_with_pictures(path, changes, doc, &[])
}

/// `save`, with the pictures its Changes give Images (each by hash), all or nothing: the History
/// file never names a picture that was at hand but isn't in it.
pub fn save_with_pictures(path: &Path, changes: &[Change], doc: &Doc, pictures: &[(String, Vec<u8>)]) -> Result<()> {
    // Open the database, migrate if necessary, and write all changes.
    let conn = Connection::open(path)?;
    migrate(&conn)?;
    let tx = writing(&conn)?;
    let differing = differing_ids(&tx, changes)?;
    if !differing.is_empty() {
        return Err(Box::new(SameIdDifferentContent { ids: differing }));
    }
    for change in changes {
        write_change(&tx, change, doc)?;
    }
    for (hash, bytes) in pictures {
        tx.execute("INSERT OR IGNORE INTO pictures (hash, bytes) VALUES (?1, ?2)", params![hash, bytes])?;
    }
    tx.commit()?;
    Ok(())
}

/// The IDs of `changes` that the file already has as a different Change. (Two Changes with one
/// ID are told apart by their time: a Device never gives two of its Changes the same one.)
fn differing_ids(conn: &Connection, changes: &[Change]) -> Result<Vec<String>> {
    let mut stmt = conn.prepare_cached("SELECT hlc FROM changes WHERE id = ?1")?;
    let mut differing = Vec::new();
    for change in changes {
        let id = change.id.to_string();
        let hlc: Option<i64> = stmt.query_row([&id], |r| r.get(0)).optional()?;
        if hlc.is_some_and(|hlc| hlc != change.hlc.0 as i64) {
            differing.push(id);
        }
    }
    Ok(differing)
}

/// Does the History in `db` agree with `changes` (known to belong to it)? False if it has any
/// of their IDs as a different Change: then it's a copy that went its own way. Read-only.
pub fn agrees_with(db: &Path, changes: &[Change]) -> Result<bool> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    Ok(differing_ids(&conn, changes)?.is_empty())
}
/// Every Change in a History file, in the fixed Change order.
pub fn read_all(path: &Path) -> Result<Vec<Change>> {
    let conn = Connection::open(path)?;
    migrate(&conn)?;
    let as_one = conn.unchecked_transaction()?; // the file as it is at one moment
    read_changes(&as_one)
}

/// What taking in another Device's writes needs: the ID and time of every Change in a History
/// file (to check against), and in full, in the fixed Change order, only those `known` says
/// aren't known yet. While another Device writes to a long History, reading every Change every
/// few seconds would be slow; their IDs alone are quick.
pub fn read_new(path: &Path, known: impl Fn(ChangeId) -> bool) -> Result<(Vec<(ChangeId, Hlc)>, Vec<Change>)> {
    let conn = Connection::open(path)?;
    migrate(&conn)?;
    let _as_one = conn.unchecked_transaction()?; // the file as it is at one moment
    let mut all = Vec::new();
    {
        let mut stmt = conn.prepare("SELECT id, hlc FROM changes")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: ChangeId = column(row, 0)?.parse()?;
            all.push((id, Hlc(row.get::<_, i64>(1)? as u64)));
        }
    }
    let wanted: Vec<String> = all.iter().filter(|(id, _)| !known(*id)).map(|(id, _)| id.to_string()).collect();
    if wanted.is_empty() {
        return Ok((all, Vec::new()));
    }
    conn.execute_batch("CREATE TEMP TABLE wanted (id TEXT PRIMARY KEY)")?;
    {
        let mut insert = conn.prepare("INSERT INTO temp.wanted (id) VALUES (?1)")?;
        for id in &wanted {
            insert.execute([id])?;
        }
    }
    let changes = read_changes_of(&conn, true)?;
    Ok((all, changes))
}

pub fn load(path: &Path, device: DeviceId) -> Result<(Vec<Change>, Doc)> {
    let conn = Connection::open(path)?;
    migrate(&conn)?;
    // The file as it is at one moment: a sync session may be writing it.
    let changes = read_changes(&*conn.unchecked_transaction()?)?;
    let mut doc = Doc::new(device);
    doc.apply_all(&changes); // works out the text once, not after every Change
    Ok((changes, doc))
}
/// Every table that holds Changes:
/// (name, column naming the Change, what the engine reads (must match between copies), columns to copy).
/// Readable copies such as `deleted_text` are copied but not compared: they're written when a
/// Change is saved and may legitimately differ.
const TABLES: &[(&str, &str, &str, &str)] = &[
    ("changes", "id", "id, device, counter, hlc, kind, COALESCE(session, id)", "id, device, counter, hlc, time, kind, session"),
    ("insertions", "change", "change, text, parent, side, right_origin, into_anchor", "change, text, parent, side, right_origin, into_anchor"),
    ("deletions", "change", "change, first_char, len", "change, first_char, len, deleted_text"),
    ("revert_targets", "change", "change, target", "change, target"),
    ("moves", "change", "change, parent, side, right_origin, into_anchor", "change, parent, side, right_origin, into_anchor"),
    ("move_pieces", "change", "change, piece, first_char, last_char, from_anchor", "change, piece, first_char, last_char, from_anchor, moved_text"),
    ("move_seen", "change", "change, device, counter", "change, device, counter"),
    ("dismissals", "change", "change, notice, move, other_move", "change, notice, move, other_move"),
    ("fields", "change", "change, record, field, value, replaces", "change, record, field, value, replaces"),
    ("milestones", "change", "change, name", "change, name"),
    ("milestone_seen", "change", "change, device, counter", "change, device, counter"),
    ("comments", "change", "change, sender, body, quote", "change, sender, body, quote"),
    ("comment_pieces", "change", "change, piece, first_char, last_char", "change, piece, first_char, last_char"),
    ("replies", "change", "change, comment, sender, body", "change, comment, sender, body"),
];

/// Two copies of a History hold the same Change ID with different content. That can only
/// happen if two Devices used the same Device ID, so the merge refuses instead of guessing.
#[derive(Debug)]
pub struct SameIdDifferentContent {
    pub ids: Vec<String>,
}

impl std::fmt::Display for SameIdDifferentContent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "refusing to merge: Changes {} have the same ID but different content in the two files \
                   (two Devices are probably using the same Device ID)", self.ids.join(", "))
    }
}

impl Error for SameIdDifferentContent {}

/// Merges a Conflict copy (`other`) into `main`: every Change from both, nothing lost.
/// All or nothing: if the copies disagree about any Change, or anything fails, `main` is untouched.
pub fn merge(main: &Path, other: &Path) -> Result<()> {
    if !other.is_file() {
        // Opening it would quietly create an empty database.
        return Err(format!("no such file: {}", other.display()).into());
    }
    // A copy that's refused is kept as a Sync problem exactly as the sync tool wrote it, so an
    // older one is brought up to date in a temporary copy, never in place.
    let version: i64 = {
        let conn = Connection::open_with_flags(other, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))?
    };
    let migrated = if version == STORAGE_VERSION { None } else { Some(TempCopy::of(other)?) };
    let source = migrated.as_ref().map_or(other, |copy| copy.path.as_path());
    if migrated.is_some() {
        migrate(&Connection::open(source)?)?;
    }
    let conn = Connection::open(main)?;
    migrate(&conn)?;
    conn.execute("ATTACH DATABASE ?1 AS other", [source.to_string_lossy()])?;
    let result = merge_attached(&conn);
    let detached = conn.execute("DETACH DATABASE other", []);
    // A failed merge's reason matters more than a failed detach after it.
    result?;
    detached?;
    Ok(())
}

/// A copy of a file in the system's temporary folder (not the Vault, which is synced), removed
/// when dropped.
struct TempCopy {
    path: std::path::PathBuf,
}

impl TempCopy {
    fn of(file: &Path) -> Result<TempCopy> {
        use std::sync::atomic::{AtomicU64, Ordering};
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_nanos());
        let name = format!("wrtier-merge-{}-{nanos}-{}.db", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let path = std::env::temp_dir().join(name);
        std::fs::copy(file, &path)?;
        Ok(TempCopy { path })
    }
}

impl Drop for TempCopy {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
        let _ = std::fs::remove_file(self.path.with_extension("db-journal"));
    }
}

fn merge_attached(conn: &Connection) -> Result<()> {
    // 1. Every Change both copies have must be identical, in every table.
    let mut differing: Vec<String> = Vec::new();
    for (table, key, compare, _) in TABLES {
        for (a, b) in [("main", "other"), ("other", "main")] {
            let sql = format!(
                "SELECT {key} FROM (
                     SELECT {compare} FROM {a}.{table} WHERE {key} IN (SELECT id FROM {b}.changes)
                     EXCEPT
                     SELECT {compare} FROM {b}.{table} WHERE {key} IN (SELECT id FROM {a}.changes)
                 )"
            );
            let mut stmt = conn.prepare(&sql)?;
            let mut rows = stmt.query([])?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                if !differing.contains(&id) {
                    differing.push(id);
                }
            }
        }
    }
    if !differing.is_empty() {
        differing.sort();
        return Err(Box::new(SameIdDifferentContent { ids: differing }));
    }

    // 2. Copy everything `main` doesn't have yet, in one transaction. (Text file records too:
    //    the same contents may be recorded by both, with any version that produced them.)
    let tx = writing(&conn)?;
    for (table, _, _, columns) in TABLES {
        tx.execute(&format!("INSERT OR IGNORE INTO main.{table} ({columns}) SELECT {columns} FROM other.{table}"), [])?;
    }
    let columns = "hash, version, device, written, time";
    tx.execute(&format!("INSERT OR IGNORE INTO main.text_files ({columns}) SELECT {columns} FROM other.text_files"), [])?;
    // Pictures too, so the copy's Images have theirs; any no longer needed then leave for the
    // Past pictures folder (`images::settle`).
    tx.execute("INSERT OR IGNORE INTO main.pictures (hash, bytes) SELECT hash, bytes FROM other.pictures", [])?;
    tx.commit()?;
    Ok(())
}

// ---- Pictures (ADR 0021) ----

/// Keeps a picture's bytes in the History file, under `hash` (`images::hash_of` them). Keeping
/// one already there does nothing.
pub fn put_picture(db: &Path, hash: &str, bytes: &[u8]) -> Result<()> {
    let conn = Connection::open(db)?;
    migrate(&conn)?;
    conn.execute("INSERT OR IGNORE INTO pictures (hash, bytes) VALUES (?1, ?2)", params![hash, bytes])?;
    Ok(())
}

/// A picture's bytes, if the History file holds them. Read-only.
pub fn picture(db: &Path, hash: &str) -> Result<Option<Vec<u8>>> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    if !has_pictures(&conn)? {
        return Ok(None);
    }
    Ok(conn.query_row("SELECT bytes FROM pictures WHERE hash = ?1", [hash], |r| r.get(0)).optional()?)
}

/// The pictures the History file holds, by hash. Read-only.
pub fn picture_hashes(db: &Path) -> Result<Vec<String>> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    if !has_pictures(&conn)? {
        return Ok(Vec::new());
    }
    let mut stmt = conn.prepare("SELECT hash FROM pictures ORDER BY hash")?;
    let hashes = stmt.query_map([], |r| r.get(0))?.collect::<std::result::Result<Vec<String>, _>>()?;
    Ok(hashes)
}

/// Drops pictures from the History file and gives their space back. Only for pictures kept
/// elsewhere now (written to the Past pictures folder first).
pub fn drop_pictures(db: &Path, hashes: &[String]) -> Result<()> {
    if hashes.is_empty() {
        return Ok(());
    }
    let conn = Connection::open(db)?;
    migrate(&conn)?;
    let tx = writing(&conn)?;
    for hash in hashes {
        tx.execute("DELETE FROM pictures WHERE hash = ?1", [hash])?;
    }
    tx.commit()?;
    conn.execute_batch("PRAGMA incremental_vacuum;")?;
    Ok(())
}

/// Does this (read-only) connection's file have the pictures table yet?
fn has_pictures(conn: &Connection) -> Result<bool> {
    Ok(conn.query_row("SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pictures')", [], |r| r.get(0))?)
}

// ---- The Text file ----

/// SHA-256 of a Text file's contents, as hex.
fn text_hash(text: &str) -> String {
    use sha2::{Digest, Sha256};
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for b in Sha256::digest(text.as_bytes()) {
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

/// A version as stored: "device:counter" per Device, comma-separated (readable, and sorted).
fn version_to_str(version: &[(DeviceId, u32)]) -> String {
    crate::text_file::version_text(version)
}

fn version_from_str(s: &str) -> Result<Vec<(DeviceId, u32)>> {
    crate::text_file::parse_version(s).ok_or_else(|| format!("a damaged version: {s:?}").into())
}

/// Writes the Work's text to its Text file, and records the file's hash and the version it was
/// built from, so the app recognises it later (on any Device, also in Conflict copies).
/// The file is written next to itself first and then renamed over it, so a crash never leaves
/// half a file. `header`: the Typst the app puts before the text (the Work's Preamble, ADR
/// 0011), or "" for none; it's never part of the Work's text.
pub fn write_text_file(db: &Path, text_file: &Path, doc: &Doc, header: &str, now_ms: u64) -> Result<()> {
    write_text_file_with(db, text_file, doc, header, &Inclusions::new(), now_ms)
}

/// `write_text_file`, with the Work's Inclusions written out as `inclusions` says: at the
/// versions it recorded (ADR 0015). One with no entry is written as a placeholder.
pub fn write_text_file_with(db: &Path, text_file: &Path, doc: &Doc, header: &str, inclusions: &Inclusions, now_ms: u64) -> Result<()> {
    // The header, the text, then the line naming the version it was written from (ADR 0010).
    // The text's Images are named in the folder beside the file, which holds copies of them.
    let how = How::text_file(&images_folder(text_file));
    let body = TypstBody::build(Text::committed(doc), inclusions, &how);
    let text = crate::text_file::with_header_and_marker(header, body.text(), &doc.version());
    let conn = Connection::open(db)?;
    migrate(&conn)?;
    conn.execute(
        "INSERT OR IGNORE INTO text_files (hash, version, device, written, time)
         VALUES (?1, ?2, ?3, ?4, datetime(?4 / 1000, 'unixepoch'))",
        params![text_hash(&text), version_to_str(&doc.version()), doc.device().to_string(), now_ms as i64],
    )?;
    drop(conn); // recorded before the file exists, so a file the app wrote is always recognised
    if std::fs::read(text_file).is_ok_and(|old| old == text.as_bytes()) {
        return Ok(()); // already says exactly this: don't touch it, so the sync tool has nothing to send
    }
    let partial = text_file.with_extension("typ.writing");
    std::fs::write(&partial, &text)?;
    std::fs::rename(&partial, text_file)?;
    Ok(())
}

/// The folder beside a Text file holding copies of its Work's Images, as the file names it:
/// `<Work>.images` (see `images::images_dir`).
fn images_folder(text_file: &Path) -> String {
    let stem = text_file.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_default();
    format!("{stem}.images")
}

/// What reading a Text file found.
#[derive(Debug, PartialEq, Eq)]
pub enum TextFileRead {
    /// The app wrote exactly this, on some Device: nothing to do.
    Known,
    /// It was edited outside the app: these Changes record the edit (already saved).
    Imported(Vec<Change>),
    /// It was edited outside the app, and these Changes record the edit: they're in the `Doc`
    /// already, but saving them failed (`error`). The caller must keep them and save them again
    /// (before any Change made after them), or throw the `Doc` away: Changes made later may
    /// build on them, and a History holding those without these can't be opened.
    NotSaved { changes: Vec<Change>, error: String },
    /// It was written from Changes this History doesn't have yet (another Device's Text file
    /// arrived before its History did). Read it again once they're here.
    NotYet,
}

/// Reads a Text file (or a Conflict copy of one). `doc` must already hold everything in `db`.
///
/// If the app wrote exactly this, on any Device, there's nothing to do. Otherwise it was edited
/// outside the app: the difference from the version it was written from (named on its last
/// line; if that line is gone, the version last written) is recorded as Changes and saved.
pub fn read_text_file(db: &Path, text_file: &Path, doc: &mut Doc, now_ms: u64) -> Result<TextFileRead> {
    let contents = std::fs::read_to_string(text_file)?;
    let conn = Connection::open(db)?;
    migrate(&conn)?;
    let known: bool = conn.query_row("SELECT EXISTS (SELECT 1 FROM text_files WHERE hash = ?1)", [text_hash(&contents)], |r| r.get(0))?;
    if known {
        return Ok(TextFileRead::Known);
    }
    let (text, marked) = crate::text_file::split_marker(&contents);
    // The header isn't the Work's text: an edit made inside it is dropped (the app says so).
    // Nor is an Inclusion's block, which goes back to being the Inclusion's character.
    let (_, text) = crate::text_file::split_header(&text);
    let Read { text, named } = TypstBody::read(&text, crate::paragraphs::at_every_line(doc), &images_folder(text_file));
    let base = match marked {
        Some(version) => {
            let seen: HashMap<DeviceId, u32> = doc.version().into_iter().collect();
            if version.iter().any(|(device, counter)| seen.get(device).is_none_or(|have| have < counter)) {
                return Ok(TextFileRead::NotYet);
            }
            Some(version)
        }
        // No marker (it was removed, or the file comes from elsewhere): the version last written.
        None => conn
            .query_row("SELECT version FROM text_files ORDER BY written DESC, device DESC LIMIT 1", [], |r| r.get::<_, String>(0))
            .optional()?
            .map(|v| version_from_str(&v))
            .transpose()?,
    };
    drop(conn);
    let mut changes = doc.import_text(base.as_deref(), &text, now_ms);
    changes.extend(relink_inclusions(doc, &named, now_ms));
    Ok(match save(db, &changes, doc) {
        Ok(()) => TextFileRead::Imported(changes),
        Err(e) => TextFileRead::NotSaved { changes, error: e.to_string() },
    })
}

/// After an External edit: an Inclusion's block moved in another editor too short a way to be
/// read as a Move becomes a new character, so it gets what its block's start line named
/// (`named`, one per block, in order) copied over. Returns the Changes doing it.
fn relink_inclusions(doc: &mut Doc, named: &[Option<CharId>], now_ms: u64) -> Vec<Change> {
    use crate::change::inclusion_record;
    let found = doc.inclusions();
    if found.len() != named.len() {
        return Vec::new(); // the blocks don't line up with the Inclusions: nothing to go by
    }
    let mut changes = Vec::new();
    for (&(id, _), &old) in found.iter().zip(named) {
        let Some(old) = old.filter(|&old| old != id) else { continue };
        if !doc.fields_of(&inclusion_record(id)).is_empty() || doc.index_of_char(old).is_some() {
            continue; // it has its own, or the one named is still there
        }
        for (field, value) in doc.fields_of(&inclusion_record(old)) {
            changes.push(doc.set_field_local(&inclusion_record(id), &field, &value, now_ms));
        }
    }
    changes
}

/// `read_text_file`, for callers that only need the Changes (none if it was known or not yet).
/// Changes that couldn't be saved are an error: the caller must then throw `doc` away.
pub fn import_text_file(db: &Path, text_file: &Path, doc: &mut Doc, now_ms: u64) -> Result<Vec<Change>> {
    match read_text_file(db, text_file, doc, now_ms)? {
        TextFileRead::Imported(changes) => Ok(changes),
        TextFileRead::Known | TextFileRead::NotYet => Ok(Vec::new()),
        TextFileRead::NotSaved { error, .. } => Err(error.into()),
    }
}

/// A History's first Change, in the fixed Change order, and its time. None for a History with
/// no Changes.
fn first_change(conn: &Connection) -> Result<Option<(ChangeId, Hlc)>> {
    let first: Option<(String, i64)> = conn
        .query_row("SELECT id, hlc FROM changes ORDER BY hlc, device LIMIT 1", [], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?;
    Ok(first.map(|(id, hlc)| Ok::<_, Box<dyn Error>>((id.parse::<ChangeId>()?, Hlc(hlc as u64)))).transpose()?)
}

/// The record and field holding the ID a Work is given when it's made.
pub const WORK_RECORD: &str = "work";
pub const WORK_ID_FIELD: &str = "id";

/// What tells one Work from every other, wherever its files are moved or renamed: the ID it
/// was given when it was made. A Work from before Works had one is known by its first Change
/// and that Change's time (its ID alone isn't enough: Change IDs count up per Work, so every
/// Work a Device makes starts with the same one). None for a History with no Changes. Read-only.
pub fn identity(db: &Path) -> Result<Option<String>> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    // The file as it is at one moment: a Work just being made has no Changes, then has its ID.
    let conn = conn.unchecked_transaction()?;
    let has = |table: &str| conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)", [table], |r| r.get::<_, bool>(0));
    if !has("changes")? {
        return Ok(None);
    }
    if has("fields")? {
        let given: Option<String> = conn
            .query_row("SELECT value FROM fields WHERE record = ?1 AND field = ?2 ORDER BY rowid LIMIT 1",
                       [WORK_RECORD, WORK_ID_FIELD], |r| r.get(0))
            .optional()?;
        if given.is_some() {
            return Ok(given);
        }
    }
    Ok(first_change(&conn)?.map(|(id, hlc)| format!("{id}@{hlc}")))
}

/// `identity`, kept for each file while it's unchanged (the same time and size), so that what
/// asks for every History's Work ID often (Device sync, putting Works in their places, the app's
/// Inclusions) reads each only when it changed. Shared by everything in this process. Only what
/// was read is kept: an error is returned, never taken for "no Work ID". A file that isn't there
/// has none.
pub fn identity_cached(db: &Path) -> Result<Option<String>> {
    use std::sync::Mutex;
    use std::time::SystemTime;
    type Known = HashMap<std::path::PathBuf, (Option<SystemTime>, u64, Option<String>)>;
    static KNOWN: Mutex<Option<Known>> = Mutex::new(None);
    let meta = match std::fs::metadata(db) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let stamp = (meta.modified().ok(), meta.len());
    {
        let known = KNOWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some((at, len, id)) = known.as_ref().and_then(|k| k.get(db)) {
            if at.is_some() && (*at, *len) == stamp {
                return Ok(id.clone());
            }
        }
    }
    let Some(id) = identity(db)? else {
        return Ok(None); // not kept: a Work just being made gets its ID any moment
    };
    let id = Some(id);
    let mut known = KNOWN.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let known = known.get_or_insert_with(HashMap::new);
    if known.len() > 10_000 {
        known.retain(|path, _| path.exists()); // forget files that are gone
    }
    known.insert(db.to_path_buf(), (stamp.0, stamp.1, id.clone()));
    Ok(id)
}

/// Did this History record writing a Text file with exactly `text`, on any Device?
/// Read-only. Used to recognise a Text file left behind when its Work was renamed.
pub fn wrote_text(db: &Path, text: &str) -> Result<bool> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX)?;
    let has_table: bool = conn.query_row(
        "SELECT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'text_files')", [], |r| r.get(0))?;
    if !has_table {
        return Ok(false); // from before Text files were recorded
    }
    Ok(conn.query_row("SELECT EXISTS (SELECT 1 FROM text_files WHERE hash = ?1)", [text_hash(text)], |r| r.get(0))?)
}

/// Keeps a Work's Text file in step: records an External edit if there is one, then writes the
/// current text (after `header`, see `write_text_file`). Returns the Changes the External edit
/// became (empty if there was none). A file written from Changes this History doesn't have yet
/// is left alone: it's newer. If the External edit's Changes couldn't be saved it's an error,
/// and the caller must throw `doc` away (it holds them).
pub fn sync_text_file(db: &Path, text_file: &Path, doc: &mut Doc, header: &str, now_ms: u64) -> Result<Vec<Change>> {
    sync_text_file_with(db, text_file, doc, header, &Inclusions::new(), now_ms)
}

/// `sync_text_file`, with the Work's Inclusions written out as `inclusions` says.
pub fn sync_text_file_with(db: &Path, text_file: &Path, doc: &mut Doc, header: &str, inclusions: &Inclusions, now_ms: u64) -> Result<Vec<Change>> {
    let read = if text_file.exists() { read_text_file(db, text_file, doc, now_ms)? } else { TextFileRead::Known };
    match read {
        TextFileRead::NotYet => Ok(Vec::new()),
        TextFileRead::Known => write_text_file_with(db, text_file, doc, header, inclusions, now_ms).map(|()| Vec::new()),
        TextFileRead::Imported(changes) => write_text_file_with(db, text_file, doc, header, inclusions, now_ms).map(|()| changes),
        TextFileRead::NotSaved { error, .. } => Err(error.into()),
    }
}

#[cfg(test)]
mod test {
    use super::*;

    /// A History with the Work ID `id` and `text`, saved at `path`.
    fn work_at(path: &Path, id: &str, text: &str) {
        let mut doc = Doc::new(DeviceId(1));
        let mut changes = vec![doc.set_field_local(WORK_RECORD, WORK_ID_FIELD, id, 1000)];
        changes.push(doc.insert_local(0, text, 2000));
        save(path, &changes, &doc).unwrap();
    }

    #[test]
    fn a_work_id_kept_from_before_is_never_another_works() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Rain.db");
        work_at(&path, "work-rain", "The rain had stopped.");
        assert_eq!(identity_cached(&path).unwrap().as_deref(), Some("work-rain"));
        // Another Work's History put in its place, as sync or Explorer would.
        let other = dir.path().join("Storm.db");
        work_at(&other, "work-storm", "Thunder.");
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(&other, &path).unwrap();
        assert_eq!(identity_cached(&path).unwrap().as_deref(), Some("work-storm"));
        // Gone: no Work ID.
        std::fs::remove_file(&path).unwrap();
        assert_eq!(identity_cached(&path).unwrap(), None);
    }

    #[test]
    fn read_new_reads_in_full_only_what_isnt_known() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Rain.db");
        let mut doc = Doc::new(DeviceId(1));
        let a = doc.insert_local(0, "The rain", 1000);
        let b = doc.insert_local(8, " had stopped.", 2000);
        let c = doc.delete_local(4, 4, 3000);
        let d = doc.set_field_local("work", "title", "Rain", 4000);
        save(&path, &[a.clone(), b.clone(), c.clone(), d.clone()], &doc).unwrap();

        let (all, new) = read_new(&path, |id| id == a.id || id == d.id).unwrap();
        let mut ids: Vec<ChangeId> = all.iter().map(|(id, _)| *id).collect();
        ids.sort();
        let mut expected = vec![a.id, b.id, c.id, d.id];
        expected.sort();
        assert_eq!(ids, expected);
        assert!(all.iter().any(|&(id, hlc)| id == c.id && hlc == c.hlc));
        assert_eq!(new, vec![b, c], "only the unknown ones, in Change order, with their deletions");
        assert!(read_new(&path, |_| true).unwrap().1.is_empty());
    }
    
    #[test]
    fn what_a_field_replaced_and_its_notice_round_trip() {
        use crate::change::PREAMBLE_RECORD;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("Rain.db");
        let mut doc = Doc::new(DeviceId(1));
        let a = doc.set_field_local(PREAMBLE_RECORD, "raw", "one", 1000);
        let b = doc.set_field_local(PREAMBLE_RECORD, "raw", "two", 2000);
        let dismiss = doc.dismiss_local(NoticeKey::ConcurrentField { later: b.id, earlier: a.id }, 3000);
        save(&path, &[a.clone(), b.clone(), dismiss.clone()], &doc).unwrap();
        let (changes, loaded) = load(&path, DeviceId(1)).unwrap();
        assert_eq!(changes, vec![a.clone(), b.clone(), dismiss]);
        assert!(matches!(&changes[1].kind, ChangeKind::SetField { replaces: Some(r), .. } if *r == a.id));
        assert_eq!(loaded.field(PREAMBLE_RECORD, "raw"), Some("two"));
    }

    #[test]
    fn test_migrate() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let version: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
        assert_eq!(version as i64, STORAGE_VERSION);
    }

    #[test]
    fn test_write_and_read_change() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut doc = Doc::new(DeviceId(1));
        let change = doc.insert_local(0, "Hello", 1000);
        write_change(&conn, &change, &doc).unwrap();
        let changes = read_changes(&conn).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0], change);
    }
    #[test]
    fn delete_with_two_ranges_round_trips() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let mut doc = Doc::new(DeviceId(1));
        let a = doc.insert_local(0, "cat", 1000);
        let b = doc.insert_local(1, "h", 2000);   // "chat"
        let c = doc.delete_local(1, 2, 3000);     // delete "ha": two ranges
        for change in [&a, &b, &c] {
            write_change(&conn, change, &doc).unwrap();
        }

        assert_eq!(read_changes(&conn).unwrap(), vec![a, b, c]);

        // The readable copy holds the deleted letters.
        let deleted: Vec<String> = conn
            .prepare("SELECT deleted_text FROM deletions ORDER BY rowid").unwrap()
            .query_map([], |r| r.get(0)).unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(deleted, vec!["h", "a"]);
    }
    #[test]
    fn save_load() {
        // tempfile::tempdir() then dir.path().join("test.db") then save then load and check equality.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("test.db");
        let mut doc = Doc::new(DeviceId(1));

        let a = doc.insert_local(0, "cat", 1000);
        let b = doc.insert_local(1, "h", 2000);   // "chat"
        let c = doc.delete_local(1, 2, 3000);     // delete "ha": two ranges

        let changes = vec![a, b, c];

        save(&path, &changes, &doc).unwrap();

        let (loaded_changes, loaded_doc) = load(&path, DeviceId(1)).unwrap();

        assert_eq!(loaded_changes, changes);
        assert_eq!(loaded_doc.text(), doc.text());
    }

    #[test]
    fn revert_with_dependents_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let mut doc = Doc::new(DeviceId(1));
        let rain = doc.insert_local(0, "The rain had stopped.", 1000);
        let del = doc.delete_local(13, 7, 2000);
        let eased = doc.insert_local(13, "eased", 3000);
        let revert = doc.revert_local(rain.id, true, 4000).unwrap();
        assert_eq!(doc.text(), "");

        let changes = vec![rain, del, eased, revert];
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();

        assert_eq!(loaded, changes);
        assert_eq!(loaded_doc.text(), "");
    }

    #[test]
    fn merge_two() {
        // Create two databases, each with some changes, then merge them and check that the merged database has all changes.
        let dir = tempfile::tempdir().unwrap();
        let path1 = dir.path().join("db1.db");
        let path2 = dir.path().join("db2.db");

        let mut doc1 = Doc::new(DeviceId(1));

        let a = doc1.insert_local(0, "cat", 1000);
        let b = doc1.insert_local(1, "h", 2000);   // "chat"
        save(&path1, &[a.clone(), b.clone()], &doc1).unwrap();

        let mut doc2 = Doc::new(DeviceId(2));
        let c = doc2.insert_local(0, "dog", 1000);
        save(&path2, &[c.clone()], &doc2).unwrap();

        merge(&path1, &path2).unwrap();

        let (merged_changes, merged_doc) = load(&path1, DeviceId(1)).unwrap();

        assert_eq!(merged_changes.len(), 3);
        assert!(merged_changes.contains(&a));
        assert!(merged_changes.contains(&b));
        assert!(merged_changes.contains(&c));
        assert_eq!(merged_doc.text(), "chatdog");
    }

    /// A Doc whose Device has a name and has typed and deleted something.
    fn named_history() -> (Doc, Vec<Change>) {
        let mut doc = Doc::new(DeviceId(1));
        let changes = vec![
            doc.set_device_name_local("Laptop", 1000),
            doc.insert_local(0, "The rain had stopped.", 2000),
            doc.delete_local(13, 7, 3000), // "stopped"
        ];
        (doc, changes)
    }

    #[test]
    fn sessions_and_fields_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let (doc, changes) = named_history();
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();
        assert_eq!(loaded, changes); // sessions included
        assert_eq!(loaded_doc.device_name(DeviceId(1)), Some("Laptop"));
    }

    #[test]
    fn the_history_view_reads_like_sentences() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let (doc, changes) = named_history();
        save(&path, &changes, &doc).unwrap();
        let conn = Connection::open(&path).unwrap();
        let rows: Vec<(String, String, String)> = conn
            .prepare("SELECT device, kind, text FROM history").unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap()
            .map(|r| r.unwrap())
            .collect();
        let laptop = |kind: &str, text: &str| ("Laptop".to_string(), kind.to_string(), text.to_string());
        assert_eq!(rows, vec![
            laptop("field", "device/00000001 name = Laptop"),
            laptop("insert", "The rain had stopped."),
            laptop("delete", "stopped"),
        ]);
    }

    #[test]
    fn milestones_round_trip_and_read_well() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let (mut doc, mut changes) = named_history();
        let draft = doc.make_milestone_local("Draft 2, sent to editor", 4000);
        changes.push(draft.clone());
        changes.push(doc.insert_local(0, "Later. ", 5000));
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();
        assert_eq!(loaded, changes);
        assert_eq!(loaded_doc.milestones()[0].name, "Draft 2, sent to editor");
        assert_eq!(loaded_doc.text_at_milestone(draft.id), "The rain had .");

        let conn = Connection::open(&path).unwrap();
        let text: String = conn.query_row("SELECT text FROM history WHERE kind = 'milestone'", [], |r| r.get(0)).unwrap();
        assert_eq!(text, "Draft 2, sent to editor");
    }

    #[test]
    fn a_work_comment_round_trips_with_no_pieces() {
        use crate::change::AUTHOR;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let (mut doc, mut changes) = named_history();
        let on_work = doc.work_comment_local(AUTHOR, "too short overall", 5000);
        changes.push(on_work.clone());
        changes.push(doc.reply_local(on_work.id, AUTHOR, "agreed", 6000));
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();
        assert!(loaded.contains(&on_work));
        let c = &loaded_doc.comments()[0];
        assert_eq!((c.id, c.on_work, c.body.as_str(), c.replies.len()), (on_work.id, true, "too short overall", 1));
    }

    #[test]
    fn comments_round_trip_read_well_and_merge() {
        use crate::change::{reviewer_record, AUTHOR};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let (mut doc, mut changes) = named_history();
        let anna = reviewer_record("7f3a");
        changes.push(doc.set_field_local(&anna, "name", "Anna", 4000));
        doc.move_local(0, 4, 13, 4500); // "rain had The ."
        // "had The ": in the tree, "rain " lies between the two, so it's two pieces.
        let comment = doc.comment_local(5, 8, &anna, "too abrupt?", 5000);
        let ChangeKind::Comment { pieces, .. } = &comment.kind else { panic!("a Comment") };
        assert_eq!(pieces.len(), 2);
        changes.push(comment.clone());
        changes.push(doc.reply_local(comment.id, AUTHOR, "agreed", 6000));
        changes.push(doc.resolve_comment_local(comment.id, true, 7000));
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();
        // (The Move wasn't saved, so the loaded text differs; the Comment's Change is what's compared.)
        assert!(loaded.contains(&comment));
        assert_eq!(loaded_doc.comments()[0].replies[0].body, "agreed");
        assert!(loaded_doc.comments()[0].resolved);

        let conn = Connection::open(&path).unwrap();
        let rows: Vec<String> = conn.prepare("SELECT text FROM history WHERE kind IN ('comment', 'reply')").unwrap()
            .query_map([], |r| r.get(0)).unwrap().map(|r| r.unwrap()).collect();
        assert_eq!(rows, ["Anna commented on \"had The \": too abrupt?", "Author replied: agreed"]);
        drop(conn);

        // A Conflict copy holding another Device's Reply merges in.
        let other_path = dir.path().join("work (conflict).db");
        let mut other = Doc::new(DeviceId(2));
        other.apply_all(&loaded);
        let reply = other.reply_local(comment.id, &anna, "thanks", 8000);
        save(&other_path, &[&loaded[..], &[reply.clone()]].concat(), &other).unwrap();
        merge(&path, &other_path).unwrap();
        let (_, merged) = load(&path, DeviceId(1)).unwrap();
        assert_eq!(merged.comments()[0].replies.len(), 2);
    }

    #[test]
    fn files_this_app_cant_safely_handle_are_refused_untouched() {
        let dir = tempfile::tempdir().unwrap();
        // Written by a newer version of the app.
        let newer = dir.path().join("newer.db");
        {
            let conn = Connection::open(&newer).unwrap();
            migrate(&conn).unwrap();
            conn.execute_batch(&format!("PRAGMA user_version = {}", STORAGE_VERSION + 1)).unwrap();
        }
        let err = load(&newer, DeviceId(1)).err().expect("refused");
        assert!(err.to_string().contains("newer version"), "{err}");
        // Some other database entirely.
        let foreign = dir.path().join("foreign.db");
        Connection::open(&foreign).unwrap().execute_batch("CREATE TABLE rows (x TEXT)").unwrap();
        let before = std::fs::read(&foreign).unwrap();
        assert!(load(&foreign, DeviceId(1)).err().expect("refused").to_string().contains("not a History"));
        assert_eq!(std::fs::read(&foreign).unwrap(), before);
        // A merge with a file that doesn't exist doesn't create one.
        let missing = dir.path().join("missing.db");
        assert!(merge(&newer, &missing).is_err());
        assert!(!missing.exists());
    }

    #[test]
    fn the_app_recognises_its_own_text_file() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        let typed = doc.insert_local(0, "The rain had stopped.\n", 1000);
        save(&db, &[typed], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 1500).unwrap();
        assert_eq!(text_of(&typ), "The rain had stopped.\n");
        assert!(sync_text_file(&db, &typ, &mut doc, "", 2000).unwrap().is_empty());
    }

    /// A Text file's text, without its marker line.
    fn text_of(path: &Path) -> String {
        crate::text_file::split_marker(&std::fs::read_to_string(path).unwrap()).0
    }

    #[test]
    fn another_devices_text_file_waits_for_its_history() {
        // The phone's Text file arrives before the phone's History does.
        let dir = tempfile::tempdir().unwrap();
        let (laptop_db, phone_db, typ) = (dir.path().join("laptop.db"), dir.path().join("phone.db"), dir.path().join("work.typ"));
        let mut laptop = Doc::new(DeviceId(1));
        let base = laptop.insert_local(0, "abc", 1000);
        save(&laptop_db, std::slice::from_ref(&base), &laptop).unwrap();
        let mut phone = Doc::new(DeviceId(2));
        phone.apply(&base);
        let theirs = phone.insert_local(3, "def", 2000);
        save(&phone_db, &[base, theirs.clone()], &phone).unwrap();
        write_text_file(&phone_db, &typ, &phone, "", 2500).unwrap();

        assert_eq!(read_text_file(&laptop_db, &typ, &mut laptop, 3000).unwrap(), TextFileRead::NotYet);
        assert!(sync_text_file(&laptop_db, &typ, &mut laptop, "", 3000).unwrap().is_empty());
        assert_eq!(text_of(&typ), "abcdef", "the newer file is left alone");
        assert_eq!(laptop.text(), "abc", "and nothing was recorded");

        // The History arrives: the file is recognised as the phone's.
        merge(&laptop_db, &phone_db).unwrap();
        laptop.apply(&theirs);
        assert_eq!(read_text_file(&laptop_db, &typ, &mut laptop, 4000).unwrap(), TextFileRead::Known);
    }

    #[test]
    fn an_edit_that_keeps_the_marker_is_compared_with_its_own_version() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        let first = doc.insert_local(0, "One.\n", 1000);
        save(&db, &[first], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 1500).unwrap(); // written from "One.\n"
        let second = doc.insert_local(5, "Two.\n", 2000);
        save(&db, std::slice::from_ref(&second), &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 2500).unwrap(); // and again from "One.\nTwo.\n"
        // vim edits the first of the two files written (say, a Conflict copy of it), marker and all.
        let old = crate::text_file::with_marker("One!\n", &[(DeviceId(1), 1)]);
        let copy = dir.path().join("work.sync-conflict-20261106-120000-ABCDEFG.typ");
        std::fs::write(&copy, old).unwrap();
        let TextFileRead::Imported(changes) = read_text_file(&db, &copy, &mut doc, 3000).unwrap() else { panic!("an External edit") };
        assert!(!changes.is_empty());
        assert_eq!(doc.text(), "One!\nTwo.\n", "the later line is kept: only the edit is taken in");
    }

    #[test]
    fn an_external_edit_is_recorded_saved_and_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        let typed = doc.insert_local(0, "The rain had stopped.\n", 1000);
        save(&db, &[typed.clone()], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 1500).unwrap();
        let more = doc.insert_local(22, "Gulls circled.\n", 2000); // the app goes on, unwritten
        save(&db, &[more], &doc).unwrap();

        std::fs::write(&typ, "The rain had eased.\n").unwrap(); // edited in vim
        let recorded = sync_text_file(&db, &typ, &mut doc, "", 3000).unwrap();
        assert!(!recorded.is_empty());
        assert_eq!(doc.text(), "The rain had eased.\nGulls circled.\n");
        assert_eq!(text_of(&typ), doc.text()); // rewritten with both
        let (_, reopened) = load(&db, DeviceId(1)).unwrap();
        assert_eq!(reopened.text(), doc.text());                         // and saved
        assert!(sync_text_file(&db, &typ, &mut doc, "", 4000).unwrap().is_empty()); // recognised now
    }

    #[test]
    fn paragraphs_at_every_line_ending_are_blank_lines_in_the_text_file() {
        use crate::paragraphs::{AT_LINE, FIELD};
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        let set = doc.set_field_local(crate::change::PREAMBLE_RECORD, FIELD, AT_LINE, 900);
        let typed = doc.insert_local(0, "The rain had stopped.\nGulls circled.\n", 1000);
        save(&db, &[set, typed], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 1500).unwrap();
        assert_eq!(text_of(&typ), "The rain had stopped.\n\nGulls circled.\n\n", "so it compiles anywhere as the app shows it");

        // Edited in vim: a word changed, and a line added with a single line ending.
        std::fs::write(&typ, "The rain had eased.\n\nGulls circled.\nThe sea was grey.\n").unwrap();
        sync_text_file(&db, &typ, &mut doc, "", 3000).unwrap();
        assert_eq!(doc.text(), "The rain had eased.\nGulls circled.\nThe sea was grey.\n");
        assert_eq!(text_of(&typ), "The rain had eased.\n\nGulls circled.\n\nThe sea was grey.\n\n");
    }

    #[test]
    fn a_text_file_written_on_another_device_is_recognised_after_a_merge() {
        let dir = tempfile::tempdir().unwrap();
        let (laptop_db, phone_db) = (dir.path().join("laptop.db"), dir.path().join("phone.db"));
        let copy = dir.path().join("work.sync-conflict.typ");
        let mut laptop = Doc::new(DeviceId(1));
        let mut phone = Doc::new(DeviceId(2));
        let base = laptop.insert_local(0, "abc", 1000);
        phone.apply(&base);
        let theirs = phone.insert_local(3, "def", 2000);
        save(&laptop_db, &[base.clone()], &laptop).unwrap();
        save(&phone_db, &[base, theirs], &phone).unwrap();
        write_text_file(&phone_db, &copy, &phone, "", 2500).unwrap(); // the phone's Text file, as a Conflict copy
        merge(&laptop_db, &phone_db).unwrap();
        let (_, mut laptop) = load(&laptop_db, DeviceId(1)).unwrap();
        assert!(import_text_file(&laptop_db, &copy, &mut laptop, 3000).unwrap().is_empty());
    }

    #[test]
    fn merge_refuses_the_same_id_with_different_content() {
        // Two Devices that wrongly share Device ID 1 both make Change 00000001:1.
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a.db"), dir.path().join("b.db"));
        let mut laptop = Doc::new(DeviceId(1));
        let mut clone = Doc::new(DeviceId(1));
        let mine = laptop.insert_local(0, "mine", 1000);
        let theirs = clone.insert_local(0, "theirs", 1000);
        save(&a, &[mine.clone()], &laptop).unwrap();
        save(&b, &[theirs], &clone).unwrap();

        let err = merge(&a, &b).unwrap_err();
        let err = err.downcast_ref::<SameIdDifferentContent>().expect("the specific error");
        assert_eq!(err.ids, vec!["00000001:1".to_string()]);
        // Nothing was copied: the main file is exactly as it was.
        let (kept, doc) = load(&a, DeviceId(1)).unwrap();
        assert_eq!(kept, vec![mine]);
        assert_eq!(doc.text(), "mine");
    }

    #[test]
    fn merge_accepts_shared_changes_and_is_harmless_twice() {
        // Both files hold the same "abcdef"; each adds its own Change; merging twice changes nothing more.
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a.db"), dir.path().join("b.db"));
        let mut laptop = Doc::new(DeviceId(1));
        let mut phone = Doc::new(DeviceId(2));
        let base = laptop.insert_local(0, "abcdef", 1000);
        phone.apply(&base);
        let x = laptop.insert_local(6, "X", 2000);
        let y = phone.delete_local(0, 1, 2000);
        save(&a, &[base.clone(), x], &laptop).unwrap();
        save(&b, &[base, y], &phone).unwrap();
        merge(&a, &b).unwrap();
        merge(&a, &b).unwrap();
        let (all, doc) = load(&a, DeviceId(1)).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(doc.text(), "bcdefX");
    }

    #[test]
    fn dismissals_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let mut laptop = Doc::new(DeviceId(1));
        let mut phone = Doc::new(DeviceId(2));
        let base = laptop.insert_local(0, "abcdef", 1000);
        phone.apply(&base);
        let a = laptop.move_local(1, 3, 6, 2000);      // overlapping Moves, made offline
        let b = phone.move_local(2, 3, 0, 2000);
        laptop.apply(&b);
        let key = laptop.merge_notices()[0].key;
        let dismiss = laptop.dismiss_local(key, 3000);

        let changes = vec![base, a, b, dismiss];
        save(&path, &changes, &laptop).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();
        assert_eq!(loaded, changes);
        assert!(loaded_doc.merge_notices().is_empty());   // still dismissed after loading
    }

    #[test]
    fn moves_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("work.db");
        let mut doc = Doc::new(DeviceId(1));
        let a = doc.insert_local(0, "abcdef", 1000);
        let b = doc.move_local(2, 2, 6, 2000);    // "abefcd"
        let c = doc.insert_local(6, "X", 3000);   // "abefcdX"
        let d = doc.move_local(4, 3, 0, 4000);    // "cdX" to the start: two pieces
        assert_eq!(doc.text(), "cdXabef");

        let changes = vec![a, b, c, d];
        save(&path, &changes, &doc).unwrap();
        let (loaded, loaded_doc) = load(&path, DeviceId(1)).unwrap();

        assert_eq!(loaded, changes);              // every field, including pieces and seen
        assert_eq!(loaded_doc.text(), "cdXabef");

        // The readable copies hold the moved text.
        let conn = Connection::open(&path).unwrap();
        let moved: Vec<String> = conn
            .prepare("SELECT moved_text FROM move_pieces ORDER BY change, piece").unwrap()
            .query_map([], |r| r.get(0)).unwrap()
            .map(|r| r.unwrap())
            .collect();
        assert_eq!(moved, vec!["cd", "cd", "X"]);
    }

    #[test]
    fn probing_tells_a_history_from_other_files_without_changing_them() {
        let dir = tempfile::tempdir().unwrap();
        let history = dir.path().join("work.db");
        let mut doc = Doc::new(DeviceId(1));
        save(&history, &[doc.insert_local(0, "abc", 1000)], &doc).unwrap();
        assert_eq!(probe(&history), Probe::History);

        let newer = dir.path().join("newer.db");
        save(&newer, &[], &Doc::new(DeviceId(1))).unwrap();
        Connection::open(&newer).unwrap().execute_batch(&format!("PRAGMA user_version = {}", STORAGE_VERSION + 1)).unwrap();
        assert_eq!(probe(&newer), Probe::NewerHistory(STORAGE_VERSION + 1));

        // Some other program's database, even one that sets a version of its own.
        let foreign = dir.path().join("foreign.db");
        Connection::open(&foreign).unwrap().execute_batch("CREATE TABLE rows (x TEXT); PRAGMA user_version = 3;").unwrap();
        let before = std::fs::read(&foreign).unwrap();
        assert_eq!(probe(&foreign), Probe::NotHistory);
        assert_eq!(std::fs::read(&foreign).unwrap(), before, "left exactly as it was");

        let empty = dir.path().join("empty.db");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(probe(&empty), Probe::NotHistory);

        let garbage = dir.path().join("garbage.db");
        std::fs::write(&garbage, b"this is not a database at all, just some text that is long enough").unwrap();
        assert!(matches!(probe(&garbage), Probe::Unreadable(_)));

        let missing = dir.path().join("missing.db");
        assert!(matches!(probe(&missing), Probe::Unreadable(_)));
        assert!(!missing.exists(), "probing never creates a file");
    }

    #[test]
    fn a_different_change_under_an_id_already_saved_is_refused() {
        // Two copies of one History, each going on from Change 1 on its own (as when a file
        // is copied and both copies are edited), then one saving into the other's file.
        let dir = tempfile::tempdir().unwrap();
        let (db, copy) = (dir.path().join("work.db"), dir.path().join("copy.db"));
        let mut a = Doc::new(DeviceId(1));
        let first = a.insert_local(0, "abc", 1000);
        save(&db, std::slice::from_ref(&first), &a).unwrap();
        std::fs::copy(&db, &copy).unwrap();
        let mut b = Doc::new(DeviceId(1));
        b.apply(&first);
        let a2 = a.insert_local(3, "A", 2000);
        let b2 = b.insert_local(0, "B", 3000); // the same ID, 00000001:2, for something else
        save(&db, std::slice::from_ref(&a2), &a).unwrap();
        save(&copy, std::slice::from_ref(&b2), &b).unwrap();
        let refused = save(&db, std::slice::from_ref(&b2), &b).unwrap_err();
        assert!(refused.to_string().contains("same ID"), "{refused}");
        assert_eq!(load(&db, DeviceId(1)).unwrap().1.text(), "abcA", "nothing was written");
        assert!(save(&db, &[a2.clone()], &a).is_ok(), "saving the same Change again is fine");
        assert!(agrees_with(&db, &[first, a2]).unwrap());
        assert!(!agrees_with(&db, &[b2]).unwrap());
    }

    #[test]
    fn a_work_is_known_by_the_id_it_was_given() {
        let dir = tempfile::tempdir().unwrap();
        let (db, older) = (dir.path().join("work.db"), dir.path().join("older.db"));
        let mut doc = Doc::new(DeviceId(1));
        save(&db, &[], &doc).unwrap();
        assert_eq!(identity(&db).unwrap(), None);
        let given = doc.set_field_local(WORK_RECORD, WORK_ID_FIELD, "3f1c9a", 1000);
        save(&db, &[given, doc.insert_local(0, "abc", 2000)], &doc).unwrap();
        assert_eq!(identity(&db).unwrap().as_deref(), Some("3f1c9a"));
        // From before Works had an ID: its first Change, with that Change's time. Two Works a
        // Device made both start with Change 00000001:1, so the time is what tells them apart.
        let mut other = Doc::new(DeviceId(1));
        let first = other.insert_local(0, "xyz", 5000);
        save(&older, std::slice::from_ref(&first), &other).unwrap();
        assert_eq!(identity(&older).unwrap(), Some(format!("{}@5000", first.id)));
        assert_eq!(first.id, ChangeId { device: DeviceId(1), counter: 1 });
    }

    #[test]
    fn a_history_knows_the_text_files_it_wrote() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        save(&db, &[doc.insert_local(0, "Once upon a time", 1000)], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 2000).unwrap();
        let written = std::fs::read_to_string(&typ).unwrap(); // as a Text file found in the Vault
        assert!(wrote_text(&db, &written).unwrap());
        assert!(!wrote_text(&db, &written.replace("time", "time, edited")).unwrap());
    }

    #[test]
    fn an_unchanged_text_file_is_not_rewritten() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        save(&db, &[doc.insert_local(0, "abc", 1000)], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 2000).unwrap();
        let written = std::fs::metadata(&typ).unwrap().modified().unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        write_text_file(&db, &typ, &doc, "", 3000).unwrap();
        assert_eq!(std::fs::metadata(&typ).unwrap().modified().unwrap(), written);
    }

    /// Makes a file write-protected (or not again), so writing to it fails.
    fn write_protect(path: &Path, protected: bool) {
        let mut permissions = std::fs::metadata(path).unwrap().permissions();
        permissions.set_readonly(protected);
        std::fs::set_permissions(path, permissions).unwrap();
    }

    #[test]
    fn an_external_edit_whose_save_fails_stays_in_the_doc_to_be_saved_again() {
        let dir = tempfile::tempdir().unwrap();
        let (db, typ) = (dir.path().join("work.db"), dir.path().join("work.typ"));
        let mut doc = Doc::new(DeviceId(1));
        let first = doc.insert_local(0, "The rain had stopped.", 1000);
        save(&db, &[first], &doc).unwrap();
        write_text_file(&db, &typ, &doc, "", 1500).unwrap();
        let (text, version) = crate::text_file::split_marker(&std::fs::read_to_string(&typ).unwrap());
        std::fs::write(&typ, crate::text_file::with_marker(&text.replace("stopped", "eased"), &version.unwrap())).unwrap();

        write_protect(&db, true); // locked by the sync tool, say
        let read = read_text_file(&db, &typ, &mut doc, 2000);
        write_protect(&db, false);
        let Ok(TextFileRead::NotSaved { changes, .. }) = read else { panic!("the save fails: {read:?}") };
        assert_eq!(doc.text(), "The rain had eased.", "the edit is in the Doc");
        assert_eq!(load(&db, DeviceId(1)).unwrap().1.text(), "The rain had stopped.", "but not in the file");
        // Typing on builds on the imported text. Saved after it, the History opens.
        let typed = doc.insert_local(doc.len(), " Gulls circled.", 3000);
        let mut unsaved = changes;
        unsaved.push(typed);
        save(&db, &unsaved, &doc).unwrap();
        assert_eq!(load(&db, DeviceId(1)).unwrap().1.text(), "The rain had eased. Gulls circled.");
        // The callers that only take saved Changes say it failed.
        let mut other = load(&db, DeviceId(1)).unwrap().1;
        std::fs::write(&typ, "Something else entirely.").unwrap();
        write_protect(&db, true);
        let failed = import_text_file(&db, &typ, &mut other, 4000).is_err();
        write_protect(&db, false);
        assert!(failed);
    }

    #[test]
    fn a_history_from_every_older_storage_version_opens_and_merges() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("main.db");
        let mut laptop = Doc::new(DeviceId(1));
        let base = laptop.insert_local(0, "Rain.", 1000);
        save(&main, &[base], &laptop).unwrap();
        for version in 1..STORAGE_VERSION {
            // A file as an app of that storage version left it, with one Change in it (written
            // with only the columns the first version had, which every later one still has).
            let old = dir.path().join(format!("v{version}.db"));
            {
                let conn = Connection::open(&old).unwrap();
                migrate_to(&conn, version).unwrap();
                let id = ChangeId { device: DeviceId(2), counter: version as u32 };
                conn.execute(
                    "INSERT INTO changes (id, device, counter, hlc, time, kind)
                     VALUES (?1, ?2, ?3, ?4, datetime(?4 / 1000, 'unixepoch'), 'insert')",
                    params![id.to_string(), id.device.to_string(), id.counter, 2000 + version]).unwrap();
                conn.execute(
                    "INSERT INTO insertions (change, text, parent, side, right_origin) VALUES (?1, ?2, NULL, 'R', NULL)",
                    params![id.to_string(), format!("v{version}")]).unwrap();
            }
            assert_eq!(probe(&old), Probe::History, "storage version {version}");
            // Merged as a Conflict copy: brought up to date in a temporary copy, never in place.
            let before = std::fs::read(&old).unwrap();
            merge(&main, &old).unwrap();
            assert_eq!(std::fs::read(&old).unwrap(), before, "storage version {version}: the copy is untouched");
            // Opened: brought up to date in place.
            assert_eq!(load(&old, DeviceId(1)).unwrap().1.text(), format!("v{version}"));
            let now: i64 = Connection::open(&old).unwrap().query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
            assert_eq!(now, STORAGE_VERSION);
        }
        let text = load(&main, DeviceId(1)).unwrap().1.text();
        for version in 1..STORAGE_VERSION {
            assert!(text.contains(&format!("v{version}")), "storage version {version} merged: {text}");
        }
    }

    #[test]
    fn a_refused_merge_leaves_an_older_copy_exactly_as_it_was() {
        // Two Devices that wrongly share Device ID 1; the copy comes from an older app.
        let dir = tempfile::tempdir().unwrap();
        let (a, b) = (dir.path().join("a.db"), dir.path().join("b.db"));
        let mut laptop = Doc::new(DeviceId(1));
        let mut clone = Doc::new(DeviceId(1));
        save(&a, &[laptop.insert_local(0, "mine", 1000)], &laptop).unwrap();
        save(&b, &[clone.insert_local(0, "theirs", 1000)], &clone).unwrap();
        // Storage version 9: before Comments.
        Connection::open(&b).unwrap().execute_batch(
            "DROP TABLE comments; DROP TABLE comment_pieces; DROP TABLE replies; DROP TABLE pictures; PRAGMA user_version = 9;").unwrap();
        let before = std::fs::read(&b).unwrap();

        let err = merge(&a, &b).unwrap_err();
        assert!(err.downcast_ref::<SameIdDifferentContent>().is_some(), "{err}");
        assert_eq!(std::fs::read(&b).unwrap(), before, "kept as the sync tool wrote it");
    }
}
