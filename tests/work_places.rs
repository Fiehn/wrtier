//! Works keep their place by ID across Vault folders (issue 04): each Vault folder moves its own
//! files to where `vault.db` says each Work is, and records a move made outside the app.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

mod common;

use common::connection;
use proptest::prelude::*;
use wrtier::doc::Doc;
use wrtier::ids::DeviceId;
use wrtier::places::{self, Place};
use wrtier::storage;
use wrtier::sync::{self, Bundles};

struct Vault {
    _dir: tempfile::TempDir,
    root: PathBuf,
    device: DeviceId,
    now_ms: u64,
}

fn vault(device: u32) -> Vault {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    Vault { _dir: dir, root, device: DeviceId(device), now_ms: 1_000_000 }
}

fn place(folder: &str, name: &str, trashed: bool) -> Place {
    Place { folder: folder.into(), name: name.into(), trashed }
}

impl Vault {
    fn now(&mut self) -> u64 {
        self.now_ms += 1_000;
        self.now_ms
    }

    /// Makes a Work at `path` (from the Vault's folder, without `.db`), as the app does: given
    /// a Work ID first, then written in.
    fn make_work(&mut self, path: &str, id: &str, text: &str) {
        let now = self.now();
        let mut doc = Doc::new(self.device);
        let mut changes = vec![doc.set_field_local(storage::WORK_RECORD, storage::WORK_ID_FIELD, id, now)];
        changes.extend(doc.type_text(0, text, now));
        changes.extend(doc.close_burst(now));
        let db = self.db(path);
        std::fs::create_dir_all(db.parent().unwrap()).unwrap();
        storage::save(&db, &changes, &doc).unwrap();
        self.reconcile();
    }

    /// Puts a Work somewhere in the app: records its place, then the files follow.
    fn put(&mut self, id: &str, at: &Place) {
        let now = self.now();
        let file = self.root.join(sync::VAULT_FILE);
        let mut doc = if file.exists() { storage::load(&file, self.device).unwrap().1 } else { Doc::new(self.device) };
        let changes = places::set_place_local(&mut doc, id, at, now);
        storage::save(&file, &changes, &doc).unwrap();
        self.reconcile();
    }

    fn reconcile(&mut self) {
        let now = self.now();
        places::reconcile(&self.root, self.device, now).unwrap();
    }

    fn bundles(&self) -> Bundles {
        Bundles::open(&self.root, self.device).unwrap()
    }

    fn db(&self, path: &str) -> PathBuf {
        self.root.join(format!("{path}.db"))
    }

    fn text(&self, path: &str) -> String {
        storage::load(&self.db(path), self.device).unwrap().1.text()
    }
}

/// A sync session between two Vault folders, after which each moves its files to match.
fn sync(a: &mut Vault, b: &mut Vault) {
    let ((read_a, write_a), (read_b, write_b)) = connection(None, None);
    let (mut first, mut second) = (a.bundles(), b.bundles());
    std::thread::scope(|s| {
        let left = s.spawn(move || sync::session(&mut first, read_a, write_a).unwrap());
        let right = s.spawn(move || sync::session(&mut second, read_b, write_b).unwrap());
        left.join().unwrap();
        right.join().unwrap();
    });
    a.reconcile();
    b.reconcile();
}

#[test]
fn a_rename_reaches_another_device_as_a_rename() {
    let mut laptop = vault(1);
    let mut phone = vault(2);
    laptop.make_work("Short stories/Rain", "work-rain", "The rain had stopped.");
    sync(&mut laptop, &mut phone);

    laptop.put("work-rain", &place("Short stories", "After the rain", false));
    assert!(laptop.db("Short stories/After the rain").exists(), "the laptop's own files didn't follow");
    sync(&mut laptop, &mut phone);

    assert_eq!(phone.text("Short stories/After the rain"), "The rain had stopped.");
    assert!(!phone.db("Short stories/Rain").exists(), "the phone kept the Work at its old place too");
}

