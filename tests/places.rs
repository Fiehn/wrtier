//! Where each Work is, kept in `vault.db` by its Work ID (ADR 0028, issue 04): its Folder and
//! name, and separately whether it's in the trash. Renaming, moving and trashing are Changes to
//! that record, so they merge like any other Changes.

use std::collections::{HashMap, HashSet};

use proptest::prelude::*;
use wrtier::change::{Change, ChangeKind};
use wrtier::doc::Doc;
use wrtier::ids::{DeviceId, Hlc};
use wrtier::places::{folders, make_folder_local, places, rename_folder_local, set_place_local, trash_folder_local, Place};

fn place(folder: &str, name: &str, trashed: bool) -> Place {
    Place { folder: folder.into(), name: name.into(), trashed }
}

/// Takes in every Change of `from` that `to` lacks, as Device sync would.
fn sync(from: &[Change], to: &mut Doc) {
    let mut batch = from.to_vec();
    batch.sort_by_key(|c| c.order_key());
    for change in &batch {
        if !to.has(change.id) {
            to.apply(change);
        }
    }
}

#[test]
fn a_work_renamed_on_one_device_and_trashed_on_another_is_in_the_trash_under_its_new_name() {
    let mut laptop = Doc::new(DeviceId(1));
    let mut made = set_place_local(&mut laptop, "work-rain", &place("Short stories", "Rain", false), 1_000);
    let mut phone = Doc::new(DeviceId(2));
    sync(&made, &mut phone);

    // Both offline: the laptop renames it, the phone trashes it.
    let renamed = set_place_local(&mut laptop, "work-rain", &place("Short stories", "After the rain", false), 2_000);
    let trashed = set_place_local(&mut phone, "work-rain", &place("Short stories", "Rain", true), 3_000);
    made.extend(renamed.iter().cloned());
    made.extend(trashed.iter().cloned());
    sync(&made, &mut laptop);
    sync(&made, &mut phone);

    let expected = place("Short stories", "After the rain", true);
    assert_eq!(places(&laptop).get("work-rain"), Some(&expected));
    assert_eq!(places(&phone).get("work-rain"), Some(&expected));
}

#[test]
fn two_works_given_the_same_place_offline_both_stay_and_the_later_gets_a_free_name() {
    let mut laptop = Doc::new(DeviceId(1));
    let mut phone = Doc::new(DeviceId(2));
    let mut made = set_place_local(&mut phone, "work-storm", &place("", "Rain", false), 2_000);
    made.extend(set_place_local(&mut laptop, "work-drizzle", &place("", "Rain", false), 3_000));
    // Capitals don't make a different place: not every Device's files can tell them apart.
    made.extend(set_place_local(&mut laptop, "work-shower", &place("", "rain", false), 4_000));
    sync(&made, &mut laptop);
    sync(&made, &mut phone);

    for doc in [&laptop, &phone] {
        let places = places(doc);
        assert_eq!(places["work-storm"], place("", "Rain", false));
        assert_eq!(places["work-drizzle"], place("", "Rain (2)", false));
        assert_eq!(places["work-shower"], place("", "rain (3)", false));
    }
}

// ---- Folders (issue 05) ----

#[test]
fn a_work_put_in_a_folder_renamed_meanwhile_on_another_device_follows_it() {
    let mut laptop = Doc::new(DeviceId(1));
    let mut made = set_place_local(&mut laptop, "work-rain", &place("Drafts", "Rain", false), 1_000);
    let mut phone = Doc::new(DeviceId(2));
    sync(&made, &mut phone);

    // Offline: the laptop renames the Folder, the phone makes a Work in it.
    made.extend(rename_folder_local(&mut laptop, "Drafts", "Novel", 2_000));
    made.extend(set_place_local(&mut phone, "work-storm", &place("Drafts", "Storm", false), 3_000));
    sync(&made, &mut laptop);
    sync(&made, &mut phone);

    for doc in [&laptop, &phone] {
        assert_eq!(places(doc)["work-storm"], place("Novel", "Storm", false));
        assert_eq!(places(doc)["work-rain"], place("Novel", "Rain", false));
        assert_eq!(folders(doc), vec!["Novel".to_string()], "a second Drafts");
    }
}

