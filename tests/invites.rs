//! Joining a Vault with an Invite (issue 03), between Vault folders over an in-memory
//! connection, with the clock given by hand.

use std::path::{Path, PathBuf};

mod common;

use common::connection;
use wrtier::doc::Doc;
use wrtier::ids::DeviceId;
use wrtier::invite::{self, Asking, Invite, Inviting, Member, ThisDevice};
use wrtier::storage;
use wrtier::sync::{Bundles, VAULT_FILE};

const MINUTE: u64 = 60_000;
const NOW: u64 = 1_800_000_000_000;

struct Device {
    _dir: tempfile::TempDir,
    root: PathBuf,
    me: ThisDevice,
}

/// A Device with a folder for the Vault, empty until something puts the Vault there.
fn device(id: u32, name: &str) -> Device {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let me = ThisDevice {
        device: DeviceId(id),
        name: name.to_string(),
        key: format!("key-of-{name}"),
        address: format!("address-of-{name}"),
    };
    Device { _dir: dir, root, me }
}

/// A Device whose folder is a Vault it made: `vault.db` with its name in it.
fn vault_maker(id: u32, name: &str) -> Device {
    let d = device(id, name);
    let mut doc = Doc::new(d.me.device);
    let change = doc.set_device_name_local(name, NOW - 10 * MINUTE);
    storage::save(&d.root.join(VAULT_FILE), &[change], &doc).unwrap();
    d
}

impl Device {
    fn bundles(&self) -> Bundles {
        Bundles::open(&self.root, self.me.device).unwrap()
    }

    fn members(&self) -> Vec<Member> {
        invite::members(&self.root).unwrap()
    }
}

/// What Syncthing does: copies the Vault's files from one folder to another (Device sync's own
/// file stays where it is).
fn syncthing(from: &Path, to: &Path) {
    for entry in std::fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_string();
        if name.starts_with('.') {
            continue;
        }
        if path.is_dir() {
            std::fs::create_dir_all(to.join(&name)).unwrap();
            syncthing(&path, &to.join(&name));
        } else {
            std::fs::copy(&path, to.join(&name)).unwrap();
        }
    }
}

/// The inviting Device answers while the joining one joins, each on its own thread. `decide`
/// is the Author on the inviting Device. What each side ended with.
fn join(
    inviting: &mut Inviting,
    host: &Device,
    guest: &Device,
    invite: &Invite,
    decide: impl FnOnce(&Asking) -> bool + Send,
    now_ms: u64,
) -> (Result<(), String>, Result<(), String>) {
    let ((read_h, write_h), (read_g, write_g)) = connection(None, None);
    std::thread::scope(|s| {
        let answering = s.spawn(move || {
            invite::answer(inviting, &host.me, read_h, write_h, decide, now_ms).map_err(|e| e.to_string())
        });
        let joining = s.spawn(move || invite::join(&mut guest.bundles(), &guest.me, invite, read_g, write_g).map_err(|e| e.to_string()));
        (answering.join().unwrap(), joining.join().unwrap())
    })
}

fn member(d: &Device) -> Member {
    Member { device: d.me.device, name: d.me.name.clone(), key: d.me.key.clone() }
}

#[test]
fn a_device_holding_the_vaults_folder_joins_it_in_place_once_accepted_by_name() {
    let laptop = vault_maker(1, "Laptop");
    let phone = device(2, "Phone");
    let mut inviting = Inviting::default();
    let invite = inviting.make(&laptop.root, &laptop.me, NOW).unwrap();
    syncthing(&laptop.root, &phone.root); // the phone has the Vault's folder, Vault ID and all

    // The phone opens the link it was given, and finds the Vault among the folders it holds.
    let opened = Invite::parse(&invite.link()).unwrap();
    assert_eq!(invite::find_vault(&[phone.root.clone()], &opened).unwrap(), phone.root);

    let mut asked = None;
    let (answered, joined) = join(&mut inviting, &laptop, &phone, &opened, |asking| {
        asked = Some((asking.name.clone(), asking.vault.clone()));
        true
    }, NOW + MINUTE);
    assert_eq!((answered, joined), (Ok(()), Ok(())));
    assert_eq!(asked, Some(("Phone".to_string(), laptop.root.clone())));

    for d in [&laptop, &phone] {
        assert_eq!(d.members(), vec![member(&laptop), member(&phone)], "the Devices listed on {}", d.me.name);
    }
}

#[test]
fn an_invite_works_once() {
    let laptop = vault_maker(1, "Laptop");
    let phone = device(2, "Phone");
    let tablet = device(3, "Tablet");
    let mut inviting = Inviting::default();
    let invite = inviting.make(&laptop.root, &laptop.me, NOW).unwrap();
    syncthing(&laptop.root, &phone.root);
    syncthing(&laptop.root, &tablet.root);
    let (answered, joined) = join(&mut inviting, &laptop, &phone, &invite, |_| true, NOW + MINUTE);
    assert_eq!((answered, joined), (Ok(()), Ok(())));

    let (answered, joined) = join(&mut inviting, &laptop, &tablet, &invite, |_| panic!("asked about a used Invite"), NOW + 2 * MINUTE);
    assert!(answered.is_err());
    assert_eq!(joined, Err("This Invite was used already. Make a new one on the inviting Device.".to_string()));
    assert_eq!(laptop.members(), vec![member(&laptop), member(&phone)]);
}

