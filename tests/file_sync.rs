//! The files that travel whole (issue 07): the Style library, themes, fonts and Dictionaries,
//! between Vault folders over an in-memory connection.

mod common;

use common::{sync_fully, vault, Vault};

fn write(v: &Vault, path: &str, bytes: impl AsRef<[u8]>) {
    let file = v.root.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, bytes).unwrap();
}

fn read(v: &Vault, path: &str) -> Option<String> {
    std::fs::read(v.root.join(path)).ok().map(|b| String::from_utf8_lossy(&b).into_owned())
}

fn sync(a: &Vault, b: &Vault) {
    sync_fully(&mut a.bundles(), &mut b.bundles());
}

#[test]
fn a_style_made_and_then_edited_on_one_device_arrives_on_the_other() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/elements/letter.typ", "#let letter(body) = body");
    sync(&a, &b);
    assert_eq!(read(&b, "styles/elements/letter.typ").as_deref(), Some("#let letter(body) = body"));

    write(&b, "styles/elements/letter.typ", "#let letter(body) = emph(body)");
    sync(&a, &b);
    assert_eq!(read(&a, "styles/elements/letter.typ").as_deref(), Some("#let letter(body) = emph(body)"));
}

#[test]
fn a_file_deleted_on_one_device_is_deleted_on_the_other_and_stays_deleted() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "themes/sepia.css", "/* Theme: Sepia, light */");
    sync(&a, &b);
    assert!(read(&b, "themes/sepia.css").is_some());

    std::fs::remove_file(b.root.join("themes/sepia.css")).unwrap();
    sync(&a, &b);
    sync(&a, &b);
    assert_eq!(read(&a, "themes/sepia.css"), None);
    assert_eq!(read(&b, "themes/sepia.css"), None);
}

#[test]
fn files_the_app_doesnt_know_stay_where_they_are() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "Contract.pdf", "%PDF-1.7");
    write(&a, "notes/ideas.md", "ideas");
    write(&a, "styles/readme.txt", "about");
    write(&a, "styles/A5.typ", "#set page(\"a5\")");
    sync(&a, &b);
    assert!(read(&b, "styles/A5.typ").is_some());
    for path in ["Contract.pdf", "notes/ideas.md", "styles/readme.txt"] {
        assert_eq!(read(&b, path), None, "{path} was sent");
    }
}

/// The Vault's files in the folders Device sync carries from, with their contents.
fn files(v: &Vault) -> Vec<(String, String)> {
    wrtier::files::files_in(&v.root).unwrap().into_iter().map(|(path, _)| (path.clone(), read(v, &path).unwrap())).collect()
}

/// Sets when a file was last written.
fn written_at(v: &Vault, path: &str, secs: u64) {
    let file = std::fs::File::options().write(true).open(v.root.join(path)).unwrap();
    file.set_modified(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs)).unwrap();
}

/// 2026-12-22 10:00:00 UTC.
const TEN: u64 = 1_797_933_600;

#[test]
fn a_style_changed_on_two_devices_keeps_the_later_and_a_conflict_copy_of_the_other() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/A5.typ", "from A");
    written_at(&a, "styles/A5.typ", TEN);
    write(&b, "styles/A5.typ", "from B");
    written_at(&b, "styles/A5.typ", TEN + 60);
    sync(&a, &b);
    sync(&a, &b);
    let expected = vec![
        ("styles/A5.sync-conflict-20261222-100000-0000001.typ".to_string(), "from A".to_string()),
        ("styles/A5.typ".to_string(), "from B".to_string()),
    ];
    assert_eq!(files(&a), expected);
    assert_eq!(files(&b), expected);

    // Settled on one Device, it's settled on the other.
    std::fs::remove_file(b.root.join(&expected[0].0)).unwrap();
    sync(&a, &b);
    assert_eq!(files(&a), expected[1..]);
}

#[test]
fn a_session_says_when_it_made_something_the_other_side_lacks() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/A5.typ", "from A");
    written_at(&a, "styles/A5.typ", TEN);
    write(&b, "styles/A5.typ", "from B");
    let run = || {
        let ((read_a, write_a), (read_b, write_b)) = common::connection(None, None);
        let (mut x, mut y) = (a.bundles(), b.bundles());
        std::thread::scope(|s| {
            let left = s.spawn(move || wrtier::sync::session(&mut x, read_a, write_a).unwrap().again);
            let right = s.spawn(move || wrtier::sync::session(&mut y, read_b, write_b).unwrap().again);
            (left.join().unwrap(), right.join().unwrap())
        })
    };
    assert_eq!(run(), (true, false), "A has the Conflict copy, B doesn't yet");
    assert_eq!(run(), (false, false));
}