#[test]
fn a_folder_two_devices_recorded_without_seeing_each_others_is_one_folder() {
    // As on the first run of Device sync, in a Vault Syncthing already kept on both.
    let mut laptop = Doc::new(DeviceId(1));
    let mut phone = Doc::new(DeviceId(2));
    let mut made = set_place_local(&mut laptop, "work-rain", &place("Drafts/Old", "Rain", false), 1_000);
    made.extend(set_place_local(&mut phone, "work-rain", &place("Drafts/Old", "Rain", false), 1_500));
    made.extend(set_place_local(&mut phone, "work-storm", &place("Drafts", "Storm", false), 2_000));
    made.extend(rename_folder_local(&mut laptop, "Drafts", "Novel", 3_000));
    sync(&made, &mut laptop);
    sync(&made, &mut phone);

    for doc in [&laptop, &phone] {
        assert_eq!(folders(doc), vec!["Novel".to_string(), "Novel/Old".to_string()]);
        assert_eq!(places(doc)["work-rain"], place("Novel/Old", "Rain", false));
        assert_eq!(places(doc)["work-storm"], place("Novel", "Storm", false));
    }
}

#[test]
fn an_empty_folder_made_on_one_device_is_on_another() {
    let mut laptop = Doc::new(DeviceId(1));
    let made = make_folder_local(&mut laptop, "Short stories/Ideas", 1_000);
    let mut phone = Doc::new(DeviceId(2));
    sync(&made, &mut phone);
    assert_eq!(folders(&phone), vec!["Short stories".to_string(), "Short stories/Ideas".to_string()]);
}

// ---- Any order: several Devices renaming, moving, trashing and restoring ----

const FOLDERS: [&str; 3] = ["", "Drafts", "Drafts/Old"];
const NAMES: [&str; 4] = ["Rain", "rain", "Storm", "Rain (2)"];

#[derive(Debug, Clone)]
enum Action {
    /// Device `device` makes Work `work` at a place (unless it's been made already).
    Make { device: usize, work: usize, folder: usize, name: usize },
    Rename { device: usize, work: usize, name: usize },
    Move { device: usize, work: usize, folder: usize },
    Trash { device: usize, work: usize, trashed: bool },
    /// A Folder the Device has (picked among them) renamed or moved, as the app does.
    RenameFolder { device: usize, pick: usize, to: usize },
    MakeFolder { device: usize, to: usize },
    TrashFolder { device: usize, pick: usize },
    Sync { from: usize, to: usize },
}

/// Where Folders are renamed, moved or made to.
const FOLDER_TO: [&str; 4] = ["Novel", "Drafts", "Novel/Old", "drafts/New"];

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        1 => (0..3usize, 0..4usize, 0..3usize, 0..4usize).prop_map(|(device, work, folder, name)| Action::Make { device, work, folder, name }),
        1 => (0..3usize, 0..4usize, 0..4usize).prop_map(|(device, work, name)| Action::Rename { device, work, name }),
        1 => (0..3usize, 0..4usize, 0..3usize).prop_map(|(device, work, folder)| Action::Move { device, work, folder }),
        1 => (0..3usize, 0..4usize, any::<bool>()).prop_map(|(device, work, trashed)| Action::Trash { device, work, trashed }),
        1 => (0..3usize, any::<usize>(), 0..4usize).prop_map(|(device, pick, to)| Action::RenameFolder { device, pick, to }),
        1 => (0..3usize, 0..4usize).prop_map(|(device, to)| Action::MakeFolder { device, to }),
        1 => (0..3usize, any::<usize>()).prop_map(|(device, pick)| Action::TrashFolder { device, pick }),
        2 => (0..3usize, 0..3usize).prop_map(|(from, to)| Action::Sync { from, to }),
    ]
}

