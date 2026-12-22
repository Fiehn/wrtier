//! Where each Work is, kept in `vault.db` by its Work ID (ADR 0028): its Folder and name, and
//! separately whether it's in the trash. Each is its own field, so a Work renamed on one Device
//! and trashed on another both happen; two Devices giving it different names, the later wins.

use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};

use crate::change::Change;
use crate::doc::Doc;
use crate::ids::{DeviceId, Hlc};
use crate::storage;
use crate::sync::{Result, SYNC_FILE, VAULT_FILE};
use rusqlite::{params, Connection};

/// The Vault's trash folder: a Work in the trash is kept at its place under it.
pub const TRASH: &str = ".trash";
/// Folders at the top of the Vault that hold something other than Works: never Folders.
pub const NOT_FOLDERS: &[&str] = &["styles", "themes", "fonts", "dictionaries"];

/// The records holding Works' places: "place/<Work ID>".
const RECORD: &str = "place/";
const FOLDER: &str = "folder";
const NAME: &str = "name";
const TRASHED: &str = "trashed";

/// Where a Work is.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    /// Its Folder's path from the Vault's folder ("Short stories/Old"), or "" at the top.
    pub folder: String,
    pub name: String,
    pub trashed: bool,
}

fn record(work: &str) -> String {
    format!("{RECORD}{work}")
}

/// When a record's place was last set: the latest of its `fields` (`vault.db` has no Reverts,
/// so the latest value of each is the one in effect).
fn set_at(doc: &Doc, record: &str, fields: &[&str]) -> Option<(Hlc, DeviceId)> {
    fields.iter()
        .filter_map(|name| doc.field_history(record, name).last().map(|&(id, hlc, _)| (hlc, id.device)))
        .max()
}

/// The first of `name`, `name (2)`, `name (3)`… that `take` accepts (it isn't taken yet).
fn first_free(name: &str, mut take: impl FnMut(&str) -> bool) -> String {
    for n in 1.. {
        let candidate = if n == 1 { name.to_string() } else { format!("{name} ({n})") };
        if take(&candidate) {
            return candidate;
        }
    }
    unreachable!("some number is free")
}

/// Records that the Work `work` (its Work ID) is at `place`: a Change for each of its Folder,
/// name and trash that's different from where it is now (as `places` has it), none if it's
/// there already. So a Work's place with one thing changed records just that: a free name it
/// was given ("Rain (2)") isn't recorded as one the Author gave it, and another Device's change
/// to the rest stands. Folders on its path that aren't recorded yet are.
pub fn set_place_local(doc: &mut Doc, work: &str, place: &Place, now_ms: u64) -> Vec<Change> {
    let now = places(doc).remove(work);
    let differs = |same: fn(&Place, &Place) -> bool| now.as_ref().is_none_or(|now| !same(now, place));
    let mut changes = Vec::new();
    let mut set = Vec::new();
    if differs(|a, b| a.folder == b.folder) {
        set.push((FOLDER, folder_id_local(doc, &place.folder, now_ms, &mut changes)));
    }
    if differs(|a, b| a.name == b.name) {
        set.push((NAME, place.name.clone()));
    }
    if differs(|a, b| a.trashed == b.trashed) {
        set.push((TRASHED, if place.trashed { "on" } else { "off" }.to_string()));
    }
    let record = record(work);
    for (field, value) in set {
        if doc.field(&record, field) != Some(value.as_str()) {
            changes.push(doc.set_field_local(&record, field, &value, now_ms));
        }
    }
    changes
}

/// Every Work's place, by Work ID. Two Works never share one: where they'd want the same (with
/// capitals or without, since not every Device's files tell them apart), the Work whose place
/// was set later gets the first free name, "Rain (2)". Every Device works out the same.
pub fn places(doc: &Doc) -> BTreeMap<String, Place> {
    let folders = Folders::of(doc);
    let mut wanted = Vec::new();
    for record in doc.records(RECORD) {
        let work = record[RECORD.len()..].to_string();
        let field = |name| doc.field(&record, name).unwrap_or_default().to_string();
        let folder = folders.path(&field(FOLDER));
        let place = Place { folder, name: field(NAME), trashed: field(TRASHED) == "on" };
        wanted.push((set_at(doc, &record, &[FOLDER, NAME, TRASHED]), work, place));
    }
    wanted.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut taken = HashSet::new();
    let mut places = BTreeMap::new();
    for (_, work, mut place) in wanted {
        place.name = first_free(&place.name, |name| taken.insert((place.trashed, place.folder.to_lowercase(), name.to_lowercase())));
        places.insert(work, place);
    }
    places
}