#[test]
fn a_rename_made_outside_the_app_travels_like_one_made_in_it() {
    let mut laptop = vault(1);
    let mut phone = vault(2);
    laptop.make_work("Short stories/Rain", "work-rain", "The rain had stopped.");
    sync(&mut laptop, &mut phone);

    // Renamed and moved in Explorer, Text file and all.
    std::fs::create_dir_all(laptop.root.join("Novels")).unwrap();
    std::fs::rename(laptop.db("Short stories/Rain"), laptop.db("Novels/Puddles")).unwrap();
    laptop.reconcile();
    assert!(laptop.db("Novels/Puddles").exists(), "the laptop put it back where it was");
    sync(&mut laptop, &mut phone);

    assert_eq!(phone.text("Novels/Puddles"), "The rain had stopped.");
    assert!(!phone.db("Short stories/Rain").exists(), "the phone kept the Work at its old place too");
}

impl Vault {
    /// Changes `vault.db` in the app, then the files follow.
    fn record(&mut self, make: impl FnOnce(&mut Doc, u64) -> Vec<wrtier::change::Change>) {
        let now = self.now();
        let file = self.root.join(sync::VAULT_FILE);
        let mut doc = if file.exists() { storage::load(&file, self.device).unwrap().1 } else { Doc::new(self.device) };
        let changes = make(&mut doc, now);
        storage::save(&file, &changes, &doc).unwrap();
        self.reconcile();
    }

    fn folders(&self) -> Vec<String> {
        let mut found = Vec::new();
        let mut folders = vec![self.root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in std::fs::read_dir(&folder).unwrap() {
                let path = entry.unwrap().path();
                let name = path.file_name().unwrap().to_string_lossy().to_string();
                if path.is_dir() && !name.starts_with('.') {
                    found.push(path.strip_prefix(&self.root).unwrap().to_string_lossy().replace('\\', "/"));
                    folders.push(path);
                }
            }
        }
        found.sort();
        found
    }
}

#[test]
fn a_work_made_in_a_folder_renamed_meanwhile_on_another_device_ends_up_in_it() {
    let mut laptop = vault(1);
    let mut phone = vault(2);
    laptop.make_work("Drafts/Rain", "work-rain", "The rain had stopped.");
    sync(&mut laptop, &mut phone);

    // Offline: the laptop renames the Folder, the phone makes a Work in it.
    laptop.record(|doc, now| places::rename_folder_local(doc, "Drafts", "Novel", now));
    assert_eq!(laptop.folders(), vec!["Novel".to_string()]);
    phone.make_work("Drafts/Storm", "work-storm", "Thunder.");
    sync(&mut laptop, &mut phone);
    sync(&mut laptop, &mut phone);

    for v in [&laptop, &phone] {
        assert_eq!(v.folders(), vec!["Novel".to_string()], "Vault {:?} has a second Drafts", v.device);
        assert_eq!(v.text("Novel/Rain"), "The rain had stopped.");
        assert_eq!(v.text("Novel/Storm"), "Thunder.");
    }
}

#[test]
fn an_empty_folder_made_on_one_device_appears_on_another() {
    let mut laptop = vault(1);
    let mut phone = vault(2);
    laptop.record(|doc, now| places::make_folder_local(doc, "Short stories/Ideas", now));
    assert_eq!(laptop.folders(), vec!["Short stories".to_string(), "Short stories/Ideas".to_string()]);
    sync(&mut laptop, &mut phone);
    assert_eq!(phone.folders(), vec!["Short stories".to_string(), "Short stories/Ideas".to_string()]);
}

// ---- Any order: renames, moves and the trash, in the app and outside it, on several Devices ----

const FOLDERS: [&str; 3] = ["", "Drafts", "Drafts/Old"];
const NAMES: [&str; 4] = ["Rain", "rain", "Storm", "Rain (2)"];

#[derive(Debug, Clone)]
enum Action {
    /// Vault `device` makes Work `work` at a place (unless it's been made already).
    Make { device: usize, work: usize, folder: usize, name: usize },
    Rename { device: usize, work: usize, name: usize },
    Move { device: usize, work: usize, folder: usize },
    Trash { device: usize, work: usize, trashed: bool },
    /// Renamed or moved outside the app, as in Explorer (if the place is free).
    Outside { device: usize, work: usize, folder: usize, name: usize },
    /// A Folder there (picked among them) renamed or moved in the app.
    RenameFolder { device: usize, pick: usize, to: usize },
    MakeFolder { device: usize, to: usize },
    TrashFolder { device: usize, pick: usize },
    /// A Folder's folder renamed or moved outside the app (if the place is free).
    OutsideFolder { device: usize, pick: usize, to: usize },
    Sync { a: usize, b: usize },
}