/// What each Work was last given, by field ("folder", "name", "trashed"): when the Change that
/// gave it was made, and the value as the test gave it. What the later-wins rule says it is.
type Given = HashMap<(String, &'static str), ((Hlc, DeviceId), String)>;

/// Notes what `place` gave Work `work`: the fields `changes` set.
fn note(given: &mut Given, work: &str, place: &Place, changes: &[Change]) {
    let record = format!("place/{work}");
    for change in changes {
        let ChangeKind::SetField { record: r, field, .. } = &change.kind else { continue };
        if *r != record {
            continue;
        }
        let (field, value) = match field.as_str() {
            "folder" => ("folder", place.folder.clone()),
            "name" => ("name", place.name.clone()),
            "trashed" => ("trashed", place.trashed.to_string()),
            _ => continue,
        };
        given.insert((work.to_string(), field), ((change.hlc, change.id.device), value));
    }
}

fn run(actions: &[Action]) {
    let mut docs = [Doc::new(DeviceId(0)), Doc::new(DeviceId(1)), Doc::new(DeviceId(2))];
    let mut known: [Vec<Change>; 3] = Default::default();
    let mut now_ms = 1_000u64;
    let mut made = HashSet::new();
    let mut given: Given = HashMap::new();
    // Whether a Folder was renamed, moved or trashed: then a Work's Folder and whether it's in
    // the trash aren't simply what it was given last.
    let mut folders_moved = false;
    for action in actions {
        now_ms += 1_000;
        let (device, work) = match action {
            Action::Sync { from, to } => {
                let from = known[*from].clone();
                sync(&from, &mut docs[*to]);
                for change in from {
                    if !known[*to].iter().any(|c| c.id == change.id) {
                        known[*to].push(change);
                    }
                }
                continue;
            }
            Action::RenameFolder { device, pick, to } => {
                let there = folders(&docs[*device]);
                if there.is_empty() {
                    continue;
                }
                let (from, to) = (there[pick % there.len()].clone(), FOLDER_TO[*to]);
                let lower = |p: &str| p.to_lowercase();
                // (Never into itself, nor onto another Folder: the app refuses.)
                if lower(to) == lower(&from) || lower(to).starts_with(&format!("{}/", lower(&from))) || there.iter().any(|f| lower(f) == lower(to)) {
                    continue;
                }
                folders_moved = true;
                known[*device].extend(rename_folder_local(&mut docs[*device], &from, to, now_ms));
                continue;
            }
            Action::MakeFolder { device, to } => {
                known[*device].extend(make_folder_local(&mut docs[*device], FOLDER_TO[*to], now_ms));
                continue;
            }
            Action::TrashFolder { device, pick } => {
                let there = folders(&docs[*device]);
                if !there.is_empty() {
                    folders_moved = true;
                    known[*device].extend(trash_folder_local(&mut docs[*device], &there[pick % there.len()], now_ms));
                }
                continue;
            }
            Action::Make { device, work, .. } | Action::Rename { device, work, .. }
            | Action::Move { device, work, .. } | Action::Trash { device, work, .. } => (*device, format!("work-{work}")),
        };
        let current = places(&docs[device]).get(&work).cloned();
        let new = match (action, current) {
            (Action::Make { folder, name, .. }, None) if made.insert(work.clone()) => place(FOLDERS[*folder], NAMES[*name], false),
            (Action::Rename { name, .. }, Some(at)) => Place { name: NAMES[*name].into(), ..at },
            (Action::Move { folder, .. }, Some(at)) => Place { folder: FOLDERS[*folder].into(), ..at },
            (Action::Trash { trashed, .. }, Some(at)) => Place { trashed: *trashed, ..at },
            _ => continue, // making a Work it has, or changing one it doesn't
        };
        let changes = set_place_local(&mut docs[device], &work, &new, now_ms);
        note(&mut given, &work, &new, &changes);
        known[device].extend(changes);
    }
    // Then everyone hears from everyone.
    let all: Vec<Change> = known.iter().flatten().cloned().collect();
    for doc in &mut docs {
        sync(&all, doc);
    }

    let first = places(&docs[0]);
    assert_eq!(first.keys().cloned().collect::<HashSet<_>>(), made, "a Work was lost or made up");
    for doc in &docs[1..] {
        assert_eq!(places(doc), first, "the Devices disagree");
        assert_eq!(folders(doc), folders(&docs[0]), "the Devices disagree on the Folders");
    }
    let lower: HashSet<String> = folders(&docs[0]).iter().map(|f| f.to_lowercase()).collect();
    assert_eq!(lower.len(), folders(&docs[0]).len(), "two Folders at one place: {:?}", folders(&docs[0]));
    let mut taken = HashSet::new();
    for (work, at) in &first {
        assert!(taken.insert((at.trashed, at.folder.to_lowercase(), at.name.to_lowercase())), "two Works at {at:?}");
        let last = |field| given[&(work.clone(), field)].1.clone();
        if !folders_moved {
            // (One Folder whatever its capitals: it's named as it was first made.)
            assert_eq!(at.folder.to_lowercase(), last("folder").to_lowercase(), "{work} isn't in the Folder it was given last");
            assert_eq!(at.trashed.to_string(), last("trashed"), "{work}");
        }
        let name = last("name");
        let numbered = at.name.strip_prefix(&format!("{name} (")).is_some_and(|n| n.ends_with(')'));
        assert!(at.name == name || numbered, "{work} is called {:?}, but was last given {name:?}", at.name);
    }
}

proptest! {
    #[test]
    fn devices_end_with_the_same_places_and_no_work_lost_or_doubled(actions in prop::collection::vec(action(), 1..60)) {
        run(&actions);
    }
}