#[test]
fn an_edit_made_without_seeing_a_deletion_brings_the_file_back() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "themes/sepia.css", "one");
    sync(&a, &b);
    write(&a, "themes/sepia.css", "two");
    std::fs::remove_file(b.root.join("themes/sepia.css")).unwrap();
    sync(&a, &b);
    assert_eq!(files(&a), [("themes/sepia.css".to_string(), "two".to_string())]);
    assert_eq!(files(&b), files(&a));
}

#[test]
fn a_deletion_wins_over_the_same_file_another_device_has_on_its_own() {
    let (a, b) = (vault(1), vault(2));
    for v in [&a, &b] {
        write(v, "styles/A5.typ", "the default");
    }
    a.bundles();
    sync(&a, &vault(3)); // A has looked at it, then deletes it, before ever meeting B
    std::fs::remove_file(a.root.join("styles/A5.typ")).unwrap();
    sync(&a, &b);
    assert_eq!(files(&a), []);
    assert_eq!(files(&b), []);
}

#[test]
fn of_two_dictionaries_the_later_wins_with_no_conflict_copy() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "dictionaries/da/index.dic", "older");
    written_at(&a, "dictionaries/da/index.dic", TEN);
    write(&b, "dictionaries/da/index.dic", "newer");
    sync(&a, &b);
    sync(&a, &b);
    assert_eq!(files(&a), [("dictionaries/da/index.dic".to_string(), "newer".to_string())]);
    assert_eq!(files(&b), files(&a));
}

#[test]
fn a_file_renamed_to_other_capitals_is_the_same_file() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/a5.typ", "x");
    sync(&a, &b);
    std::fs::rename(a.root.join("styles/a5.typ"), a.root.join("styles/A5.typ")).unwrap();
    sync(&a, &b);
    assert_eq!(files(&b), [("styles/A5.typ".to_string(), "x".to_string())]);
}

// ---- A peer that doesn't follow the rules, writing the protocol by hand ----

mod dishonest {
    use std::io::{Read, Write};

