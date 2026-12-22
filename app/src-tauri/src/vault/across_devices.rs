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