// ---- Folders: "folder/<Folder ID>", with its name and its parent Folder's ID ("" at the top) ----

const FOLDER_RECORD: &str = "folder/";
const PARENT: &str = "parent";

/// The Vault's Folders as `vault.db` has them, with every Folder's path worked out.
struct Folders {
    /// Each Folder's path, by Folder ID.
    paths: BTreeMap<String, String>,
    /// The Folders put in the trash (each stays a Folder while something in it isn't).
    trashed: HashSet<String>,
}

impl Folders {
    fn of(doc: &Doc) -> Folders {
        // Each Folder's parent and name as recorded, and when they were set.
        let mut recorded: BTreeMap<String, (String, String, Option<(Hlc, DeviceId)>)> = BTreeMap::new();
        let mut trashed = HashSet::new();
        for record in doc.records(FOLDER_RECORD) {
            let id = record[FOLDER_RECORD.len()..].to_string();
            let field = |name| doc.field(&record, name).unwrap_or_default().to_string();
            if field(TRASHED) == "on" {
                trashed.insert(id.clone());
            }
            recorded.insert(id, (field(PARENT), field(NAME), set_at(doc, &record, &[PARENT, NAME])));
        }
        // A parent that isn't a Folder (yet) is the top; and where Folders were moved into
        // each other on two Devices, the one moved last goes to the top instead.
        let mut parents: BTreeMap<String, String> = recorded.iter()
            .map(|(id, (parent, _, _))| (id.clone(), if recorded.contains_key(parent) { parent.clone() } else { String::new() }))
            .collect();
        for id in recorded.keys() {
            let mut seen = Vec::new();
            let mut at = id.clone();
            while !at.is_empty() && !seen.contains(&at) {
                seen.push(at.clone());
                at = parents[&at].clone();
            }
            if !at.is_empty() {
                let cycle = &seen[seen.iter().position(|s| *s == at).expect("it was seen")..];
                let moved = |id: &String| doc.field_history(&format!("{FOLDER_RECORD}{id}"), PARENT).last().map(|&(c, h, _)| (h, c.device));
                let last = cycle.iter().max_by_key(|id| (moved(id), (*id).clone())).expect("not empty");
                parents.insert(last.clone(), String::new());
            }
        }
        // Names: where two Folders in one Folder want the same, the later gets a free one.
        let mut order: Vec<&String> = recorded.keys().collect();
        order.sort_by_key(|id| (recorded[*id].2, (*id).clone()));
        let mut taken = HashSet::new();
        let names: BTreeMap<&String, String> = order.into_iter()
            .map(|id| (id, first_free(&recorded[id].1, |name| taken.insert((parents[id].clone(), name.to_lowercase())))))
            .collect();
        let mut paths = BTreeMap::new();
        for id in recorded.keys() {
            let mut parts = vec![names[id].clone()];
            let mut at = &parents[id];
            while !at.is_empty() {
                parts.push(names[at].clone());
                at = &parents[at];
            }
            parts.reverse();
            paths.insert(id.clone(), parts.join("/"));
        }
        Folders { paths, trashed }
    }

    /// A Folder's path ("" for the top, or a Folder that isn't recorded).
    fn path(&self, id: &str) -> String {
        self.paths.get(id).cloned().unwrap_or_default()
    }

    /// The Folder at `path` (with capitals or without), if there is one.
    fn at(&self, path: &str) -> Option<String> {
        self.paths.iter().find(|(_, p)| p.to_lowercase() == path.to_lowercase()).map(|(id, _)| id.clone())
    }
}