    pub fn uint(out: &mut Vec<u8>, mut v: u64) {
        while v >= 0x80 {
            out.push(v as u8 | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    pub fn str(out: &mut Vec<u8>, s: &str) {
        uint(out, s.len() as u64);
        out.extend(s.as_bytes());
    }

    fn frame(write: &mut impl Write, kind: u8, body: &[u8]) {
        let _ = write.write_all(&(body.len() as u32 + 1).to_be_bytes());
        let _ = write.write_all(&[kind]);
        let _ = write.write_all(body);
    }

    /// A file it says it has: its path, the version of the list its kind is in, what it says
    /// the hash and size are, and what it sends.
    pub struct Sent<'a> {
        pub path: &'a str,
        pub format: u64,
        pub hash: String,
        pub size: u64,
        pub bytes: &'a [u8],
    }

    impl<'a> Sent<'a> {
        pub fn new(path: &'a str, bytes: &'a [u8]) -> Sent<'a> {
            Sent { path, format: 1, hash: wrtier::images::hash_of(bytes), size: bytes.len() as u64, bytes }
        }
    }

    /// Offers `files` and sends them all, asked for or not when `push`. The hashes the other
    /// side asked for.
    pub fn peer(files: &[Sent], push: bool, mut read: impl Read, mut write: impl Write) -> Vec<String> {
        let mut holds = Vec::new();
        uint(&mut holds, 2);
        str(&mut holds, "a digest nobody has");
        uint(&mut holds, 0);
        uint(&mut holds, 0);
        frame(&mut write, 1, &holds);
        let mut offer = vec![1];
        uint(&mut offer, files.len() as u64);
        for file in files {
            str(&mut offer, file.path);
            uint(&mut offer, file.format);
            uint(&mut offer, 0);
            str(&mut offer, &file.hash);
            uint(&mut offer, file.size);
            for v in [1, 66, 1, 1_000, 66] {
                uint(&mut offer, v); // changed once by Device 66, a second after 1970
            }
        }
        uint(&mut offer, 0);
        frame(&mut write, 4, &offer);
        frame(&mut write, 5, &[0]);
        let mut asked = Vec::new();
        loop {
            let mut head = [0u8; 5];
            if read.read_exact(&mut head).is_err() {
                return asked;
            }
            let mut body = vec![0u8; u32::from_be_bytes(head[..4].try_into().unwrap()) as usize - 1];
            read.read_exact(&mut body).unwrap();
            if head[4] == 5 {
                let text = String::from_utf8_lossy(&body).into_owned();
                for file in files {
                    let wanted = text.contains(&file.hash);
                    if wanted {
                        asked.push(file.hash.clone());
                    }
                    if wanted || push {
                        let mut chunk = Vec::new();
                        str(&mut chunk, &file.hash);
                        uint(&mut chunk, 0);
                        chunk.extend(file.bytes);
                        frame(&mut write, 6, &chunk);
                    }
                }
                frame(&mut write, 3, &[]);
            }
        }
    }
}

use dishonest::Sent;
use wrtier::files::{NotSynced, RefusedFile};
use wrtier::ids::DeviceId;
use wrtier::sync::{Bundles, SyncProblem};

/// Syncs `v` with a dishonest Device 66. What it asked for, and whether its session went well.
fn meet(v: &Vault, files: &[Sent], push: bool) -> (Vec<String>, bool) {
    let ((read_v, write_v), (read_p, write_p)) = common::connection(None, None);
    let mut bundles = v.bundles().with_peer(DeviceId(66));
    std::thread::scope(|s| {
        let ours = s.spawn(move || wrtier::sync::session(&mut bundles, read_v, write_v).is_ok());
        let asked = s.spawn(move || dishonest::peer(files, push, read_p, write_p));
        let ok = ours.join().unwrap();
        (asked.join().unwrap(), ok)
    })
}

fn refused(path: &str, reason: &str) -> RefusedFile {
    RefusedFile { path: path.into(), reason: reason.into(), from: Some(DeviceId(66)) }
}

#[test]
fn a_file_that_breaks_the_rules_is_refused_never_written_and_never_passed_on() {
    let outer = tempfile::tempdir().unwrap();
    let v = vault(1);
    let evil = Sent::new("styles/../../evil.typ", b"x");
    let program = Sent::new("run.exe", b"MZ");
    let not_a_font = Sent::new("fonts/a.ttf", b"MZ not a font");
    let big = Sent { size: 2 * 1024 * 1024, ..Sent::new("styles/big.typ", b"y") };
    let fine = Sent::new("styles/A5.typ", b"#set page(\"a5\")");
    let (asked, ok) = meet(&v, &[evil, program, not_a_font, big, fine], false);
    assert!(ok);
    assert_eq!(asked.len(), 2, "only what may be taken in by its name and size is asked for");
    assert_eq!(files(&v), [("styles/A5.typ".to_string(), "#set page(\"a5\")".to_string())]);
    assert!(!v.root.parent().unwrap().join("evil.typ").exists() && !v.root.join("run.exe").exists());
    let expected = vec![
        refused("fonts/a.ttf", "not a font"),
        refused("run.exe", "not a kind of file Device sync carries"),
        refused("styles/../../evil.typ", "a name that doesn't work on every Device"),
        refused("styles/big.typ", "larger than 1 MiB"),
    ];
    assert_eq!(v.bundles().refused().unwrap(), expected);

    // Offered again, what was refused for what it holds isn't sent again.
    let (asked, _) = meet(&v, &[Sent::new("fonts/a.ttf", b"MZ not a font")], false);
    assert_eq!(asked, Vec::<String>::new());
    assert_eq!(v.bundles().refused().unwrap(), expected[..1], "what's no longer offered is forgotten");

    let other = vault(2);
    sync(&v, &other);
    assert_eq!(files(&other), files(&v));
    assert_eq!(other.bundles().refused().unwrap(), []);
    drop(outer);
}

#[test]
fn contents_nobody_asked_for_or_that_arent_what_was_said_are_not_taken() {
    let v = vault(1);
    let (_, ok) = meet(&v, &[Sent::new("run.exe", b"MZ")], true);
    assert!(!ok, "a session goes on after contents nobody asked for");

    let lie = Sent { hash: "ab".repeat(32), ..Sent::new("styles/a.typ", b"not what the hash says") };
    meet(&v, &[lie], false);
    let longer = Sent { size: 3, ..Sent::new("styles/b.typ", b"longer than three bytes") };
    meet(&v, &[longer], false);
    assert_eq!(files(&v), []);
    assert_eq!(v.bundles().refused().unwrap(), []);
}

#[test]
fn a_link_in_the_vault_is_never_written_through() {
    let v = vault(1);
    let outside = tempfile::tempdir().unwrap();
    #[cfg(windows)]
    let made = std::process::Command::new("cmd").args(["/C", "mklink", "/J"]).arg(v.root.join("styles")).arg(outside.path())
        .output().unwrap().status.success();
    #[cfg(unix)]
    let made = std::os::unix::fs::symlink(outside.path(), v.root.join("styles")).is_ok();
    assert!(made);
    meet(&v, &[Sent::new("styles/a.typ", b"x")], false);
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 0);
}