#[test]
fn an_invite_stops_working_after_15_minutes() {
    let laptop = vault_maker(1, "Laptop");
    let phone = device(2, "Phone");
    let mut inviting = Inviting::default();
    let invite = inviting.make(&laptop.root, &laptop.me, NOW).unwrap();
    syncthing(&laptop.root, &phone.root);

    let (answered, joined) = join(&mut inviting, &laptop, &phone, &invite, |_| panic!("asked about an expired Invite"), NOW + 15 * MINUTE + 1);
    assert!(answered.is_err());
    assert_eq!(joined, Err("This Invite expired: it works for 15 minutes. Make a new one on the inviting Device.".to_string()));
    assert_eq!(laptop.members(), vec![member(&laptop)]);
}

#[test]
fn a_device_declined_on_the_inviting_device_is_told_so_and_not_listed() {
    let laptop = vault_maker(1, "Laptop");
    let phone = device(2, "Phone");
    let mut inviting = Inviting::default();
    let invite = inviting.make(&laptop.root, &laptop.me, NOW).unwrap();
    syncthing(&laptop.root, &phone.root);

    let (answered, joined) = join(&mut inviting, &laptop, &phone, &invite, |_| false, NOW + MINUTE);
    assert_eq!(answered, Ok(()));
    assert_eq!(joined, Err("“Laptop” didn't accept this Device.".to_string()));
    assert_eq!(laptop.members(), vec![member(&laptop)]);
}

#[test]
fn a_device_without_the_vaults_folder_is_told_joining_fresh_isnt_possible_yet() {
    let laptop = vault_maker(1, "Laptop");
    let mut inviting = Inviting::default();
    let invite = inviting.make(&laptop.root, &laptop.me, NOW).unwrap();
    // The phone has another Vault, and an empty folder.
    let other = vault_maker(2, "Phone");
    Inviting::default().make(&other.root, &other.me, NOW).unwrap();
    let empty = device(2, "Phone");

    let found = invite::find_vault(&[other.root.clone(), empty.root.clone()], &invite);
    assert_eq!(
        found.map_err(|e| e.to_string()),
        Err("This Device doesn't hold that Vault's folder yet, and joining a Vault fresh isn't possible yet. \
             Bring its folder here first (with Syncthing, for example), open it in wrtier, then open the Invite again."
            .to_string())
    );
}

/// The `.db` files in a folder and below it, by path from it.
fn histories(root: &Path) -> Vec<String> {
    let mut found = Vec::new();
    for entry in walk(root) {
        let relative = entry.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
        if relative.ends_with(".db") && !relative.starts_with('.') {
            found.push(relative);
        }
    }
    found.sort();
    found
}

fn walk(folder: &Path) -> Vec<PathBuf> {
    let mut all = Vec::new();
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            all.extend(walk(&path));
        } else {
            all.push(path);
        }
    }
    all
}

#[test]
fn joining_through_one_device_introduces_the_newcomer_to_the_others_and_uses_its_folder_in_place() {
    let laptop = vault_maker(1, "Laptop");
    let phone = device(2, "Phone");
    let desktop = device(3, "Desktop");
    // A Work, on every Device through Syncthing.
    let mut doc = Doc::new(laptop.me.device);
    let mut changes = vec![doc.set_field_local(storage::WORK_RECORD, storage::WORK_ID_FIELD, "work-rain", NOW)];
    changes.extend(doc.type_text(0, "The rain had stopped.", NOW));
    changes.extend(doc.close_burst(NOW + 1));
    std::fs::create_dir_all(laptop.root.join("Stories")).unwrap();
    storage::save(&laptop.root.join("Stories/Rain.db"), &changes, &doc).unwrap();
    let mut from_laptop = Inviting::default();
    let invite = from_laptop.make(&laptop.root, &laptop.me, NOW).unwrap();
    syncthing(&laptop.root, &phone.root);
    syncthing(&laptop.root, &desktop.root);
    let (answered, joined) = join(&mut from_laptop, &laptop, &phone, &invite, |_| true, NOW + MINUTE);
    assert_eq!((answered, joined), (Ok(()), Ok(())));

    // The desktop joins through the phone.
    let mut from_phone = Inviting::default();
    let invite = from_phone.make(&phone.root, &phone.me, NOW + 2 * MINUTE).unwrap();
    let (answered, joined) = join(&mut from_phone, &phone, &desktop, &invite, |_| true, NOW + 3 * MINUTE);
    assert_eq!((answered, joined), (Ok(()), Ok(())));

    // The laptop learns of it the next time it syncs with the phone.
    let ((read_l, write_l), (read_p, write_p)) = connection(None, None);
    std::thread::scope(|s| {
        let (mut l, mut p) = (laptop.bundles(), phone.bundles());
        let left = s.spawn(move || wrtier::sync::session(&mut l, read_l, write_l).map(|_| ()).map_err(|e| e.to_string()));
        let right = s.spawn(move || wrtier::sync::session(&mut p, read_p, write_p).map(|_| ()).map_err(|e| e.to_string()));
        assert_eq!((left.join().unwrap(), right.join().unwrap()), (Ok(()), Ok(())));
    });
    let everyone = vec![member(&laptop), member(&phone), member(&desktop)];
    assert_eq!(laptop.members(), everyone);
    assert_eq!(desktop.members(), everyone);

    for d in [&laptop, &phone, &desktop] {
        assert_eq!(histories(&d.root), vec!["Stories/Rain.db", "vault.db"], "the files on {}", d.me.name);
    }
}