/// The ID of the Folder at `path` ("" for the top), recording it and any Folder above it that
/// isn't recorded yet. A new Folder's ID comes from its parent's and its name, so two Devices
/// recording the same Folder without seeing each other's give it the same ID, and it stays one
/// Folder; unless a Folder had that ID already (it was renamed since): then a new one.
fn folder_id_local(doc: &mut Doc, path: &str, now_ms: u64, changes: &mut Vec<Change>) -> String {
    let mut id = String::new();
    let mut so_far = String::new();
    for name in path.split('/').filter(|n| !n.is_empty()) {
        so_far = if so_far.is_empty() { name.to_string() } else { format!("{so_far}/{name}") };
        if let Some(found) = Folders::of(doc).at(&so_far) {
            let record = format!("{FOLDER_RECORD}{found}");
            if doc.field(&record, TRASHED) == Some("on") {
                changes.push(doc.set_field_local(&record, TRASHED, "off", now_ms));
            }
            id = found;
            continue;
        }
        let mut new = folder_id(&format!("{id}/{}", name.to_lowercase()));
        if !doc.records_ever(&format!("{FOLDER_RECORD}{new}")).is_empty() {
            let mut bytes = [0u8; 16];
            getrandom::fill(&mut bytes).expect("the system gives random bytes");
            new = folder_id(&format!("{bytes:?}"));
        }
        let record = format!("{FOLDER_RECORD}{new}");
        changes.push(doc.set_field_local(&record, PARENT, &id, now_ms));
        changes.push(doc.set_field_local(&record, NAME, name, now_ms));
        id = new;
    }
    id
}

/// A Folder ID made from `seed`.
fn folder_id(seed: &str) -> String {
    use sha2::{Digest, Sha256};
    Sha256::digest(seed.as_bytes()).iter().take(12).map(|b| format!("{b:02x}")).collect()
}

/// Renames or moves the Folder at `from` to `to`, with everything in it: one Change to its
/// record (two if it moved to another Folder), so what's put in it elsewhere meanwhile follows.
/// Folders on the way to `to` that aren't recorded yet are. Nothing if there's no Folder at `from`.
pub fn rename_folder_local(doc: &mut Doc, from: &str, to: &str, now_ms: u64) -> Vec<Change> {
    let Some(id) = Folders::of(doc).at(from) else { return Vec::new() };
    let mut changes = Vec::new();
    let (parent_path, name) = to.rsplit_once('/').unwrap_or(("", to));
    let parent = folder_id_local(doc, parent_path, now_ms, &mut changes);
    let record = format!("{FOLDER_RECORD}{id}");
    for (field, value) in [(PARENT, parent.as_str()), (NAME, name)] {
        if doc.field(&record, field) != Some(value) {
            changes.push(doc.set_field_local(&record, field, value, now_ms));
        }
    }
    changes
}

/// Records a Folder at `path`, and any Folder above it, that isn't recorded yet: an empty Folder
/// is a Folder too, on every Device.
pub fn make_folder_local(doc: &mut Doc, path: &str, now_ms: u64) -> Vec<Change> {
    let mut changes = Vec::new();
    folder_id_local(doc, path, now_ms, &mut changes);
    changes
}

/// Puts the Folder at `path` in the trash, with everything in it (nothing if there's none).
pub fn trash_folder_local(doc: &mut Doc, path: &str, now_ms: u64) -> Vec<Change> {
    let folders = Folders::of(doc);
    let mut changes = Vec::new();
    let inside = |p: &str| p.to_lowercase() == path.to_lowercase() || p.to_lowercase().starts_with(&format!("{}/", path.to_lowercase()));
    for (id, at) in &folders.paths {
        let record = format!("{FOLDER_RECORD}{id}");
        if inside(at) && doc.field(&record, TRASHED) != Some("on") {
            changes.push(doc.set_field_local(&record, TRASHED, "on", now_ms));
        }
    }
    for (work, place) in places(doc) {
        if !place.trashed && inside(&place.folder) {
            changes.push(doc.set_field_local(&record(&work), TRASHED, "on", now_ms));
        }
    }
    changes
}

/// The ID of the Folder at `path` (with capitals or without), in the trash or not.
pub fn folder_of(doc: &Doc, path: &str) -> Option<String> {
    Folders::of(doc).at(path)
}