#[test]
fn a_kind_from_a_newer_app_is_kept_passed_on_and_reported() {
    let (b, c) = (vault(1), vault(2));
    let bytes = b"what a newer app knows";
    meet(&b, &[Sent { format: 2, ..Sent::new("sounds/rain.ogg", bytes) }], false);
    let problem = vec![SyncProblem { work: "sounds/rain.ogg".into(), newer: true }];
    assert_eq!(b.bundles().problems().unwrap(), problem);
    assert_eq!(b.bundles().refused().unwrap(), []);
    assert!(!b.root.join("sounds").exists(), "it was written into the Vault");

    sync(&b, &c);
    sync(&b, &c);
    assert_eq!(c.bundles().problems().unwrap(), problem);
    // And C can pass it on: B's folder is gone, a third Device gets it from C.
    let d = vault(3);
    sync(&c, &d);
    assert_eq!(d.bundles().problems().unwrap(), problem);
}

#[test]
fn a_file_that_wont_be_sent_is_listed_with_why() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/A5.typ", "small");
    sync(&a, &b);
    write(&a, "styles/A5.typ", vec![b' '; 1024 * 1024 + 1]);
    write(&a, "fonts/OFL.txt", "a licence");
    write(&a, "fonts/a.ttf", "not a font");
    write(&a, "Contract.pdf", "%PDF-1.7");
    sync(&a, &b);
    let not_synced = |path: &str, reason: &str| NotSynced { path: path.into(), reason: reason.into() };
    assert_eq!(a.bundles().not_synced().unwrap(), [
        not_synced("fonts/OFL.txt", "not a kind of file Device sync carries"),
        not_synced("fonts/a.ttf", "not a font"),
        not_synced("styles/A5.typ", "larger than 1 MiB"),
    ]);
    // The other Device keeps the last version that was sent, and changing it there never
    // overwrites the one that's too large.
    assert_eq!(files(&b), [("styles/A5.typ".to_string(), "small".to_string())]);
    write(&b, "styles/A5.typ", "changed on B");
    sync(&a, &b);
    assert_eq!(read(&a, "styles/A5.typ").unwrap().len(), 1024 * 1024 + 1);
}

/// Bytes that don't compress, the same every time.
fn noise(len: usize) -> Vec<u8> {
    let mut x = 1u32;
    (0..len).map(|_| { x ^= x << 13; x ^= x >> 17; x ^= x << 5; x as u8 }).collect()
}

/// How much Device A writes in a session with B, cut off after `cut` bytes if there's a cut.
fn sent_by(a: &Vault, b: &Vault, cut: Option<usize>) -> usize {
    struct Counting<W>(W, std::sync::Arc<std::sync::atomic::AtomicUsize>);
    impl<W: std::io::Write> std::io::Write for Counting<W> {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            let n = self.0.write(buf)?;
            self.1.fetch_add(n, std::sync::atomic::Ordering::SeqCst);
            Ok(n)
        }
        fn flush(&mut self) -> std::io::Result<()> {
            self.0.flush()
        }
    }
    let count = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let ((read_a, write_a), (read_b, write_b)) = common::connection(cut, None);
    let write_a = Counting(write_a, count.clone());
    let (mut x, mut y) = (a.bundles(), b.bundles());
    std::thread::scope(|s| {
        s.spawn(move || wrtier::sync::session(&mut x, read_a, write_a).is_ok());
        s.spawn(move || wrtier::sync::session(&mut y, read_b, write_b).is_ok());
    });
    count.load(std::sync::atomic::Ordering::SeqCst)
}

#[test]
fn an_interrupted_file_goes_on_where_it_stopped() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "dictionaries/da/index.dic", noise(3_000_000));
    sent_by(&a, &b, Some(2_000_000));
    assert_eq!(files(&b), [], "a file cut off was written");
    let rest = sent_by(&a, &b, None);
    assert!(rest < 1_200_000, "{rest} bytes were sent for the last third of the file");
    assert_eq!(std::fs::read(b.root.join("dictionaries/da/index.dic")).unwrap(), noise(3_000_000));
}

