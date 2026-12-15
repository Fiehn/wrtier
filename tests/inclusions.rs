//! Inclusions in the Text file (ADR 0015): each one is written out in full between two marker
//! lines, and reading the file back turns the block into the Inclusion's character again.

use std::collections::HashMap;
use wrtier::change::{inclusion_record, INCLUSION};
use wrtier::doc::Doc;
use wrtier::ids::{CharId, DeviceId};
use wrtier::storage;
use wrtier::typst_body::{Included, Inclusion, Inclusions, TypstBody};

/// The last line of an Inclusion's block in a Text file.
const INCLUSION_END: &str = "// ---- End of the inclusion ----";

/// A Work with two Inclusions between paragraphs of its own, saved with its Text file written;
/// also each Inclusion's block as the file has it.
fn collection(dir: &std::path::Path) -> (std::path::PathBuf, std::path::PathBuf, Doc, HashMap<CharId, String>) {
    let db = dir.join("Collected.db");
    let typ = dir.join("Collected.typ");
    let mut doc = Doc::new(DeviceId(1));
    let text = format!("Before the first.\n{INCLUSION}\nBetween them, a long paragraph of the Collection's own.\n{INCLUSION}\nAfter.");
    let mut changes = vec![doc.insert_local(0, &text, 1000)];
    let found = doc.inclusions();
    assert_eq!(found.len(), 2);
    let mut inclusions = Inclusions::new();
    for (i, &(id, _)) in found.iter().enumerate() {
        changes.push(doc.set_field_local(&inclusion_record(id), "work", &format!("story-{i}"), 1000));
        let included = Included {
            body: TypstBody::plain(&format!("The text of story {i}.")), key: format!("story-{i}"), language: String::new(),
            heading: None, styles: Vec::new(), scope_name: format!("Story {i}"),
        };
        inclusions.insert(id, Inclusion { label: format!("Story {i}"), shown: Ok(included) });
    }
    storage::save(&db, &changes, &doc).unwrap();
    storage::write_text_file_with(&db, &typ, &doc, "", &inclusions, 1000).unwrap();
    let file = std::fs::read_to_string(&typ).unwrap();
    let blocks = found.iter().map(|&(id, _)| {
        let start = file.find(&format!("// ---- Included by wrtier ({id})")).expect("its block");
        let end = start + file[start..].find(INCLUSION_END).expect("its end") + INCLUSION_END.len();
        (id, file[start..end].to_string())
    }).collect();
    (db, typ, doc, blocks)
}

#[test]
fn inclusions_are_written_out_and_read_back_as_one_character() {
    let dir = tempfile::tempdir().unwrap();
    let (db, typ, mut doc, _) = collection(dir.path());
    let file = std::fs::read_to_string(&typ).unwrap();
    assert!(file.contains("The text of story 0.") && file.contains("The text of story 1."), "{file}");
    assert!(!file.contains(INCLUSION), "the character itself never reaches the file");
    // Unchanged, it's the app's own file: nothing to take in.
    assert_eq!(storage::read_text_file(&db, &typ, &mut doc, 2000).unwrap(), storage::TextFileRead::Known);
}

#[test]
fn edits_inside_a_block_are_dropped_and_edits_outside_kept() {
    let dir = tempfile::tempdir().unwrap();
    let (db, typ, mut doc, _) = collection(dir.path());
    let before = doc.committed_text();
    let file = std::fs::read_to_string(&typ).unwrap()
        .replace("The text of story 0.", "Rewritten in vim.")
        .replace("After.", "After, and more.");
    std::fs::write(&typ, file).unwrap();
    let changes = storage::import_text_file(&db, &typ, &mut doc, 2000).unwrap();
    assert!(!changes.is_empty());
    assert_eq!(doc.committed_text(), before.replace("After.", "After, and more."));
    assert_eq!(doc.inclusions().len(), 2);
}

#[test]
fn a_block_moved_in_another_editor_keeps_what_it_includes() {
    let dir = tempfile::tempdir().unwrap();
    let (db, typ, mut doc, blocks) = collection(dir.path());
    let ids: Vec<CharId> = doc.inclusions().into_iter().map(|(id, _)| id).collect();
    // Move the second block to the very top in vim.
    let file = std::fs::read_to_string(&typ).unwrap();
    let second = &blocks[&ids[1]];
    let file = format!("{second}\n{}", file.replacen(&format!("{second}\n"), "", 1));
    std::fs::write(&typ, &file).unwrap();
    storage::import_text_file(&db, &typ, &mut doc, 2000).unwrap();
    let now = doc.inclusions();
    assert_eq!(now.len(), 2);
    assert_eq!(now[0].1, 0, "the moved Inclusion is first");
    let work = |id: CharId| doc.field(&inclusion_record(id), "work").map(str::to_string);
    assert_eq!(work(now[0].0).as_deref(), Some("story-1"));
    assert_eq!(work(now[1].0).as_deref(), Some("story-0"));
    // And it's saved: a fresh load agrees.
    let (_, loaded) = storage::load(&db, DeviceId(1)).unwrap();
    assert_eq!(loaded.field(&inclusion_record(loaded.inclusions()[0].0), "work"), Some("story-1"));
}

#[test]
fn the_inclusions_follow_typing_deleting_and_reverting() {
    let mut doc = Doc::new(DeviceId(1));
    doc.insert_local(0, "Before.\nAfter.", 1000);
    assert!(doc.inclusions().is_empty(), "a Work without Inclusions");
    doc.insert_local(8, &format!("{INCLUSION}\n"), 2000);
    assert_eq!(doc.inclusions().iter().map(|&(_, at)| at).collect::<Vec<_>>(), vec![8]);
    let deleted = doc.delete_local(8, 2, 3000);
    assert!(doc.inclusions().is_empty(), "its character deleted");
    doc.revert_local(deleted.id, false, 4000).expect("the delete reverted");
    assert_eq!(doc.inclusions().iter().map(|&(_, at)| at).collect::<Vec<_>>(), vec![8], "back with the Revert");
    doc.insert_local(0, &format!("{INCLUSION}\n"), 5000);
    assert_eq!(doc.inclusions().iter().map(|&(_, at)| at).collect::<Vec<_>>(), vec![0, 10]);
}
