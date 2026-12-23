//! Device sync between Vault folders (issue 02): bundles, and the sync session that carries
//! them over any two-way connection. Here the connection is in memory, and can be cut off.

use std::collections::BTreeSet;
use std::path::PathBuf;

mod common;

use common::{sync_fully, sync_with, vault, Vault};
use proptest::prelude::*;
use wrtier::change::{Change, AUTHOR};
use wrtier::doc::Doc;
use wrtier::ids::{ChangeId, DeviceId};
use wrtier::storage;
use wrtier::sync::{self, Header, Holdings, SyncProblem, TakeIn, BUNDLE_FORMAT};

// ---- Tests ----

#[test]
fn a_work_made_in_one_vault_folder_reaches_another() {
    let a = vault(1);
    let b = vault(2);
    a.make_work("Short stories/Rain", "work-rain", "The rain had stopped.");

    sync_fully(&mut a.bundles(), &mut b.bundles());

    assert_eq!(b.text("Short stories/Rain"), "The rain had stopped.");
}

#[test]
fn a_work_is_found_by_its_id_wherever_it_is_and_edits_go_both_ways() {
    let a = vault(1);
    let b = vault(2);
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    sync_fully(&mut a.bundles(), &mut b.bundles());
    // Moved to another Folder in B (as Syncthing or Explorer would), and written in on both sides.
    std::fs::create_dir_all(b.root.join("Drafts")).unwrap();
    std::fs::rename(b.db("Rain"), b.db("Drafts/Rain later")).unwrap();
    a.edit("Rain", |doc| {
        let mut changes = doc.type_text(21, " Then it rained.", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });
    b.edit("Drafts/Rain later", |doc| {
        let mut changes = doc.type_text(0, "Chapter one. ", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });

    sync_fully(&mut a.bundles(), &mut b.bundles());

    let both = "Chapter one. The rain had stopped. Then it rained.";
    assert_eq!(a.text("Rain"), both);
    assert_eq!(b.text("Drafts/Rain later"), both);
    assert!(!b.db("Rain").exists(), "B got a second copy of the Work at its old place");
}

/// Every bundle `from` holds that `to` lacks, made from its own new Changes first.
fn lacking(from: &Vault, to: &Vault) -> Vec<Vec<u8>> {
    let mut sender = from.bundles();
    sender.bundle_new().unwrap();
    sender.lacking(&to.bundles().holds().unwrap()).unwrap()
}

#[test]
fn a_bundle_waits_for_what_it_builds_on_and_writes_nothing_meanwhile() {
    let a = vault(1);
    let b = vault(2);
    let c = vault(3);
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    let from_a = lacking(&a, &c);
    for bundle in &from_a {
        assert_eq!(b.bundles().take_in(bundle).unwrap(), TakeIn::Taken);
    }
    b.edit("Rain", |doc| {
        let mut changes = doc.type_text(21, " Then it rained.", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });
    // B's bundle builds on A's: C gets it first.
    let from_b: Vec<Vec<u8>> = lacking(&b, &c).into_iter().filter(|bundle| !from_a.contains(bundle)).collect();
    assert_eq!(from_b.len(), 1);

    assert_eq!(c.bundles().take_in(&from_b[0]).unwrap(), TakeIn::Waiting);
    assert!(!c.db("Rain").exists(), "a waiting bundle was written");
    assert_eq!(c.bundles().holds().unwrap(), Holdings::new(), "a waiting bundle counts as held");

    assert_eq!(c.bundles().take_in(&from_a[0]).unwrap(), TakeIn::Taken);
    assert_eq!(c.text("Rain"), "The rain had stopped. Then it rained.");
    assert_eq!(c.bundles().take_in(&from_b[0]).unwrap(), TakeIn::AlreadyHad);
    assert_eq!(c.bundles().take_in(&from_a[0]).unwrap(), TakeIn::AlreadyHad);
    assert_eq!(c.text("Rain"), "The rain had stopped. Then it rained.");
}

#[test]
fn a_session_cut_off_anywhere_leaves_every_work_whole_and_the_next_one_finishes() {
    let a = vault(1);
    // Three bundles: Rain, more Rain, then Snow.
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    a.bundles().bundle_new().unwrap();
    a.edit("Rain", |doc| {
        let mut changes = doc.type_text(21, " Then it rained.", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });
    a.bundles().bundle_new().unwrap();
    a.make_work("Snow", "work-snow", "Snow fell.");

    // Every frame is at least 5 bytes (its length, then its kind), so cutting at every 4th byte
    // cuts inside each one at least once.
    let mut cuts = 0;
    for cut in (0..).step_by(4) {
        let b = vault(2);
        let finished = sync_with(&mut a.bundles(), &mut b.bundles(), Some(cut), None);
        let rain = b.db("Rain").exists().then(|| b.text("Rain"));
        assert!(
            matches!(rain.as_deref(), None | Some("The rain had stopped.") | Some("The rain had stopped. Then it rained.")),
            "cut after {cut} bytes, Rain reads {rain:?}"
        );
        let snow = b.db("Snow").exists().then(|| b.text("Snow"));
        assert!(matches!(snow.as_deref(), None | Some("Snow fell.")), "cut after {cut} bytes, Snow reads {snow:?}");

        sync_fully(&mut a.bundles(), &mut b.bundles());
        assert_eq!(b.text("Rain"), "The rain had stopped. Then it rained.", "after a cut after {cut} bytes");
        assert_eq!(b.text("Snow"), "Snow fell.", "after a cut after {cut} bytes");
        if finished == (true, true) {
            break; // the cut came after everything was sent
        }
        cuts += 1;
    }
    assert!(cuts > 25, "only {cuts} places to cut");
}

#[test]
fn a_bundle_in_a_newer_format_is_kept_passed_on_and_reported() {
    let a = vault(1);
    let b = vault(2);
    let c = vault(3);
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    a.make_work("Snow", "work-snow", "Snow fell.");
    let from_a = lacking(&a, &b);
    let (rain, rain_at) = from_a.iter().map(|bundle| Header::decode(bundle).unwrap())
        .find(|(header, _)| header.work == "work-rain").unwrap();
    for bundle in &from_a {
        b.bundles().take_in(bundle).unwrap();
    }
    // A, updated, sends Rain's next Changes in a format B's app doesn't know yet.
    let newer_header = Header {
        format: BUNDLE_FORMAT + 1,
        number: 3,
        builds_on: vec![(a.device, 2)],
        ..rain.clone()
    };
    let newer = newer_header.encode(b"what a newer app writes");

    assert_eq!(b.bundles().take_in(&newer).unwrap(), TakeIn::KeptUnread);
    assert_eq!(b.bundles().problems().unwrap(), vec![SyncProblem { work: "Rain".into(), newer: true }]);
    assert_eq!(b.text("Rain"), "The rain had stopped.");
    assert_eq!(b.bundles().holds().unwrap(), Holdings::from([(a.device, 3)]));

    // A later bundle for Rain may build on what B couldn't read: it's kept unread too. One for
    // another Work is taken in.
    let rain_body = &from_a.iter().find(|bundle| Header::decode(bundle).unwrap().0.work == "work-rain").unwrap()[rain_at..];
    let later = Header { number: 4, builds_on: vec![(a.device, 3)], ..rain.clone() }.encode(rain_body);
    assert_eq!(b.bundles().take_in(&later).unwrap(), TakeIn::KeptUnread);
    b.edit("Snow", |doc| {
        let mut changes = doc.type_text(10, " It settled.", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });

    // C, on B's version of the app, gets everything from B, and passes it on unchanged.
    sync_fully(&mut b.bundles(), &mut c.bundles());
    assert_eq!(c.text("Rain"), "The rain had stopped.");
    assert_eq!(c.text("Snow"), "Snow fell. It settled.");
    assert_eq!(c.bundles().problems().unwrap(), vec![SyncProblem { work: "Rain".into(), newer: true }]);
    let passed_on = c.bundles().lacking(&Holdings::new()).unwrap();
    assert!(passed_on.contains(&newer), "the newer bundle wasn't passed on as it came");
    assert!(passed_on.contains(&later), "the bundle after it wasn't passed on as it came");
}

#[test]
fn vault_db_syncs_like_a_work() {
    let a = vault(1);
    let b = vault(2);
    for (v, name) in [(&a, "Laptop"), (&b, "Phone")] {
        let mut doc = Doc::new(v.device);
        let change = doc.set_device_name_local(name, 1_000);
        storage::save(&v.root.join(sync::VAULT_FILE), &[change], &doc).unwrap();
    }

    sync_fully(&mut a.bundles(), &mut b.bundles());

    for v in [&a, &b] {
        let (_, doc) = storage::load(&v.root.join(sync::VAULT_FILE), v.device).unwrap();
        assert_eq!(doc.device_name(a.device), Some("Laptop"));
        assert_eq!(doc.device_name(b.device), Some("Phone"));
    }
}

#[test]
fn no_text_file_is_sent_each_side_writes_its_own() {
    let a = vault(1);
    let b = vault(2);
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    let write_text_file = |v: &Vault| {
        let db = v.db("Rain");
        let (_, doc) = storage::load(&db, v.device).unwrap();
        storage::write_text_file(&db, &v.root.join("Rain.typ"), &doc, "", 5_000).unwrap();
        std::fs::read(v.root.join("Rain.typ")).unwrap()
    };
    let in_a = write_text_file(&a);

    sync_fully(&mut a.bundles(), &mut b.bundles());

    assert!(!b.root.join("Rain.typ").exists(), "a Text file arrived");
    assert_eq!(std::fs::read(a.root.join("Rain.typ")).unwrap(), in_a, "A's Text file was touched");
    assert_eq!(write_text_file(&b), in_a, "B's own Text file differs from A's");
}

// ---- Any order: several Devices, random Changes of every kind, synced however ----

/// A Change one Device makes in a Work it has.
#[derive(Debug, Clone)]
enum Edit {
    Insert { at: u16, text: String },
    Delete { at: u16, len: u8 },
    Replace { at: u16, len: u8, text: String },
    Move { from: u16, len: u8, to: u16 },
    Revert { pick: u16, deps: bool },
    Restore { pick: u16 },
    Dismiss { pick: u16 },
    Rename { name: u8 },
    Mark,
    Return { pick: u16 },
    Comment { at: u16, len: u8 },
    Reply { pick: u16 },
}

#[derive(Debug, Clone)]
enum Action {
    /// `work` 0 and 1 are Works; 2 is `vault.db`, where only a rename means anything.
    Edit { device: usize, work: usize, edit: Edit },
    /// A sync session, cut off after `cut` bytes from `a` if there's a cut.
    Session { a: usize, b: usize, cut: Option<u16> },
    /// Bundles `from` holds that `to` lacks, taken in one by one in the order picked: some
    /// repeated, some held back.
    Deliver { from: usize, to: usize, picks: Vec<u8> },
}

fn edit() -> impl Strategy<Value = Edit> {
    prop_oneof![
        3 => (any::<u16>(), "[a-z ]{1,5}").prop_map(|(at, text)| Edit::Insert { at, text }),
        2 => (any::<u16>(), 1..4u8).prop_map(|(at, len)| Edit::Delete { at, len }),
        1 => (any::<u16>(), 1..4u8, "[a-zé ]{0,3}").prop_map(|(at, len, text)| Edit::Replace { at, len, text }),
        1 => (any::<u16>(), any::<u8>(), any::<u16>()).prop_map(|(from, len, to)| Edit::Move { from, len, to }),
        1 => (any::<u16>(), any::<bool>()).prop_map(|(pick, deps)| Edit::Revert { pick, deps }),
        1 => any::<u16>().prop_map(|pick| Edit::Restore { pick }),
        1 => any::<u16>().prop_map(|pick| Edit::Dismiss { pick }),
        1 => (0..4u8).prop_map(|name| Edit::Rename { name }),
        1 => Just(Edit::Mark),
        1 => any::<u16>().prop_map(|pick| Edit::Return { pick }),
        1 => (any::<u16>(), 1..6u8).prop_map(|(at, len)| Edit::Comment { at, len }),
        1 => any::<u16>().prop_map(|pick| Edit::Reply { pick }),
    ]
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        6 => (0..3usize, 0..3usize, edit()).prop_map(|(device, work, edit)| Action::Edit { device, work, edit }),
        1 => (0..3usize, 0..3usize, prop::option::of(any::<u16>())).prop_map(|(a, b, cut)| Action::Session { a, b, cut }),
        2 => (0..3usize, 0..3usize, prop::collection::vec(any::<u8>(), 0..8))
            .prop_map(|(from, to, picks)| Action::Deliver { from, to, picks }),
    ]
}

/// Makes `edit` in `doc`, as of `now_ms`: the Changes it made (none if it couldn't apply).
fn make(doc: &mut Doc, known: &[Change], edit: &Edit, now_ms: u64) -> Vec<Change> {
    let n = doc.text().chars().count();
    let pick = |pick: u16, len: usize| (len > 0).then(|| pick as usize % len);
    match edit {
        Edit::Insert { at, text } => vec![doc.insert_local(*at as usize % (n + 1), text, now_ms)],
        Edit::Delete { at, len } if n > 0 => vec![doc.delete_local(*at as usize % n, *len as usize, now_ms)],
        Edit::Replace { at, len, text } if n > 0 => {
            let at = *at as usize % n;
            vec![doc.replace_local(at, (*len as usize).min(n - at), text, now_ms)]
        }
        Edit::Move { from, len, to } if n > 0 => {
            let from = *from as usize % n;
            let len = 1 + *len as usize % (n - from);
            let to = *to as usize % (n + 1);
            if to > from && to < from + len {
                return Vec::new();
            }
            vec![doc.move_local(from, len, to, now_ms)]
        }
        Edit::Revert { pick: p, deps } => pick(*p, known.len())
            .and_then(|i| doc.revert_local(known[i].id, *deps, now_ms)).into_iter().collect(),
        Edit::Restore { pick: p } => pick(*p, known.len())
            .and_then(|i| doc.restore_local(known[i].id, now_ms)).into_iter().collect(),
        Edit::Dismiss { pick: p } => {
            let notices = doc.merge_notices();
            pick(*p, notices.len()).map(|i| doc.dismiss_local(notices[i].key, now_ms)).into_iter().collect()
        }
        Edit::Rename { name } => vec![doc.set_device_name_local(["Laptop", "Phone", "Desk", "Train"][*name as usize], now_ms)],
        Edit::Mark => vec![doc.make_milestone_local("Draft", now_ms)],
        Edit::Return { pick: p } => {
            let milestones = doc.milestones();
            pick(*p, milestones.len())
                .and_then(|i| doc.return_to_milestone_local(milestones[i].id, &[], now_ms)).into_iter().collect()
        }
        Edit::Comment { at, len } if n > 0 => {
            let at = *at as usize % n;
            vec![doc.comment_local(at, (*len as usize).min(n - at), AUTHOR, "note", now_ms)]
        }
        Edit::Reply { pick: p } => {
            let comments = doc.comments();
            pick(*p, comments.len()).map(|i| doc.reply_local(comments[i].id, AUTHOR, "reply", now_ms)).into_iter().collect()
        }
        _ => Vec::new(),
    }
}

/// Where each History is in a Vault folder: Work 0, Work 1, then `vault.db`.
fn histories(v: &Vault) -> [PathBuf; 3] {
    [v.db("Work 0"), v.db("Work 1"), v.root.join(sync::VAULT_FILE)]
}

/// Saves Changes made in Vault `v`, and notes them among every Change made.
fn save(v: &Vault, history: usize, doc: &Doc, changes: Vec<Change>, made: &mut [Vec<Change>; 3]) {
    storage::save(&histories(v)[history], &changes, doc).unwrap();
    made[history].extend(changes);
}

fn run(actions: &[Action]) {
    let mut vaults = [vault(0), vault(1), vault(2)];
    // Every Change made, by History: what one Vault holding them all would have.
    let mut made: [Vec<Change>; 3] = Default::default();
    let mut now_ms = 1_000_000u64;
    // Work 0 starts in Vault 0, Work 1 in Vault 1, and each Vault has its own `vault.db`.
    for history in 0..2 {
        let v = &vaults[history];
        let mut doc = Doc::new(v.device);
        let changes = vec![doc.set_field_local(storage::WORK_RECORD, storage::WORK_ID_FIELD, &format!("work-{history}"), now_ms)];
        save(v, history, &doc, changes, &mut made);
    }
    for v in &vaults {
        let mut doc = Doc::new(v.device);
        let changes = vec![doc.set_device_name_local("New", now_ms)];
        save(v, 2, &doc, changes, &mut made);
    }

    for action in actions {
        now_ms += 1_000;
        match action {
            Action::Edit { device, work, edit } => {
                let v = &vaults[*device];
                let db = &histories(v)[*work];
                if !db.exists() {
                    continue; // this Vault doesn't have the Work yet
                }
                let (known, mut doc) = storage::load(db, v.device).unwrap();
                let edit = if *work == 2 && !matches!(edit, Edit::Rename { .. }) { &Edit::Rename { name: 0 } } else { edit };
                let changes = make(&mut doc, &known, edit, now_ms);
                save(v, *work, &doc, changes, &mut made);
            }
            Action::Session { a, b, cut } => {
                if a != b {
                    let (mut first, mut second) = (vaults[*a].bundles(), vaults[*b].bundles());
                    sync_with(&mut first, &mut second, cut.map(|c| c as usize % 600), None);
                }
            }
            Action::Deliver { from, to, picks } => {
                if from == to {
                    continue;
                }
                let bundles = lacking(&vaults[*from], &vaults[*to]);
                if bundles.is_empty() {
                    continue;
                }
                let mut receiver = vaults[*to].bundles();
                for pick in picks {
                    receiver.take_in(&bundles[*pick as usize % bundles.len()]).unwrap();
                }
            }
        }
    }

    // Then everyone syncs with everyone, twice round.
    for _ in 0..2 {
        for (a, b) in [(0, 1), (1, 2), (0, 2)] {
            let (mut first, mut second) = (vaults[a].bundles(), vaults[b].bundles());
            sync_fully(&mut first, &mut second);
        }
    }

    for (history, all) in made.iter().enumerate() {
        let mut all = all.clone();
        all.sort_by_key(|c| c.order_key());
        let mut one = Doc::new(DeviceId(99));
        one.apply_all(&all);
        let ids: BTreeSet<ChangeId> = all.iter().map(|c| c.id).collect();
        for v in &vaults {
            let (changes, doc) = storage::load(&histories(v)[history], v.device).unwrap();
            assert_eq!(changes.iter().map(|c| c.id).collect::<BTreeSet<_>>(), ids, "History {history} in Vault {:?}", v.device);
            assert_eq!(doc.text(), one.text(), "History {history} in Vault {:?}", v.device);
            for device in 0..3 {
                assert_eq!(doc.device_name(DeviceId(device)), one.device_name(DeviceId(device)));
            }
        }
    }
    let holds = vaults[0].bundles().holds().unwrap();
    for v in &mut vaults {
        assert_eq!(v.bundles().holds().unwrap(), holds, "Vault {:?} holds different bundles", v.device);
        assert_eq!(v.bundles().problems().unwrap(), Vec::new());
    }
}

// Real files and sessions in every case, so few cases; in parts, which run side by side.
macro_rules! in_parts {
    ($($part:ident)*) => {$(
        proptest! {
            #![proptest_config(ProptestConfig::with_cases(10))]

            #[test]
            fn $part(actions in prop::collection::vec(action(), 1..40)) {
                run(&actions);
            }
        }
    )*};
}

in_parts! {
    vault_folders_end_the_same_whatever_order_bundles_arrive_in_1
    vault_folders_end_the_same_whatever_order_bundles_arrive_in_2
    vault_folders_end_the_same_whatever_order_bundles_arrive_in_3
    vault_folders_end_the_same_whatever_order_bundles_arrive_in_4
}

#[test]
fn a_bundle_building_on_changes_that_came_through_syncthing_waits_for_them() {
    let laptop = vault(1);
    let phone = vault(2);
    let desktop = vault(3);
    laptop.make_work("Rain", "work-rain", "The rain had stopped.");
    // Syncthing brings the Work to the phone, which writes on in it.
    std::fs::copy(laptop.db("Rain"), phone.db("Rain")).unwrap();
    phone.edit("Rain", |doc| {
        let mut changes = doc.type_text(21, " Then it rained.", 10_000);
        changes.extend(doc.close_burst(20_000));
        changes
    });
    // The desktop syncs only through Device sync, and hears from the phone first: the phone's
    // bundle doesn't say it builds on the laptop's Changes, since they reached it another way.
    let from_phone = lacking(&phone, &desktop);
    assert_eq!(from_phone.len(), 1);
    assert_eq!(desktop.bundles().take_in(&from_phone[0]).unwrap(), TakeIn::Waiting);
    assert!(!desktop.db("Rain").exists(), "a waiting bundle was written");

    sync_fully(&mut laptop.bundles(), &mut desktop.bundles());
    assert_eq!(desktop.text("Rain"), "The rain had stopped. Then it rained.");
}

#[test]
fn sessions_go_well_while_the_app_saves_and_opens_the_same_works() {
    let (laptop, phone) = (vault(1), vault(2));
    laptop.make_work("Rain", "work-rain", "The rain had stopped.");
    sync_fully(&mut laptop.bundles(), &mut phone.bundles());
    /// Ends the app's threads, also when a check fails.
    struct Done<'a>(&'a std::sync::atomic::AtomicBool);
    impl Drop for Done<'_> {
        fn drop(&mut self) {
            self.0.store(true, std::sync::atomic::Ordering::Relaxed);
        }
    }
    let done = std::sync::atomic::AtomicBool::new(false);
    let running = || !done.load(std::sync::atomic::Ordering::Relaxed);
    let saves = std::thread::scope(|s| {
        // The laptop's app saves what's typed, and makes new Works.
        let saves = s.spawn(|| {
            let mut n = 0;
            while running() {
                laptop.edit("Rain", |doc| {
                    let mut changes = doc.type_text(0, "Drip. ", 10_000 + n);
                    changes.extend(doc.close_burst(10_001 + n));
                    changes
                });
                laptop.make_work(&format!("New {n}"), &format!("work-{n}"), "Snow.");
                n += 1;
            }
            n
        });
        // The phone's app opens the Work again and again.
        let opens = s.spawn(|| while running() {
            storage::load(&phone.db("Rain"), phone.device).expect("opening a Work while a session writes it");
        });
        let ending = Done(&done);
        let mut failed = Vec::new();
        for _ in 0..25 {
            let ((read_a, write_a), (read_b, write_b)) = common::connection(None, None);
            let (mut a, mut b) = (laptop.bundles(), phone.bundles());
            std::thread::scope(|s| {
                let a = s.spawn(move || wrtier::sync::session(&mut a, read_a, write_a).map_err(|e| e.to_string()));
                let b = s.spawn(move || wrtier::sync::session(&mut b, read_b, write_b).map_err(|e| e.to_string()));
                failed.extend(a.join().unwrap().err());
                failed.extend(b.join().unwrap().err());
            });
        }
        drop(ending);
        opens.join().unwrap();
        let saves = saves.join().unwrap();
        assert_eq!(failed, Vec::<String>::new());
        saves
    });
    assert!(saves > 5, "the app saved only {saves} times meanwhile");
    sync_fully(&mut laptop.bundles(), &mut phone.bundles());
    assert_eq!(phone.text("Rain"), laptop.text("Rain"));
    assert_eq!(phone.text(&format!("New {}", saves - 1)), "Snow.");
}