#[test]
fn contents_are_compressed_and_sent_once() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "dictionaries/da/index.dic", "abekat/12\n".repeat(100_000));
    let sent = sent_by(&a, &b, None);
    assert!(sent < 50_000, "{sent} bytes sent for a megabyte of the same line");

    write(&a, "dictionaries/da/index.aff", noise(200_000));
    sent_by(&a, &b, None);
    write(&a, "dictionaries/nb/index.aff", noise(200_000));
    let sent = sent_by(&a, &b, None);
    assert!(sent < 2_000, "{sent} bytes sent for a file B has under another name");
    assert_eq!(std::fs::read(b.root.join("dictionaries/nb/index.aff")).unwrap(), noise(200_000));

    let nothing = sent_by(&a, &b, None);
    assert!(nothing < 100, "{nothing} bytes sent when there's nothing new");
}

#[test]
fn a_device_short_on_space_takes_in_nothing_new_and_says_so() {
    let (a, b) = (vault(1), vault(2));
    a.make_work("Rain", "work-rain", "The rain had stopped.");
    write(&a, "styles/A5.typ", "x");
    write(&b, "themes/Sepia.css", "y");
    const GIB: u64 = 1024 * 1024 * 1024;
    let meet = |free: fn(&std::path::Path) -> Option<(u64, u64)>| {
        let mut short: Bundles = b.bundles().with_space(free);
        sync_fully(&mut a.bundles(), &mut short);
    };
    // 5% of a 10 GiB disk is less than 1 GiB.
    meet(|_| Some((GIB / 2 - 1, 10 * GIB)));
    assert!(b.bundles().full().unwrap());
    assert!(!b.db("Rain").exists());
    assert_eq!(files(&b), [("themes/Sepia.css".to_string(), "y".to_string())]);
    assert_eq!(read(&a, "themes/Sepia.css").as_deref(), Some("y"), "what it has still reaches the others");

    meet(|_| Some((GIB / 2 + 1024 * 1024, 10 * GIB)));
    assert!(!b.bundles().full().unwrap());
    assert_eq!(b.text("Rain"), "The rain had stopped.");
    assert_eq!(read(&b, "styles/A5.typ").as_deref(), Some("x"));
}

#[test]
fn a_conflict_copy_never_writes_over_another() {
    let (a, b) = (vault(1), vault(2));
    write(&a, "styles/A5.typ", "loses");
    written_at(&a, "styles/A5.typ", TEN);
    // Another version A lost within the same second has that name already.
    write(&a, "styles/A5.sync-conflict-20261222-100000-0000001.typ", "lost before");
    write(&b, "styles/A5.typ", "wins");
    sync(&a, &b);
    sync(&a, &b);
    let mut contents: Vec<String> = files(&a).into_iter().map(|(_, text)| text).collect();
    contents.sort();
    assert_eq!(contents, ["loses", "lost before", "wins"]);
    assert_eq!(files(&b), files(&a));
}

// ---- Any order: several Devices, random edits and deletions, synced however ----

use proptest::prelude::*;

#[derive(Debug, Clone)]
enum Action {
    Edit { device: usize, file: usize },
    Delete { device: usize, file: usize },
    Session { a: usize, b: usize, cut: Option<u16> },
}

const FILES: [&str; 3] = ["styles/A5.typ", "styles/elements/letter.typ", "themes/Sepia.css"];

fn action() -> impl Strategy<Value = Action> {
    prop_oneof![
        3 => (0..3usize, 0..3usize).prop_map(|(device, file)| Action::Edit { device, file }),
        1 => (0..3usize, 0..3usize).prop_map(|(device, file)| Action::Delete { device, file }),
        3 => (0..3usize, 0..3usize, prop::option::weighted(0.3, any::<u16>())).prop_map(|(a, b, cut)| Action::Session { a, b, cut }),
    ]
}

/// What is known of one file, whatever Device it's on.
#[derive(Default)]
struct Story {
    /// What it was last given anywhere (None: deleted, or never made).
    latest: Option<String>,
    /// What it was given that nobody wrote over or deleted while seeing it.
    standing: std::collections::BTreeSet<String>,
    /// Was it ever made?
    ever: bool,
    /// Did anyone change it without seeing the latest?
    crossed: bool,
}

