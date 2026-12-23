//! Pictures (issue 08, ADR 0021): a Work's current pictures travel with the Changes that use
//! them, and its Past pictures follow, between Vault folders over an in-memory connection.

mod common;

use common::{sync_fully, sync_with, vault, Vault};
use proptest::prelude::*;
use wrtier::change::{image_record, IMAGE_FIELD};
use wrtier::doc::Doc;
use wrtier::files::NotSynced;
use wrtier::ids::DeviceId;
use wrtier::images::{self, ImageValue};
use wrtier::storage;
use wrtier::sync::MissingPicture;

/// A PNG of this many pixels, told apart by `n`. Only its header is real.
fn png(width: u32, height: u32, n: usize) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 6, 0, 0, 0, 0, 0, 0, 0]);
    bytes.extend(format!("picture {n}").bytes());
    bytes
}

fn picture(n: usize) -> Vec<u8> {
    png(10, 10, n)
}

/// Gives the Image `name` a picture (or deletes it), then keeps the History file to its current
/// pictures, as the app does.
fn give(v: &Vault, work: &str, name: &str, bytes: Option<&[u8]>, now_ms: u64) {
    let db = v.db(work);
    let value = bytes.map(|b| ImageValue::of(name, b).unwrap());
    if let (Some(value), Some(bytes)) = (&value, bytes) {
        storage::put_picture(&db, &value.hash, bytes).unwrap();
    }
    v.edit(work, |doc| vec![doc.set_field_local(&image_record(name), IMAGE_FIELD, &value.map(|v| v.to_value()).unwrap_or_default(), now_ms)]);
    settle(v, work);
}

fn settle(v: &Vault, work: &str) {
    let db = v.db(work);
    let (_, doc) = storage::load(&db, v.device).unwrap();
    images::settle(&db, &doc).unwrap();
}

fn doc(v: &Vault, work: &str) -> Doc {
    storage::load(&v.db(work), v.device).unwrap().1
}

/// The picture the Image `name` shows, if it's here; never a stand-in.
fn shown(v: &Vault, work: &str, name: &str) -> Option<Vec<u8>> {
    let doc = doc(v, work);
    let value = images::image_of(&doc, name)?;
    images::picture_for(&v.db(work), &doc, &value).filter(|p| !p.stand_in).map(|p| p.bytes)
}

/// The Past pictures of a Work, by file name.
fn past(v: &Vault, work: &str) -> Vec<String> {
    let entries = std::fs::read_dir(images::past_dir(&v.db(work))).into_iter().flatten().flatten();
    let mut names: Vec<String> = entries.map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    names.sort();
    names
}

fn sync(a: &Vault, b: &Vault) {
    sync_fully(&mut a.bundles(), &mut b.bundles());
}

/// Two Vaults with the Work Rain, whose Image `map.png` has picture 1.
fn with_a_map() -> (Vault, Vault) {
    let (a, b) = (vault(1), vault(2));
    a.make_work("Rain", "work-rain", "#image(\"map.png\")");
    give(&a, "Rain", "map.png", Some(&picture(1)), 10_000);
    (a, b)
}

#[test]
fn an_image_arrives_with_its_picture_and_no_copies_are_sent() {
    let (a, b) = with_a_map();
    std::fs::create_dir_all(images::images_dir(&a.db("Rain"))).unwrap();
    std::fs::write(images::images_dir(&a.db("Rain")).join("map.png"), picture(1)).unwrap();
    sync(&a, &b);
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(1)));
    assert!(!images::images_dir(&b.db("Rain")).exists(), "the copy written for the Text file was sent");
}

#[test]
fn a_change_never_arrives_before_the_picture_it_uses_wherever_a_session_is_cut() {
    let (a, _) = with_a_map();
    a.bundles().bundle_new().unwrap();
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    let mut cuts = 0;
    for cut in (0..).step_by(7) {
        let b = vault(2);
        let finished = sync_with(&mut a.bundles(), &mut b.bundles(), Some(cut), None);
        if b.db("Rain").exists() && images::image_of(&doc(&b, "Rain"), "map.png").is_some() {
            assert!(shown(&b, "Rain", "map.png").is_some(), "cut after {cut} bytes, the Work names a picture it doesn't have");
        }
        sync(&a, &b);
        assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(2)), "after a cut after {cut} bytes");
        if finished == (true, true) {
            break;
        }
        cuts += 1;
    }
    assert!(cuts > 25, "only {cuts} places to cut");
}

