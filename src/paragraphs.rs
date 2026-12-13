//! Where a Work's Paragraphs end (ADR 0024). Typst ends a paragraph only at a blank line; a Work
//! whose Preamble says Paragraphs end at every line ending is written for Typst with each line
//! ending in its markup doubled, so the Page preview, the Exports and the Text file all print the
//! same Paragraphs. Code, strings, comments, raw text and maths are left as they are, and so is a
//! line ending right after Typst's line break (`\`): that line goes on in the same Paragraph.

use typst_syntax::{SyntaxKind, SyntaxNode};
use crate::change::PREAMBLE_RECORD;
use crate::doc::Doc;

/// The Preamble's field saying where the Work's Paragraphs end: `AT_LINE` for every line ending;
/// `AT_BLANK`, or no value (a Work from before the setting), only at a blank line, as in Typst.
pub const FIELD: &str = "paragraphs";
pub const AT_LINE: &str = "line";
pub const AT_BLANK: &str = "blank";

/// Do `doc`'s Paragraphs end at every line ending?
pub fn at_every_line(doc: &Doc) -> bool {
    doc.field(PREAMBLE_RECORD, FIELD) == Some(AT_LINE)
}

/// The line endings in `text` (as byte offsets, in order) that Typst must see twice for each of
/// them to end a Paragraph.
pub fn doubled(text: &str) -> Vec<usize> {
    let mut out = Vec::new();
    for (start, newlines, after_break) in markup_line_endings(text) {
        out.extend(newlines.into_iter().skip(usize::from(after_break)).map(|n| start + n));
    }
    out
}

/// `text` as Typst reads it with Paragraphs at every line ending: each of `doubled` written twice.
pub fn to_typst(text: &str) -> String {
    let doubled = doubled(text);
    let mut out = String::with_capacity(text.len() + doubled.len());
    let mut from = 0;
    for at in doubled {
        out.push_str(&text[from..=at]);
        out.push('\n');
        from = at + 1;
    }
    out.push_str(&text[from..]);
    out
}

/// The Work's text from Typst written by `to_typst` (a Text file's, ADR 0024): every pair of line
/// endings in markup goes back to one. An odd one, such as a line ending added in another
/// editor, is kept, so it ends a Paragraph too.
pub fn from_typst(typst: &str) -> String {
    let mut dropped = Vec::new();
    for (start, newlines, after_break) in markup_line_endings(typst) {
        let pairs = &newlines[usize::from(after_break)..];
        dropped.extend(pairs.iter().skip(1).step_by(2).map(|n| start + n));
    }
    let mut out = String::with_capacity(typst.len());
    let mut from = 0;
    for at in dropped {
        out.push_str(&typst[from..at]);
        from = at + 1;
    }
    out.push_str(&typst[from..]);
    out
}

/// Every run of whitespace in `text`'s markup that holds a line ending: where it starts (bytes),
/// where its line endings are within it, and whether it comes right after Typst's line break.
fn markup_line_endings(text: &str) -> Vec<(usize, Vec<usize>, bool)> {
    let root = typst_syntax::parse(text);
    let mut out = Vec::new();
    walk(&root, 0, &mut out);
    out
}

fn walk(node: &SyntaxNode, start: usize, out: &mut Vec<(usize, Vec<usize>, bool)>) {
    let mut at = start;
    let mut previous = None;
    for child in node.children() {
        let kind = child.kind();
        if node.kind() == SyntaxKind::Markup && matches!(kind, SyntaxKind::Space | SyntaxKind::Parbreak) {
            let newlines: Vec<usize> = child.leaf_text().match_indices('\n').map(|(i, _)| i).collect();
            if !newlines.is_empty() {
                out.push((at, newlines, previous == Some(SyntaxKind::Linebreak)));
            }
        } else if child.children().len() > 0 {
            walk(child, at, out);
        }
        previous = Some(kind);
        at += child.len();
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use proptest::prelude::*;

    #[test]
    fn every_line_ending_in_prose_is_doubled() {
        assert_eq!(to_typst("One.\nTwo.\nThree."), "One.\n\nTwo.\n\nThree.");
    }

    #[test]
    fn a_blank_line_is_doubled_too_and_still_one_paragraph_break() {
        assert_eq!(to_typst("One.\n\nTwo."), "One.\n\n\n\nTwo.");
    }

    #[test]
    fn a_line_after_a_line_break_goes_on_in_the_same_paragraph() {
        assert_eq!(to_typst("Roses are red,\\\nviolets are blue.\nNext."), "Roses are red,\\\nviolets are blue.\n\nNext.");
    }

    #[test]
    fn code_strings_comments_and_raw_text_are_left_alone() {
        let text = "#set text(\n  size: 12pt,\n)\n#let s = \"a\nb\"\n/* a\nb */\n```\nraw\ntext\n```\n$ x\n y $";
        let typst = to_typst(text);
        assert!(typst.contains("#set text(\n  size: 12pt,\n)\n\n"), "{typst}");
        assert!(typst.contains("\"a\nb\""), "{typst}");
        assert!(typst.contains("/* a\nb */"), "{typst}");
        assert!(typst.contains("```\nraw\ntext\n```"), "{typst}");
        assert!(typst.contains("$ x\n y $"), "{typst}");
    }

    #[test]
    fn a_bracketed_body_is_markup_too() {
        assert_eq!(to_typst("#epigraph[\nOne.\nTwo.\n]"), "#epigraph[\n\nOne.\n\nTwo.\n\n]");
    }

    #[test]
    fn line_comments_and_headings_end_at_the_line_ending_as_before() {
        assert_eq!(to_typst("= Rain\n// a note\nIt fell."), "= Rain\n\n// a note\n\nIt fell.");
    }

    #[test]
    fn reading_typst_back_gives_the_text() {
        for text in ["One.\nTwo.", "One.\n\nTwo.\n\n\nThree.", "Verse,\\\nmore verse.\nProse.", "#f(\n a,\n)\nText.", "*Bold.*\n_It._\n"] {
            assert_eq!(from_typst(&to_typst(text)), text, "{text:?}");
        }
    }

    #[test]
    fn a_single_line_ending_added_in_another_editor_ends_a_paragraph() {
        assert_eq!(from_typst("One.\n\nTwo.\nThree."), "One.\nTwo.\nThree.");
    }

    proptest! {
        #[test]
        fn prose_comes_back_exactly(lines in proptest::collection::vec("[A-Za-z ,.\"'!?-]{0,20}(\\\\)?", 0..8)) {
            let text = lines.join("\n");
            prop_assert_eq!(from_typst(&to_typst(&text)), text);
        }
    }
}