/// Where the Folder `id` is, if it's recorded.
pub fn folder_path(doc: &Doc, id: &str) -> Option<String> {
    Folders::of(doc).paths.get(id).cloned()
}

/// Every Folder's path, sorted: those not in the trash, and those in it that still hold
/// something that isn't (a Work restored into one, or made in it on another Device).
pub fn folders(doc: &Doc) -> Vec<String> {
    let folders = Folders::of(doc);
    let live: Vec<String> = places(doc).into_values().filter(|p| !p.trashed && !p.folder.is_empty()).map(|p| p.folder.to_lowercase()).collect();
    let mut paths: Vec<String> = folders.paths.iter()
        .filter(|(id, path)| {
            let inside = format!("{}/", path.to_lowercase());
            !folders.trashed.contains(*id)
                || live.iter().any(|f| *f == path.to_lowercase() || f.starts_with(&inside))
                || folders.paths.iter().any(|(other, p)| !folders.trashed.contains(other) && p.to_lowercase().starts_with(&inside))
        })
        .map(|(_, path)| path.clone())
        .collect();
    paths.sort();
    paths
}

impl Place {
    /// Where its History is, from the Vault's folder and without `.db`: "Short stories/Rain",
    /// or under `.trash/` while it's in the trash.
    pub fn path(&self) -> String {
        let mut path = if self.trashed { format!("{TRASH}/") } else { String::new() };
        if !self.folder.is_empty() {
            path.push_str(&self.folder);
            path.push('/');
        }
        path.push_str(&self.name);
        path
    }

    /// The place of a History at `path` (see `path`).
    fn at(path: &str) -> Place {
        let (trashed, path) = match path.strip_prefix(TRASH).and_then(|p| p.strip_prefix('/')) {
            Some(inside) => (true, inside),
            None => (false, path),
        };
        let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
        Place { folder: folder.into(), name: name.into(), trashed }
    }
}

