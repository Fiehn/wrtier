//! Works keep their place by ID across Devices (issue 04): two Vault folders kept the same by
//! Device sync, each opened by the app on its own Device.

use super::*;
use crate::work::{Op, Origin};
use std::net::{TcpListener, TcpStream};
use wrtier::sync::{self, Bundles};

fn typing(from: usize, text: &str) -> Op {
    Op::Type { from, to: from, text: text.into(), origin: Origin::Input }
}

/// A Device with its own Vault folder.
struct Device {
    _dir: tempfile::TempDir,
    vault: Vault,
}

fn device(n: u32) -> Device {
    let dir = tempfile::tempdir().unwrap();
    let recovery = dir.path().join(".recovery");
    let Opened::Vault(vault) = Vault::open(dir.path(), DeviceId(n), true, &recovery).unwrap() else { panic!() };
    Device { _dir: dir, vault }
}

/// A sync session between two Devices' Vault folders, over a local connection. Then each app
/// notices what arrived, as its file watcher would make it.
fn sync(a: &mut Device, b: &mut Device, now_ms: u64) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let (mut first, mut second) = (Bundles::open(&a.vault.root, a.vault.device).unwrap(), Bundles::open(&b.vault.root, b.vault.device).unwrap());
    std::thread::scope(|s| {
        let left = s.spawn(move || {
            let stream = TcpStream::connect(address).unwrap();
            sync::session(&mut first, stream.try_clone().unwrap(), stream).unwrap();
        });
        let (stream, _) = listener.accept().unwrap();
        sync::session(&mut second, stream.try_clone().unwrap(), stream).unwrap();
        left.join().unwrap();
    });
    for device in [a, b] {
        device.vault.list(now_ms);
        device.vault.tick(now_ms);
    }
}

fn works(vault: &mut Vault, now_ms: u64) -> Vec<String> {
    vault.list(now_ms).entries.into_iter().map(|e| e.id).collect()
}

#[test]
fn a_work_renamed_on_one_device_is_renamed_on_another_and_its_tab_follows() {
    let mut laptop = device(1);
    let mut phone = device(2);
    laptop.vault.create_work("Short stories/Rain", 1_000).unwrap();
    laptop.vault.edit("Short stories/Rain", vec![typing(0, "The rain had stopped.")], 2_000).unwrap();
    laptop.vault.close_work("Short stories/Rain", 3_000);
    sync(&mut laptop, &mut phone, 4_000);
    phone.vault.open_work("Short stories/Rain", 5_000).unwrap();

    laptop.vault.rename_work("Short stories/Rain", "Short stories/After the rain", 6_000).unwrap();
    sync(&mut laptop, &mut phone, 7_000);

    assert_eq!(works(&mut phone.vault, 8_000), vec!["Short stories/After the rain".to_string()]);
    assert!(phone.vault.works.contains_key("Short stories/After the rain"), "the phone's tab didn't follow");
    assert_eq!(phone.vault.work_text("Short stories/After the rain", 9_000).unwrap().0, "The rain had stopped.");
}

/// A Work with some text, made on `device` and closed.
fn written(device: &mut Device, id: &str, text: &str, now_ms: u64) {
    device.vault.create_work(id, now_ms).unwrap();
    device.vault.edit(id, vec![typing(0, text)], now_ms + 1).unwrap();
    device.vault.close_work(id, now_ms + 2);
}

#[test]
fn a_work_renamed_on_one_device_and_trashed_on_another_is_in_the_trash_under_its_new_name() {
    let mut laptop = device(1);
    let mut phone = device(2);
    written(&mut laptop, "Short stories/Rain", "The rain had stopped.", 1_000);
    sync(&mut laptop, &mut phone, 2_000);

    // Both offline.
    laptop.vault.rename_work("Short stories/Rain", "Short stories/After the rain", 3_000).unwrap();
    phone.vault.trash_work("Short stories/Rain", 4_000).unwrap();
    sync(&mut laptop, &mut phone, 5_000);
    sync(&mut laptop, &mut phone, 6_000);

    for device in [&mut laptop, &mut phone] {
        assert!(works(&mut device.vault, 7_000).is_empty(), "still out of the trash");
        assert_eq!(device.vault.list_trash(), vec![TrashedWork { id: "Short stories/After the rain".into(), name: "After the rain".into() }]);
    }
}

#[test]
fn two_works_given_the_same_name_offline_both_stay_and_the_later_gets_a_free_name() {
    let mut laptop = device(1);
    let mut phone = device(2);
    written(&mut laptop, "Rain", "Made on the laptop.", 1_000);
    written(&mut phone, "Rain", "Made on the phone, later.", 2_000);
    sync(&mut laptop, &mut phone, 3_000);
    sync(&mut laptop, &mut phone, 4_000);

    for device in [&mut laptop, &mut phone] {
        assert_eq!(works(&mut device.vault, 5_000), vec!["Rain".to_string(), "Rain (2)".to_string()]);
        assert_eq!(device.vault.open_work("Rain", 6_000).unwrap().text, "Made on the laptop.");
        assert_eq!(device.vault.open_work("Rain (2)", 6_000).unwrap().text, "Made on the phone, later.");
    }
}