#[test]
fn a_replaced_picture_becomes_a_past_picture_on_both() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(2)));
    assert_eq!(past(&a, "Rain").len(), 1);
    assert_eq!(past(&b, "Rain"), past(&a, "Rain"));
    assert_eq!(storage::picture_hashes(&b.db("Rain")).unwrap(), [images::hash_of(&picture(2))]);

    // A Device that joins later gets the Past picture too.
    let c = vault(3);
    sync(&b, &c);
    assert_eq!(past(&c, "Rain"), past(&a, "Rain"));
}

#[test]
fn a_past_picture_deleted_on_one_device_is_deleted_on_all_and_doesnt_come_back() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    std::fs::remove_file(images::past_dir(&a.db("Rain")).join(&past(&a, "Rain")[0])).unwrap();
    sync(&a, &b);
    settle(&b, "Rain");
    sync(&a, &b);
    assert_eq!(past(&a, "Rain"), Vec::<String>::new());
    assert_eq!(past(&b, "Rain"), Vec::<String>::new());
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(2)));
}

#[test]
fn a_past_picture_deleted_before_another_device_set_its_own_aside_stays_deleted() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    a.bundles().bundle_new().unwrap();
    sync(&a, &vault(3)); // A has looked at its Past pictures
    std::fs::remove_file(images::past_dir(&a.db("Rain")).join(&past(&a, "Rain")[0])).unwrap();
    // B hears of the replacing and the deletion at once.
    sync(&a, &b);
    settle(&b, "Rain");
    sync(&a, &b);
    assert_eq!(past(&a, "Rain"), Vec::<String>::new());
    assert_eq!(past(&b, "Rain"), Vec::<String>::new());
}

#[test]
fn a_picture_brought_back_is_never_lost_on_the_other_device() {
    let (a, b) = with_a_map();
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    // As a Revert does: the Past picture is current again, and leaves the folder.
    let first = ImageValue::of("map.png", &picture(1)).unwrap();
    a.edit("Rain", |doc| vec![doc.set_field_local(&image_record("map.png"), IMAGE_FIELD, &first.to_value(), 30_000)]);
    settle(&a, "Rain");
    sync(&a, &b);
    for v in [&a, &b] {
        assert_eq!(shown(v, "Rain", "map.png"), Some(picture(1)));
        assert_eq!(past(v, "Rain"), [images::past_file_name(&ImageValue::of("map.png", &picture(2)).unwrap(), 20_000)]);
    }
}

#[test]
fn an_image_deleted_on_one_device_leaves_a_past_picture_on_both() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&b, "Rain", "map.png", None, 20_000);
    sync(&a, &b);
    assert_eq!(past(&a, "Rain").len(), 1);
    assert_eq!(past(&a, "Rain"), past(&b, "Rain"));
    assert_eq!(storage::picture_hashes(&a.db("Rain")).unwrap(), Vec::<String>::new());
}

#[test]
fn a_revert_that_brings_back_a_picture_the_other_device_lacks_says_its_missing_until_its_here() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    // B's own Past picture is gone, and A hasn't heard.
    std::fs::remove_file(images::past_dir(&b.db("Rain")).join(&past(&b, "Rain")[0])).unwrap();
    let replacing = storage::load(&a.db("Rain"), a.device).unwrap().0.into_iter().max_by_key(|c| c.order_key()).unwrap();
    a.edit("Rain", |doc| doc.revert_local(replacing.id, false, 30_000).into_iter().collect());
    settle(&a, "Rain");
    assert_eq!(shown(&a, "Rain", "map.png"), Some(picture(1)));
    sync(&a, &b);
    sync(&a, &b);
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(1)));
    assert_eq!(b.bundles().missing_pictures().unwrap(), []);
}