/// Brings a Vault folder's files and `vault.db` into line, by the place this Vault folder last
/// had each Work and Folder at (kept in its sync file, which never syncs).
///
/// Folders first:
/// - a Folder renamed or moved in `vault.db` has its folder renamed here, with all in it;
/// - a folder no Folder was ever at here is recorded as a new Folder (made outside the app);
/// - a Folder whose folder was here and is gone was renamed or deleted outside the app: it goes
///   in the trash (what was in it is recorded wherever it went);
/// - a Folder that was never here gets its folder.
///
/// Then Works:
/// - a Work with no place yet gets the one its files are at;
/// - a Work whose files moved since is recorded at their place (moved outside the app);
/// - every other Work's files move to the place `vault.db` gives it.
///
/// Last, the folder of a Folder in the trash goes once it's empty.
pub fn reconcile(root: &Path, device: DeviceId, now_ms: u64) -> Result<()> {
    let file = root.join(VAULT_FILE);
    let mut doc = if file.exists() { storage::load(&file, device).map_err(|e| e.to_string())?.1 } else { Doc::new(device) };
    let conn = Connection::open(root.join(SYNC_FILE))?;
    conn.execute_batch("
        CREATE TABLE IF NOT EXISTS places (work TEXT PRIMARY KEY, path TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS folders (folder TEXT PRIMARY KEY, path TEXT NOT NULL);
    ")?;
    let read = |table: &str, key: &str| -> Result<BTreeMap<String, String>> {
        let mut stmt = conn.prepare(&format!("SELECT {key}, path FROM {table}"))?;
        let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    };
    let mut agreed = read("places", "work")?;
    let mut agreed_folders = read("folders", "folder")?;
    let mut changes = Vec::new();

    // Folders renamed or moved in `vault.db`: their folders here follow, the outermost first.
    let paths = Folders::of(&doc).paths;
    let mut renamed: Vec<(String, String)> = agreed_folders.iter()
        .filter_map(|(id, was)| Some((was.clone(), paths.get(id)?.clone())))
        .filter(|(was, is)| was != is)
        .collect();
    renamed.sort_by_key(|(was, _)| was.matches('/').count());
    for i in 0..renamed.len() {
        let (was, is) = renamed[i].clone();
        if !rename_dir(root, &was, &is)? {
            continue;
        }
        // What was inside has moved with it (all but what was in the way).
        let moved = |path: &mut String, there: &dyn Fn(&str) -> bool| {
            if let Some(rest) = path.strip_prefix(&format!("{was}/")) {
                let new = format!("{is}/{rest}");
                if there(&new) {
                    *path = new;
                }
            }
        };
        let dir_there = |p: &str| folder_under(root, p).is_dir();
        let work_there = |p: &str| work_files(root, p)[0].is_file();
        renamed.iter_mut().skip(i + 1).for_each(|(later, _)| moved(later, &dir_there));
        agreed_folders.values_mut().for_each(|path| if *path == was { *path = is.clone() } else { moved(path, &dir_there) });
        agreed.values_mut().for_each(|path| moved(path, &work_there));
    }

    // Folders here against Folders recorded.
    let dirs = dirs(root)?;
    let recorded_folders = Folders::of(&doc);
    let lower: HashSet<String> = dirs.iter().map(|d| d.to_lowercase()).collect();
    let known: HashSet<String> = recorded_folders.paths.values().chain(agreed_folders.values()).map(|p| p.to_lowercase()).collect();
    for dir in &dirs {
        if !known.contains(&dir.to_lowercase()) {
            changes.extend(make_folder_local(&mut doc, dir, now_ms));
        }
    }
    for (id, path) in &recorded_folders.paths {
        let here = lower.contains(&path.to_lowercase());
        let record = format!("{FOLDER_RECORD}{id}");
        if !here && agreed_folders.contains_key(id) && doc.field(&record, TRASHED) != Some("on") {
            changes.push(doc.set_field_local(&record, TRASHED, "on", now_ms));
        }
    }

    // Works.
    let found = histories(root)?;
    let recorded = places(&doc);
    for (work, path) in &found {
        let place = match (recorded.get(work), agreed.get(work)) {
            (None, _) => Place::at(path),
            // Moved since: what changed is recorded (a new name, Folder, or the trash), on top
            // of what's recorded, which may hold another Device's change to the rest.
            (Some(now), Some(was)) if was != path => {
                let (was, is) = (Place::at(was), Place::at(path));
                Place {
                    folder: if is.folder != was.folder { is.folder } else { now.folder.clone() },
                    name: if is.name != was.name { is.name } else { now.name.clone() },
                    trashed: if is.trashed != was.trashed { is.trashed } else { now.trashed },
                }
            }
            _ => continue,
        };
        changes.extend(set_place_local(&mut doc, work, &place, now_ms));
    }
    if !changes.is_empty() {
        storage::save(&file, &changes, &doc).map_err(|e| e.to_string())?;
    }
    let places = places(&doc);
    let mut at = move_all(root, found, &places)?;

    // Every Folder that isn't in the trash has its folder; one that is loses it once empty.
    // And each is spelled as its Folder is named, where files can't tell capitals apart and a
    // folder kept the capitals it was made with.
    let live = folders(&doc);
    let mut respelled = false;
    for path in &live {
        std::fs::create_dir_all(folder_under(root, path))?;
        respelled |= spell_as(root, path)?;
    }
    for place in places.values().filter(|p| p.trashed && !p.folder.is_empty()) {
        respelled |= spell_as(root, &format!("{TRASH}/{}", place.folder))?;
    }
    if respelled {
        at = histories(root)?;
    }
    let live: HashSet<String> = live.iter().map(|p| p.to_lowercase()).collect();
    let paths = Folders::of(&doc).paths;
    let mut gone: Vec<&String> = paths.values().filter(|p| !live.contains(&p.to_lowercase())).collect();
    gone.sort_by_key(|p| std::cmp::Reverse(p.matches('/').count()));
    for path in gone {
        let _ = std::fs::remove_dir(folder_under(root, path)); // only if empty
    }

    let tx = conn.unchecked_transaction()?;
    tx.execute("DELETE FROM places", [])?;
    for (work, path) in &at {
        tx.execute("INSERT INTO places (work, path) VALUES (?1, ?2)", params![work, path])?;
    }
    tx.execute("DELETE FROM folders", [])?;
    for (id, path) in &paths {
        if folder_under(root, path).is_dir() {
            tx.execute("INSERT INTO folders (folder, path) VALUES (?1, ?2)", params![id, path])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// Renames each folder on `path` (from the Vault's folder) that's there in other capitals to
/// the capitals `path` has. Whether it renamed any.
fn spell_as(root: &Path, path: &str) -> Result<bool> {
    let mut renamed = false;
    let mut dir = root.to_path_buf();
    for part in path.split('/') {
        let found = std::fs::read_dir(&dir)?
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .find(|name| name.to_lowercase() == part.to_lowercase());
        match found {
            Some(name) if name != part => {
                std::fs::rename(dir.join(&name), dir.join(part))?;
                renamed = true;
            }
            Some(_) => {}
            None => break,
        }
        dir = dir.join(part);
    }
    Ok(renamed)
}

/// A Folder's folder from its path.
fn folder_under(root: &Path, path: &str) -> PathBuf {
    path.split('/').fold(root.to_path_buf(), |dir, part| dir.join(part))
}

/// Renames the folder `from` to `to` (paths from the Vault's folder), unless `from` isn't there.
/// Where a folder is at `to` already (sync brought a Work to its new place first), what's in
/// `from` goes into it, except what's in the way, and `from` goes once it's empty. Whether it
/// moved.
fn rename_dir(root: &Path, from: &str, to: &str) -> Result<bool> {
    let (from, to) = (folder_under(root, from), folder_under(root, to));
    if !from.is_dir() || (to.exists() && !to.is_dir()) {
        return Ok(false);
    }
    // Into a folder at its own old place ("Novel" to "Novel/Old"): first aside, under a name
    // that's still seen if this stops halfway.
    let lower = |p: &Path| p.to_string_lossy().to_lowercase();
    let from = if lower(&to).starts_with(&format!("{}{}", lower(&from), std::path::MAIN_SEPARATOR)) {
        let name = from.file_name().expect("a Folder has a name").to_string_lossy().into_owned();
        let aside = (1..).map(|n| from.with_file_name(format!("{name} (moving {n})"))).find(|p| !p.exists()).expect("some number is free");
        std::fs::rename(&from, &aside)?;
        aside
    } else {
        from
    };
    if let Some(parent) = to.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if !to.exists() || same_file(&from, &to) {
        std::fs::rename(&from, &to)?;
    } else {
        merge_dir(&from, &to)?;
    }
    Ok(true)
}

/// Moves what's in the folder `from` into the folder `to`, folders into folders, leaving what
/// something in `to` is in the way of; then removes `from` if it's empty.
fn merge_dir(from: &Path, to: &Path) -> Result<()> {
    for entry in std::fs::read_dir(from)? {
        let path = entry?.path();
        let target = to.join(path.file_name().expect("an entry has a name"));
        if !target.exists() {
            std::fs::rename(&path, &target)?;
        } else if path.is_dir() && target.is_dir() {
            merge_dir(&path, &target)?;
        }
    }
    let _ = std::fs::remove_dir(from); // only if empty
    Ok(())
}

/// Are these one file? (Where files can't tell capitals apart, a name in other capitals is.)
fn same_file(a: &Path, b: &Path) -> bool {
    std::fs::canonicalize(a).ok().is_some_and(|a| std::fs::canonicalize(b).ok() == Some(a))
}

/// Every folder in a Vault folder that can be a Folder: not hidden, not an Images folder, and
/// not one of the app's own at the top. Paths from the Vault's folder.
fn dirs(root: &Path) -> Result<Vec<String>> {
    let mut found = Vec::new();
    let mut folders = vec![(root.to_path_buf(), String::new())];
    while let Some((folder, relative)) = folders.pop() {
        for entry in std::fs::read_dir(&folder)? {
            let path = entry?.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
            let top = relative.is_empty();
            if !path.is_dir() || name.starts_with('.') || name.ends_with(".images") || (top && NOT_FOLDERS.contains(&name.to_lowercase().as_str())) {
                continue;
            }
            let inner = if top { name } else { format!("{relative}/{name}") };
            found.push(inner.clone());
            folders.push((path, inner));
        }
    }
    found.sort();
    Ok(found)
}

/// Moves each Work's files from where they are (`at`) to its place, in rounds: one whose place
/// another Work still holds waits for it to move away, and where Works wait on each other (they
/// swap places), one first steps aside to a free name. One whose place holds a file that isn't a
/// Work stays put. Where each Work is now.
fn move_all(root: &Path, mut at: BTreeMap<String, String>, places: &BTreeMap<String, Place>) -> Result<BTreeMap<String, String>> {
    for _ in 0..=at.len() {
        let waiting: Vec<(String, String, String)> = at.iter()
            .map(|(work, path)| (work.clone(), path.clone(), places[work].path()))
            .filter(|(_, path, to)| path != to)
            .collect();
        let mut moved = false;
        for (work, path, to) in &waiting {
            if move_work(root, path, to)? {
                at.insert(work.clone(), to.clone());
                moved = true;
            }
        }
        if moved {
            continue;
        }
        // Nothing could move: step one waiting on another Work aside, if any is.
        let held = |to: &str| at.values().any(|path| path.to_lowercase() == to.to_lowercase());
        let Some((work, path, _)) = waiting.iter().find(|(_, _, to)| held(to)) else { break };
        let aside = (2..).map(|n| format!("{path} ({n})")).find(|free| !held(free) && !work_files(root, free)[0].exists()).expect("some number is free");
        if move_work(root, path, &aside)? {
            at.insert(work.clone(), aside);
        }
    }
    Ok(at)
}

/// A Work's files at `path` (see `Place::path`): its History, its Text file and its Images.
fn work_files(root: &Path, path: &str) -> [PathBuf; 3] {
    let base = path.split('/').fold(root.to_path_buf(), |dir, part| dir.join(part));
    let name = base.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    [base.with_file_name(format!("{name}.db")), base.with_file_name(format!("{name}.typ")), base.with_file_name(format!("{name}.images"))]
}

/// Moves a Work's files from `from` to `to`, unless something else is there already (then it
/// stays, and is tried again next time). The History goes first: a Text file left behind is
/// recognised as its leftover. Whether it moved.
fn move_work(root: &Path, from: &str, to: &str) -> Result<bool> {
    let (from, to) = (work_files(root, from), work_files(root, to));
    // Where files can't tell capitals apart, a new name in other capitals is the same file.
    let same = same_file;
    if to[0].exists() && !same(&from[0], &to[0]) {
        return Ok(false);
    }
    if let Some(dir) = to[0].parent() {
        std::fs::create_dir_all(dir)?;
    }
    for (a, b) in from.iter().zip(&to) {
        if a.exists() && (!b.exists() || same(a, b)) {
            std::fs::rename(a, b)?;
        }
    }
    Ok(true)
}

/// Every History in a Vault folder and its trash, by Work ID, at its path (see `Place::path`).
/// A Work ID found at more than one path is left out: those are copies of one Work, and the app
/// reports them.
fn histories(root: &Path) -> Result<BTreeMap<String, String>> {
    let mut found: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut folders = vec![(root.to_path_buf(), String::new())];
    while let Some((folder, relative)) = folders.pop() {
        let entries = match std::fs::read_dir(&folder) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        };
        for entry in entries {
            let path = entry?.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or_default().to_string();
            let inner = if relative.is_empty() { name.clone() } else { format!("{relative}/{name}") };
            if path.is_dir() {
                let trash = relative.is_empty() && name == TRASH;
                if trash || !(name.starts_with('.') || name.ends_with(".images")) {
                    folders.push((path, inner));
                }
            } else if let Some(stem) = inner.strip_suffix(".db") {
                if name.starts_with('.') || (relative.is_empty() && name == VAULT_FILE) || crate::conflicts::main_of(&path).is_some() {
                    continue;
                }
                // Another program's database isn't a Work (each read only when it changed).
                let Ok(Some(work)) = storage::identity_cached(&path) else { continue };
                found.entry(work).or_default().push(stem.to_string());
            }
        }
    }
    Ok(found.into_iter().filter(|(_, paths)| paths.len() == 1).map(|(work, mut paths)| (work, paths.remove(0))).collect())
}