/// Where Folders are renamed, moved or made to.
const FOLDER_TO: [&str; 4] = ["Novel", "Drafts", "Novel/Old", "drafts/New"];

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        2 => (0..3usize, 0..3usize, 0..3usize, 0..4usize).prop_map(|(device, work, folder, name)| Action::Make { device, work, folder, name }),
        1 => (0..3usize, 0..3usize, 0..4usize).prop_map(|(device, work, name)| Action::Rename { device, work, name }),
        1 => (0..3usize, 0..3usize, 0..3usize).prop_map(|(device, work, folder)| Action::Move { device, work, folder }),
        1 => (0..3usize, 0..3usize, any::<bool>()).prop_map(|(device, work, trashed)| Action::Trash { device, work, trashed }),
        1 => (0..3usize, 0..3usize, 0..3usize, 0..4usize).prop_map(|(device, work, folder, name)| Action::Outside { device, work, folder, name }),
        1 => (0..3usize, any::<usize>(), 0..4usize).prop_map(|(device, pick, to)| Action::RenameFolder { device, pick, to }),
        1 => (0..3usize, 0..4usize).prop_map(|(device, to)| Action::MakeFolder { device, to }),
        1 => (0..3usize, any::<usize>()).prop_map(|(device, pick)| Action::TrashFolder { device, pick }),
        1 => (0..3usize, any::<usize>(), 0..4usize).prop_map(|(device, pick, to)| Action::OutsideFolder { device, pick, to }),
        2 => (0..3usize, 0..3usize).prop_map(|(a, b)| Action::Sync { a, b }),
    ]
}

/// Every History in a Vault folder and its trash, read by walking it: (Work ID, path without
/// `.db`), as many times as each is there.
fn walk(root: &Path) -> Vec<(String, String)> {
    let mut found = Vec::new();
    let mut folders = vec![root.to_path_buf()];
    while let Some(folder) = folders.pop() {
        for entry in std::fs::read_dir(&folder).unwrap() {
            let path = entry.unwrap().path();
            let relative = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
            if path.is_dir() {
                folders.push(path);
            } else if let Some(stem) = relative.strip_suffix(".db") {
                if stem != "vault" && !stem.starts_with(".sync") {
                    found.push((storage::identity(&path).unwrap().unwrap(), stem.to_string()));
                }
            }
        }
    }
    found.sort();
    found
}

/// The places `vault.db` gives in a Vault folder.
fn recorded(v: &Vault) -> BTreeMap<String, Place> {
    let file = v.root.join(sync::VAULT_FILE);
    if !file.exists() {
        return BTreeMap::new();
    }
    places::places(&storage::load(&file, v.device).unwrap().1)
}