#[test]
fn past_pictures_follow_a_work_wherever_it_is() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    // B has the Work somewhere else (it was moved, and A hasn't heard yet).
    std::fs::create_dir_all(b.root.join("Drafts")).unwrap();
    std::fs::rename(b.db("Rain"), b.db("Drafts/Rain")).unwrap();
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    assert_eq!(past(&b, "Drafts/Rain"), past(&a, "Rain"));
    assert!(!images::images_dir(&b.db("Rain")).exists());
    // Moved in A too, its Past pictures aren't taken for deleted.
    std::fs::create_dir_all(a.root.join("Drafts")).unwrap();
    std::fs::rename(a.db("Rain"), a.db("Drafts/Rain")).unwrap();
    std::fs::rename(images::images_dir(&a.db("Rain")), images::images_dir(&a.db("Drafts/Rain"))).unwrap();
    sync(&a, &b);
    assert_eq!(past(&a, "Drafts/Rain").len(), 1);
    assert_eq!(past(&b, "Drafts/Rain"), past(&a, "Drafts/Rain"));
}

#[test]
fn a_change_whose_picture_is_too_large_arrives_without_it_and_says_who_has_it() {
    let (a, b, c) = (vault(1), vault(2), vault(3));
    a.make_work("Rain", "work-rain", "#image(\"map.png\")");
    let large = png(10_000, 5_001, 1);
    give(&a, "Rain", "map.png", Some(&large), 10_000);
    sync(&a, &b);
    assert_eq!(b.text("Rain"), "#image(\"map.png\")");
    assert_eq!(shown(&b, "Rain", "map.png"), None);
    let missing = vec![MissingPicture {
        work: "Rain".into(),
        name: "map.png".into(),
        hash: images::hash_of(&large),
        from: DeviceId(1),
        reason: Some("larger than 50 megapixels".into()),
    }];
    assert_eq!(b.bundles().missing_pictures().unwrap(), missing);
    assert_eq!(a.bundles().missing_pictures().unwrap(), []);
    assert_eq!(a.bundles().not_synced().unwrap(), [NotSynced { path: "Rain.images/map.png".into(), reason: "larger than 50 megapixels".into() }]);
    // Passed on by a Device that hasn't got it either.
    sync(&b, &c);
    assert_eq!(c.bundles().missing_pictures().unwrap(), missing);

    // Replaced by a smaller one, all is well; the large one stays a Past picture where it is.
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    sync(&a, &b);
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(2)));
    assert_eq!(b.bundles().missing_pictures().unwrap(), []);
    assert_eq!((past(&a, "Rain").len(), past(&b, "Rain").len()), (1, 0));
}

#[test]
fn a_picture_missing_for_another_reason_is_asked_for_until_some_device_has_it() {
    let (a, b, c) = (vault(1), vault(2), vault(3));
    a.make_work("Rain", "work-rain", "#image(\"map.png\")");
    give(&a, "Rain", "map.png", Some(&picture(1)), 10_000);
    sync(&a, &c);
    let hash = images::hash_of(&picture(1));
    storage::drop_pictures(&a.db("Rain"), &[hash.clone()]).unwrap(); // lost on A
    sync(&a, &b);
    assert_eq!(shown(&b, "Rain", "map.png"), None);
    assert_eq!(b.bundles().missing_pictures().unwrap(), [MissingPicture { work: "Rain".into(), name: "map.png".into(), hash, from: DeviceId(1), reason: None }]);
    sync(&b, &c);
    assert_eq!(shown(&b, "Rain", "map.png"), Some(picture(1)));
    assert_eq!(b.bundles().missing_pictures().unwrap(), []);
}