#[test]
fn a_folder_hidden_and_coloured_on_one_device_stays_so_when_renamed_meanwhile_on_another() {
    let mut laptop = device(1);
    let mut phone = device(2);
    written(&mut laptop, "Drafts/Rain", "The rain had stopped.", 1_000);
    laptop.vault.create_folder("Drafts/Old", 1_500).unwrap();
    sync(&mut laptop, &mut phone, 2_000);

    // Both offline.
    laptop.vault.set_folder_hidden("Drafts", true, 3_000).unwrap();
    laptop.vault.set_folder_colour("Drafts/Old", "teal", 3_000).unwrap();
    phone.vault.rename_folder("Drafts", "Novel", 4_000).unwrap();
    sync(&mut laptop, &mut phone, 5_000);
    sync(&mut laptop, &mut phone, 6_000);

    for device in [&mut laptop, &mut phone] {
        let listing = device.vault.list(7_000);
        assert_eq!(listing.folders, vec!["Novel".to_string(), "Novel/Old".to_string()]);
        assert_eq!(listing.hidden, vec!["Novel".to_string()]);
        assert_eq!(listing.colours.folders.into_iter().collect::<Vec<_>>(), vec![("Novel/Old".to_string(), "teal".to_string())]);
    }
}

/// A PNG that says it's 10,000 by 6,000 pixels: more than Device sync carries.
fn vast() -> Vec<u8> {
    let mut png = include_bytes!("../../test-pictures/red.png").to_vec();
    png[16..20].copy_from_slice(&10_000u32.to_be_bytes());
    png[20..24].copy_from_slice(&6_000u32.to_be_bytes());
    png
}

/// The warnings a Work's pages come with.
fn warnings(vault: &mut Vault, id: &str, now_ms: u64) -> Vec<String> {
    let (body, header) = vault.typeset_input(id, None, now_ms).unwrap();
    let compiled = crate::typeset::Typesetter::new(false).compile("x", Path::new("none"), &header, body);
    assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
    compiled.warnings.into_iter().map(|w| w.message).collect()
}

/// "Rain" on the laptop, with an Image "map.png" given the picture `bytes`.
fn with_a_picture(laptop: &mut Device, bytes: &[u8]) {
    laptop.vault.set_device_name("Laptop", 500).unwrap();
    laptop.vault.create_work("Rain", 1_000).unwrap();
    let kept = laptop.vault.keep_picture("Rain", "map.png", bytes).unwrap();
    laptop.vault.edit("Rain", vec![Op::SetImage { name: kept.name, hash: kept.hash }, typing(0, "#image(\"map.png\")\n")], 2_000).unwrap();
    laptop.vault.close_work("Rain", 3_000);
}

#[test]
fn a_picture_too_large_to_sync_is_said_to_be_so_and_which_device_has_it() {
    let (mut laptop, mut phone) = (device(1), device(2));
    with_a_picture(&mut laptop, &vast());
    sync(&mut laptop, &mut phone, 4_000);
    phone.vault.open_work("Rain", 5_000).unwrap();
    assert_eq!(warnings(&mut phone.vault, "Rain", 6_000),
               ["The picture \"map.png\" is too large to sync (larger than 50 megapixels). It's on Laptop. A grey box stands in for it."]);
}

#[test]
fn a_picture_that_hasnt_arrived_is_said_to_be_missing_from_the_device_that_gave_it() {
    let (mut laptop, mut phone) = (device(1), device(2));
    let red = include_bytes!("../../test-pictures/red.png");
    with_a_picture(&mut laptop, red);
    let hash = wrtier::images::hash_of(red);
    storage::drop_pictures(&laptop.vault.root.join("Rain.db"), &[hash]).unwrap();
    sync(&mut laptop, &mut phone, 4_000);
    phone.vault.open_work("Rain", 5_000).unwrap();
    assert_eq!(warnings(&mut phone.vault, "Rain", 6_000),
               ["The picture \"map.png\" hasn't arrived from Laptop yet. A grey box stands in for it."]);
}

/// Lists both Devices in the Vault's Device sync, as an Invite does.
fn join(a: &mut Device, b: &mut Device, now_ms: u64) {
    for (device, name) in [(&*a, "Laptop"), (&*b, "Phone")] {
        let me = wrtier::invite::ThisDevice { device: device.vault.device, name: name.into(), key: format!("key of {name}"), address: String::new() };
        wrtier::invite::Inviting::default().make(&device.vault.root, &me, now_ms).unwrap();
    }
    sync(a, b, now_ms + 1);
}