fn run(actions: &[Action]) {
    let vaults = [vault(0), vault(1), vault(2)];
    let mut stories: [Story; 3] = Default::default();
    let mut n = 0u64;
    for action in actions {
        n += 1;
        match action {
            Action::Edit { device, file } | Action::Delete { device, file } => {
                let (v, story) = (&vaults[*device], &mut stories[*file]);
                let here = read(v, FILES[*file]);
                let made = matches!(action, Action::Edit { .. }).then(|| format!("version {n}"));
                if here.is_none() && made.is_none() {
                    continue;
                }
                // A file made anew by a Device that may not know there was one is crossing too:
                // some other Device may still have that one.
                story.crossed |= here != story.latest || (here.is_none() && story.ever);
                story.ever = true;
                if let Some(here) = &here {
                    story.standing.remove(here);
                }
                match &made {
                    Some(text) => {
                        write(v, FILES[*file], text);
                        written_at(v, FILES[*file], TEN + n);
                        story.standing.insert(text.clone());
                    }
                    None => std::fs::remove_file(v.root.join(FILES[*file])).unwrap(),
                }
                story.latest = made;
            }
            Action::Session { a, b, cut } if a != b => {
                common::sync_with(&mut vaults[*a].bundles(), &mut vaults[*b].bundles(), cut.map(|c| c as usize % 900), None);
            }
            Action::Session { .. } => {}
        }
    }
    for _ in 0..3 {
        for (a, b) in [(0, 1), (1, 2), (0, 2)] {
            sync(&vaults[a], &vaults[b]);
        }
    }
    let end = files(&vaults[0]);
    for v in &vaults[1..] {
        assert_eq!(files(v), end, "Vault {:?} ends with other files", v.device);
    }
    for (path, story) in FILES.iter().zip(&stories) {
        let stem = path.rsplit_once('.').unwrap().0;
        let of_it: Vec<&(String, String)> = end.iter().filter(|(p, _)| p.starts_with(stem)).collect();
        for text in &story.standing {
            assert!(of_it.iter().any(|(_, t)| t == text), "{text:?} of {path} is lost: {of_it:?}");
        }
        if !story.crossed {
            let expected: Vec<(String, String)> = story.latest.iter().map(|t| (path.to_string(), t.clone())).collect();
            assert_eq!(of_it.into_iter().cloned().collect::<Vec<_>>(), expected, "nobody crossed anybody on {path}");
        }
    }
}

// Real files and sessions in every case, so few cases; in parts, which run side by side.
macro_rules! in_parts {
    ($($part:ident)*) => {$(
        proptest! {
            #![proptest_config(ProptestConfig::with_cases(15))]

            #[test]
            fn $part(actions in prop::collection::vec(action(), 1..30)) {
                run(&actions);
            }
        }
    )*};
}

in_parts! {
    every_vault_ends_with_the_same_files_and_nothing_lost_1
    every_vault_ends_with_the_same_files_and_nothing_lost_2
    every_vault_ends_with_the_same_files_and_nothing_lost_3
    every_vault_ends_with_the_same_files_and_nothing_lost_4
}

#[test]
fn two_sessions_at_once_with_one_device_fetch_a_file_once() {
    // Each Device starts a session of its own when something changed, so two often run at once.
    let (a, b) = (vault(1), vault(2));
    sync(&a, &b);
    let len = 6 << 20;
    write(&a, "dictionaries/da/index.dic", noise(len));
    let sent = std::sync::atomic::AtomicUsize::new(0);
    std::thread::scope(|s| {
        for _ in 0..2 {
            let ((read_a, write_a), (read_b, write_b)) = common::connection(None, None);
            let (mut on_a, mut on_b) = (a.bundles(), b.bundles());
            let write_a = Counted(write_a, &sent);
            s.spawn(move || wrtier::sync::session(&mut on_a, read_a, write_a).expect("the sender's side"));
            s.spawn(move || wrtier::sync::session(&mut on_b, read_b, write_b).expect("the receiver's side"));
        }
    });
    assert_eq!(std::fs::read(b.root.join("dictionaries/da/index.dic")).unwrap(), noise(len));
    let sent = sent.into_inner();
    assert!(sent < len * 11 / 10, "sent {sent} bytes for a file of {len}");
}

/// Counts the bytes written through it.
struct Counted<'a, W>(W, &'a std::sync::atomic::AtomicUsize);

impl<W: std::io::Write> std::io::Write for Counted<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.0.write(buf)?;
        self.1.fetch_add(n, std::sync::atomic::Ordering::Relaxed);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.0.flush()
    }
}
