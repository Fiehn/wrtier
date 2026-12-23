//! Device sync between Devices through iroh (issue 03): real endpoints in one process, reaching
//! each other on this computer only (no relay, addresses given by hand).

use std::path::{Path, PathBuf};
use std::time::Duration;

use device_sync::{Network, Node, Peer, State};
use iroh::address_lookup::MemoryLookup;
use wrtier::doc::Doc;
use wrtier::ids::DeviceId;
use wrtier::storage;
use wrtier::sync::VAULT_FILE;

struct Device {
    _dir: tempfile::TempDir,
    root: PathBuf,
    node: Node,
}

/// A Device with a folder for the Vault and its node running. `vault`: the folder starts as a
/// Vault, with `vault.db`.
async fn device(id: u32, name: &str, lookup: &MemoryLookup, vault: bool) -> Device {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    if vault {
        let mut doc = Doc::new(DeviceId(id));
        let change = doc.set_device_name_local(name, 1_000);
        storage::save(&root.join(VAULT_FILE), &[change], &doc).unwrap();
    }
    let node = Node::start(device_sync::new_key().unwrap(), DeviceId(id), name, Network::Local(lookup.clone())).await.unwrap();
    Device { _dir: dir, root, node }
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

/// Makes a Work at `path` with `text`, as the app does.
fn make_work(root: &Path, device: u32, path: &str, id: &str, text: &str) {
    let mut doc = Doc::new(DeviceId(device));
    let mut changes = vec![doc.set_field_local(storage::WORK_RECORD, storage::WORK_ID_FIELD, id, 2_000)];
    changes.extend(doc.type_text(0, text, 3_000));
    changes.extend(doc.close_burst(4_000));
    storage::save(&root.join(format!("{path}.db")), &changes, &doc).unwrap();
}

/// The text of the Work at `path`, if it's there.
fn text(root: &Path, path: &str) -> Option<String> {
    let db = root.join(format!("{path}.db"));
    db.exists().then(|| storage::load(&db, DeviceId(99)).ok().map(|(_, doc)| doc.text())).flatten()
}

/// Waits until `check` holds, for at most `seconds`.
async fn eventually(seconds: u64, what: &str, check: impl Fn() -> bool) {
    let until = tokio::time::Instant::now() + Duration::from_secs(seconds);
    while !check() {
        assert!(tokio::time::Instant::now() < until, "not within {seconds} s: {what}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

/// Stops the Devices' nodes, so nothing is left reading from a connection when the test's
/// runtime ends (it waits for those threads).
async fn close(devices: &[&Device]) {
    for d in devices {
        within(10, "closing", d.node.close()).await;
    }
}

/// What `future` gives, if it gives it within `seconds`.
async fn within<T>(seconds: u64, what: &str, future: impl std::future::Future<Output = T>) -> T {
    tokio::time::timeout(Duration::from_secs(seconds), future).await.unwrap_or_else(|_| panic!("not within {seconds} s: {what}"))
}

/// `guest` joins the Vault in `host`'s folder through an Invite, which `host`'s Author accepts
/// once asked by the guest's name.
async fn join(host: &Device, guest: &Device, name: &str) {
    host.node.add_vault(&host.root).unwrap();
    let invite = host.node.make_invite(&host.root).unwrap();
    syncthing(&host.root, &guest.root);
    let asks = host.node.clone();
    let name = name.to_string();
    let accepting = tokio::spawn(async move {
        let ask = within(10, "the inviting Device is asked", asks.next_ask()).await.unwrap();
        assert_eq!(ask.asking.name, name);
        ask.answer(true);
    });
    let joined = within(10, "joining", guest.node.join(&invite.link(), &[guest.root.clone()])).await.unwrap();
    assert_eq!(joined, guest.root);
    accepting.await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_change_saved_on_one_device_reaches_the_other_within_seconds() {
    let lookup = MemoryLookup::new();
    let laptop = device(1, "Laptop", &lookup, true).await;
    let phone = device(2, "Phone", &lookup, false).await;
    join(&laptop, &phone, "Phone").await;

    make_work(&laptop.root, 1, "Rain", "work-rain", "The rain had stopped.");

    eventually(5, "the Work reaches the phone", || text(&phone.root, "Rain").as_deref() == Some("The rain had stopped.")).await;
    close(&[&laptop, &phone]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_not_listed_in_the_vault_is_refused() {
    let lookup = MemoryLookup::new();
    let laptop = device(1, "Laptop", &lookup, true).await;
    let phone = device(2, "Phone", &lookup, false).await;
    let stranger = device(3, "Stranger", &lookup, false).await;
    join(&laptop, &phone, "Phone").await;
    // A copy of the Vault's folder, Devices list and all, but no Invite.
    syncthing(&laptop.root, &stranger.root);
    stranger.node.add_vault(&stranger.root).unwrap();

    make_work(&stranger.root, 3, "Snow", "work-snow", "Snow fell.");
    make_work(&laptop.root, 1, "Rain", "work-rain", "The rain had stopped.");

    eventually(5, "the Work reaches the phone", || text(&phone.root, "Rain").is_some()).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(text(&stranger.root, "Rain"), None, "the stranger got the laptop's Work");
    assert_eq!(text(&laptop.root, "Snow"), None, "the laptop took the stranger's Work");
    assert_eq!(text(&phone.root, "Snow"), None, "the phone took the stranger's Work");
    close(&[&laptop, &phone, &stranger]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_device_that_joined_through_one_device_syncs_with_the_others_directly() {
    let lookup = MemoryLookup::new();
    let laptop = device(1, "Laptop", &lookup, true).await;
    let phone = device(2, "Phone", &lookup, false).await;
    let desktop = device(3, "Desktop", &lookup, false).await;
    join(&laptop, &phone, "Phone").await;
    join(&phone, &desktop, "Desktop").await;
    // The laptop hears of the desktop from the phone, then the phone goes away.
    eventually(5, "the laptop lists the desktop", || {
        wrtier::invite::members(&laptop.root).unwrap().iter().any(|m| m.key == desktop.node.key())
    }).await;
    close(&[&phone]).await;

    make_work(&laptop.root, 1, "Rain", "work-rain", "The rain had stopped.");

    eventually(5, "the Work reaches the desktop", || text(&desktop.root, "Rain").as_deref() == Some("The rain had stopped.")).await;
    close(&[&laptop, &desktop]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_state_says_waiting_for_a_device_until_one_is_connected_and_synced() {
    let lookup = MemoryLookup::new();
    let laptop = device(1, "Laptop", &lookup, true).await;
    let phone = device(2, "Phone", &lookup, false).await;
    laptop.node.add_vault(&laptop.root).unwrap();
    eventually(5, "waiting, alone", || laptop.node.status(&laptop.root).state == State::Waiting).await;

    join(&laptop, &phone, "Phone").await;
    make_work(&laptop.root, 1, "Rain", "work-rain", "The rain had stopped.");
    eventually(5, "synced", || {
        let status = laptop.node.status(&laptop.root);
        status.state == State::Synced && status.peers == vec![Peer { device: DeviceId(2), name: "Phone".into(), connected: true }]
    }).await;
    assert_eq!(text(&phone.root, "Rain").as_deref(), Some("The rain had stopped."));

    close(&[&phone]).await;
    eventually(5, "waiting, the phone gone", || {
        let status = laptop.node.status(&laptop.root);
        status.state == State::Waiting && status.peers == vec![Peer { device: DeviceId(2), name: "Phone".into(), connected: false }]
    }).await;
    close(&[&laptop]).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_devices_key_can_be_told_from_its_secret_without_starting_it() {
    let secret = device_sync::new_key().unwrap();
    let node = Node::start(secret, DeviceId(1), "Laptop", Network::Local(MemoryLookup::new())).await.unwrap();
    assert_eq!(device_sync::public_key(&secret), node.key());
    node.close().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_changed_style_or_theme_reaches_the_other_by_itself_and_so_does_its_conflict_copy() {
    let lookup = MemoryLookup::new();
    let laptop = device(1, "Laptop", &lookup, true).await;
    let phone = device(2, "Phone", &lookup, false).await;
    std::fs::create_dir_all(laptop.root.join("styles")).unwrap();
    // Both have the Style already, differing: joining makes a Conflict copy of the older.
    std::fs::write(laptop.root.join("styles/A5.typ"), "the laptop's").unwrap();
    laptop.node.add_vault(&laptop.root).unwrap();
    let invite = laptop.node.make_invite(&laptop.root).unwrap();
    syncthing(&laptop.root, &phone.root);
    std::fs::write(phone.root.join("styles/A5.typ"), "the phone's, later").unwrap();
    let asks = laptop.node.clone();
    let accepting = tokio::spawn(async move { asks.next_ask().await.unwrap().answer(true) });
    within(10, "joining", phone.node.join(&invite.link(), &[phone.root.clone()])).await.unwrap();
    accepting.await.unwrap();
    let styles = |d: &Device| {
        let mut found: Vec<String> = std::fs::read_dir(d.root.join("styles")).unwrap().flatten()
            .filter(|e| !e.file_name().to_string_lossy().starts_with('.'))
            .filter_map(|e| std::fs::read_to_string(e.path()).ok()).collect();
        found.sort();
        found
    };
    eventually(5, "both have both", || styles(&laptop) == ["the laptop's", "the phone's, later"] && styles(&phone) == styles(&laptop)).await;

    // Nothing else changes: the theme alone starts a session.
    std::fs::create_dir_all(phone.root.join("themes")).unwrap();
    std::fs::write(phone.root.join("themes/Sepia.css"), "/* Theme: Sepia, light */").unwrap();
    eventually(5, "the theme reaches the laptop", || laptop.root.join("themes/Sepia.css").exists()).await;
    close(&[&laptop, &phone]).await;
}