#[test]
fn a_picture_too_large_to_sync_is_said_to_be_so_when_added_if_there_are_devices_to_sync_with() {
    let (mut laptop, mut phone) = (device(1), device(2));
    laptop.vault.create_work("Rain", 1_000).unwrap();
    assert_eq!(laptop.vault.keep_picture("Rain", "map.png", &vast()).unwrap().wont_sync, None, "there's no other Device");

    join(&mut laptop, &mut phone, 2_000);
    let kept = laptop.vault.keep_picture("Rain", "map.png", &vast()).unwrap();
    assert_eq!(kept.wont_sync.as_deref(), Some("larger than 50 megapixels"));
    let small = include_bytes!("../../test-pictures/red.png");
    assert_eq!(laptop.vault.keep_picture("Rain", "small.png", small).unwrap().wont_sync, None);
}

#[test]
fn a_theme_too_large_to_sync_is_said_to_be_so_when_imported_if_there_are_devices_to_sync_with() {
    let (mut laptop, mut phone) = (device(1), device(2));
    let folder = tempfile::tempdir().unwrap();
    let theme = folder.path().join("sepia.css");
    std::fs::write(&theme, format!("/* Theme: Sepia, light */\n/*{}*/", "x".repeat(1 << 20))).unwrap();
    let wont_sync = |vault: &Vault| match vault.import_theme(&theme, true).unwrap() {
        crate::themes::Imported::Imported { wont_sync, .. } => wont_sync,
        exists => panic!("{exists:?}"),
    };
    assert_eq!(wont_sync(&laptop.vault), None, "there's no other Device");
    join(&mut laptop, &mut phone, 2_000);
    assert_eq!(wont_sync(&laptop.vault).as_deref(), Some("larger than 1 MiB"));
}

#[test]
fn what_a_newer_app_sent_is_a_sync_problem_that_updating_fixes() {
    let mut phone = device(2);
    let header = sync::Header {
        format: sync::BUNDLE_FORMAT + 1, device: DeviceId(1), number: 1, builds_on: Vec::new(), work: "work-rain".into(), path: "Short stories/Rain".into(),
    };
    Bundles::open(&phone.vault.root, DeviceId(2)).unwrap().take_in(&header.encode(b"something new")).unwrap();
    assert_eq!(phone.vault.list(1_000).problems, [SyncProblem {
        path: "Short stories/Rain".into(), reason: "sent by a newer version of the app".into(), newer: true,
    }]);
}

#[test]
fn a_conflict_copy_of_a_theme_or_font_is_a_sync_problem() {
    let mut phone = device(2);
    for (folder, file) in [("themes", "sepia.css"), ("themes", "sepia.sync-conflict-20261222-101500-LAPTOP1.css"),
                           ("fonts", "Garamond.ttf"), ("fonts", "Garamond.sync-conflict-20261222-101500-LAPTOP1.ttf")] {
        std::fs::create_dir_all(phone.vault.root.join(folder)).unwrap();
        std::fs::write(phone.vault.root.join(folder).join(file), file).unwrap();
    }
    let problems: Vec<(String, String)> = phone.vault.list(1_000).problems.into_iter().map(|p| (p.path, p.reason)).collect();
    assert_eq!(problems, [
        ("fonts/Garamond.sync-conflict-20261222-101500-LAPTOP1.ttf".to_string(), "another version of Garamond.ttf: delete the one you don't want".to_string()),
        ("themes/sepia.sync-conflict-20261222-101500-LAPTOP1.css".to_string(), "another version of sepia.css: delete the one you don't want".to_string()),
    ]);
}

#[test]
fn a_style_edited_on_one_device_shows_on_the_others_pages() {
    let (mut laptop, mut phone) = (device(1), device(2));
    written(&mut laptop, "Rain", "The rain had stopped.", 1_000);
    sync(&mut laptop, &mut phone, 2_000);
    phone.vault.open_work("Rain", 3_000).unwrap();
    phone.vault.library_changed();
    let look = laptop.vault.root.join("styles/Book text.typ");
    std::fs::write(&look, "// Style: Book text\n\n#set text(size: 31pt)\n").unwrap();
    sync(&mut laptop, &mut phone, 4_000);
    assert!(phone.vault.library_changed(), "the phone's app doesn't notice");
    let (_, header) = phone.vault.typeset_input("Rain", None, 6_000).unwrap();
    assert!(header.text.contains("31pt"), "the pages use the Style as it was: {}", header.text);
}

#[test]
fn an_image_added_on_one_device_shows_on_the_others_pages() {
    let (mut laptop, mut phone) = (device(1), device(2));
    let red = include_bytes!("../../test-pictures/red.png");
    with_a_picture(&mut laptop, red);
    sync(&mut laptop, &mut phone, 4_000);
    phone.vault.open_work("Rain", 5_000).unwrap();
    assert_eq!(warnings(&mut phone.vault, "Rain", 6_000), Vec::<String>::new());
    let (_, header) = phone.vault.typeset_input("Rain", None, 6_000).unwrap();
    assert_eq!(&header.images.get("map.png").unwrap().bytes[..], red);
}