#[test]
fn two_pictures_given_to_one_image_at_once_both_stay() {
    let (a, b) = with_a_map();
    sync(&a, &b);
    give(&a, "Rain", "map.png", Some(&picture(2)), 20_000);
    give(&b, "Rain", "map.png", Some(&picture(3)), 30_000);
    sync(&a, &b);
    sync(&a, &b);
    for v in [&a, &b] {
        assert_eq!(shown(v, "Rain", "map.png"), Some(picture(3)), "the later one wins");
        assert_eq!(past(v, "Rain").len(), 2);
        assert_eq!(doc(v, "Rain").merge_notices().len(), 1);
    }
}

// ---- Any order ----

#[derive(Debug, Clone)]
enum Action {
    Give { device: usize, name: usize, picture: Option<usize> },
    DeletePast { device: usize, pick: u8 },
    Session { a: usize, b: usize, cut: Option<u16> },
}

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        4 => (0..3usize, 0..2usize, prop::option::weighted(0.8, 0..5usize)).prop_map(|(device, name, picture)| Action::Give { device, name, picture }),
        1 => (0..3usize, any::<u8>()).prop_map(|(device, pick)| Action::DeletePast { device, pick }),
        3 => (0..3usize, 0..3usize, prop::option::weighted(0.4, any::<u16>())).prop_map(|(a, b, cut)| Action::Session { a, b, cut }),
    ]
}

const NAMES: [&str; 2] = ["map.png", "cover.png"];

fn run(actions: &[Action]) {
    let vaults = [vault(0), vault(1), vault(2)];
    vaults[0].make_work("Rain", "work-rain", "Rain.");
    let mut deleted = false;
    let mut now_ms = 1_000_000;
    for action in actions {
        now_ms += 1_000;
        match action {
            Action::Give { device, name, picture: n } if vaults[*device].db("Rain").exists() => {
                give(&vaults[*device], "Rain", NAMES[*name], n.map(picture).as_deref(), now_ms);
            }
            Action::DeletePast { device, pick } => {
                let v = &vaults[*device];
                let names = past(v, "Rain");
                if !names.is_empty() {
                    std::fs::remove_file(images::past_dir(&v.db("Rain")).join(&names[*pick as usize % names.len()])).unwrap();
                    deleted = true;
                }
            }
            Action::Session { a, b, cut } if a != b => {
                sync_with(&mut vaults[*a].bundles(), &mut vaults[*b].bundles(), cut.map(|c| c as usize % 1_500), None);
            }
            _ => {}
        }
        if !deleted {
            // Whatever arrived, no Image is without its picture.
            for v in vaults.iter().filter(|v| v.db("Rain").exists()) {
                for value in images::images_of(&doc(v, "Rain")) {
                    assert!(shown(v, "Rain", &value.name).is_some(), "{} is without its picture in Vault {:?}", value.name, v.device);
                }
            }
        }
    }
    for _ in 0..3 {
        for (a, b) in [(0, 1), (1, 2), (0, 2)] {
            sync(&vaults[a], &vaults[b]);
        }
    }
    let end = |v: &Vault| (past(v, "Rain"), storage::picture_hashes(&v.db("Rain")).unwrap(), v.bundles().missing_pictures().unwrap());
    for v in &vaults {
        assert_eq!(end(v), end(&vaults[0]), "Vault {:?} ends with other pictures", v.device);
        assert_eq!(v.bundles().refused().unwrap(), []);
        if !deleted {
            // Every picture ever given is still here: current, or a Past picture.
            let doc = doc(v, "Rain");
            for hash in images::known_pictures(&doc) {
                assert!(images::bytes_of(&v.db("Rain"), &hash).is_some(), "a picture is lost in Vault {:?}", v.device);
            }
        }
    }
}

macro_rules! in_parts {
    ($($part:ident)*) => {$(
        proptest! {
            #![proptest_config(ProptestConfig::with_cases(15))]

            #[test]
            fn $part(actions in prop::collection::vec(action(), 1..25)) {
                run(&actions);
            }
        }
    )*};
}

in_parts! {
    every_vault_ends_with_the_same_pictures_1
    every_vault_ends_with_the_same_pictures_2
    every_vault_ends_with_the_same_pictures_3
    every_vault_ends_with_the_same_pictures_4
}