fn run(actions: &[Action]) {
    let mut vaults = [vault(0), vault(1), vault(2)];
    let mut made = std::collections::BTreeSet::new();
    for action in actions {
        match action {
            Action::Sync { a, b } => {
                if a != b {
                    let (low, high) = (*a.min(b), *a.max(b));
                    let (left, right) = vaults.split_at_mut(high);
                    sync(&mut left[low], &mut right[0]);
                }
            }
            Action::Make { device, work, folder, name } => {
                let v = &mut vaults[*device];
                let path = Place { folder: FOLDERS[*folder].into(), name: NAMES[*name].into(), trashed: false }.path();
                if !made.contains(work) && !v.db(&path).exists() {
                    made.insert(*work);
                    v.make_work(&path, &format!("work-{work}"), "Text.");
                }
            }
            Action::Outside { device, work, folder, name } => {
                let v = &mut vaults[*device];
                let id = format!("work-{work}");
                let Some((_, from)) = walk(&v.root).into_iter().find(|(w, _)| *w == id) else { continue };
                let to = Place { folder: FOLDERS[*folder].into(), name: NAMES[*name].into(), trashed: false }.path();
                // (Explorer can't put it where another file is, nor tell capitals apart.)
                if walk(&v.root).iter().any(|(_, at)| at.to_lowercase() == to.to_lowercase()) {
                    continue;
                }
                std::fs::create_dir_all(v.db(&to).parent().unwrap()).unwrap();
                std::fs::rename(v.db(&from), v.db(&to)).unwrap();
            }
            Action::RenameFolder { device, pick, to } | Action::OutsideFolder { device, pick, to } => {
                let v = &mut vaults[*device];
                let there = v.folders();
                if there.is_empty() {
                    continue;
                }
                let (from, to) = (there[pick % there.len()].clone(), FOLDER_TO[*to]);
                // (Never into itself, and never onto another folder: the app and Explorer refuse.)
                let lower = |p: &str| p.to_lowercase();
                if lower(to) == lower(&from) || lower(to).starts_with(&format!("{}/", lower(&from))) || there.iter().any(|f| lower(f) == lower(to)) {
                    continue;
                }
                if matches!(action, Action::RenameFolder { .. }) {
                    v.record(|doc, now| places::rename_folder_local(doc, &from, to, now));
                } else {
                    let target = v.root.join(to);
                    std::fs::create_dir_all(target.parent().unwrap()).unwrap();
                    std::fs::rename(v.root.join(&from), target).unwrap();
                }
            }
            Action::MakeFolder { device, to } => {
                vaults[*device].record(|doc, now| places::make_folder_local(doc, FOLDER_TO[*to], now));
            }
            Action::TrashFolder { device, pick } => {
                let v = &mut vaults[*device];
                let there = v.folders();
                if !there.is_empty() {
                    let path = there[pick % there.len()].clone();
                    v.record(|doc, now| places::trash_folder_local(doc, &path, now));
                }
            }
            Action::Rename { device, work, .. } | Action::Move { device, work, .. } | Action::Trash { device, work, .. } => {
                let v = &mut vaults[*device];
                let id = format!("work-{work}");
                let Some(at) = recorded(v).remove(&id) else { continue };
                let new = match action {
                    Action::Rename { name, .. } => Place { name: NAMES[*name].into(), ..at },
                    Action::Move { folder, .. } => Place { folder: FOLDERS[*folder].into(), ..at },
                    Action::Trash { trashed, .. } => Place { trashed: *trashed, ..at },
                    _ => unreachable!(),
                };
                v.put(&id, &new);
            }
        }
    }
    // Then everyone syncs with everyone, twice round.
    for _ in 0..2 {
        for (a, b) in [(0, 1), (1, 2), (0, 2)] {
            let (left, right) = vaults.split_at_mut(b);
            sync(&mut left[a], &mut right[0]);
        }
    }

    let first = walk(&vaults[0].root);
    let ids: Vec<String> = first.iter().map(|(w, _)| w.clone()).collect();
    let expected: Vec<String> = made.iter().map(|w| format!("work-{w}")).collect();
    assert_eq!(ids, expected, "a Work was lost or doubled in Vault 0: {first:?}");
    let folders = vaults[0].folders();
    for v in &vaults {
        assert_eq!(walk(&v.root), first, "Vault {:?} has its Works elsewhere", v.device);
        let recorded: Vec<(String, String)> = recorded(v).into_iter().map(|(w, p)| (w, p.path())).collect();
        assert_eq!(recorded, first, "Vault {:?}'s files aren't where its vault.db says", v.device);
        assert_eq!(v.folders(), folders, "Vault {:?} has other Folders", v.device);
        let doc = storage::load(&v.root.join(sync::VAULT_FILE), v.device).unwrap().1;
        assert_eq!(places::folders(&doc), folders, "Vault {:?}'s folders aren't the Folders its vault.db has", v.device);
    }
}

proptest! {
    // Real files and sessions in every case, so few cases.
    #![proptest_config(ProptestConfig::with_cases(40))]

    #[test]
    fn vault_folders_end_with_every_work_once_at_the_same_place(actions in prop::collection::vec(action(), 1..30)) {
        run(&actions);
    }
}
