//! Where a Work's Paragraphs end (ADR 0024). Typst ends a paragraph only at a blank line; a Work
//! whose Preamble says Paragraphs end at every line ending is written for Typst with each line
//! ending in its markup doubled, so the Page preview, the Exports and the Text file all print the
//! same Paragraphs. Code, strings, comments, raw text and maths are left as they are, and so is a
//! line ending right after Typst's line break (`\`): that line goes on in the same Paragraph.
//!
//! A blank line between two Paragraphs of prose, at the top level of the text, is a Gap: its
//! first line ending is written as a call to `GAP_FUNCTION`, which the Preamble defines and a
//! Style can show its own way (`<gap>`). A blank line anywhere else is only a paragraph break.

use typst_syntax::{SyntaxKind, SyntaxNode};
use crate::change::{INCLUSION, PREAMBLE_RECORD};
use crate::doc::Doc;

/// The Preamble's field saying where the Work's Paragraphs end: `AT_LINE` for every line ending;
/// `AT_BLANK`, or no value (a Work from before the setting), only at a blank line, as in Typst.
pub const FIELD: &str = "paragraphs";
pub const AT_LINE: &str = "line";
pub const AT_BLANK: &str = "blank";

/// The function a Gap is written as a call to (the Preamble defines it), and the label of what
/// it makes, which a Style's show rule (`#show <gap>: …`) gives its own look.
pub const GAP_FUNCTION: &str = "wrtier-gap";
pub const GAP_LABEL: &str = "gap";
/// A Gap's first line ending as Typst sees it: a paragraph break, then the call. The line
/// endings after it, written twice, end the paragraph the call is in.
pub const GAP: &str = "\n\n#wrtier-gap()\n";

/// Do `doc`'s Paragraphs end at every line ending?
pub fn at_every_line(doc: &Doc) -> bool {
    doc.field(PREAMBLE_RECORD, FIELD) == Some(AT_LINE)
}

/// How a line ending in the Work's text is written for Typst.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Written {
    /// Twice, so it ends a paragraph.
    Twice,
    /// As a Gap (`GAP`): the first line ending of a blank line that is one.
    Gap,
}

impl Written {
    pub fn typst(self) -> &'static str {
        match self {
            Written::Twice => "\n\n",
            Written::Gap => GAP,
        }
    }
}

/// The line endings in `text` (as byte offsets, in order) that Typst must see as more than one
/// for Paragraphs to end at every line ending, and how each is written.
pub fn written(text: &str) -> Vec<(usize, Written)> {
    let mut out = Vec::new();
    for run in markup_line_endings(text) {
        let gap = run.top && !run.after_break && run.newlines.len() >= 2
            && is_prose(line_before(text, run.start)) && is_prose(line_after(text, run.start + run.len));
        for (k, n) in run.newlines.iter().enumerate().skip(usize::from(run.after_break)) {
            out.push((run.start + n, if gap && k == 0 { Written::Gap } else { Written::Twice }));
        }
    }
    out
}

/// Where the Gaps in `text` are: the byte offset of each one's first line ending.
pub fn gaps(text: &str) -> Vec<usize> {
    written(text).into_iter().filter(|(_, w)| *w == Written::Gap).map(|(at, _)| at).collect()
}

/// `text` as Typst reads it with Paragraphs at every line ending: each of `written` as it says.
pub fn to_typst(text: &str) -> String {
    let written = written(text);
    let mut out = String::with_capacity(text.len() + written.len());
    let mut from = 0;
    for (at, how) in written {
        out.push_str(&text[from..at]);
        out.push_str(how.typst());
        from = at + 1;
    }
    out.push_str(&text[from..]);
    out
}

/// The Work's text from Typst written by `to_typst` (a Text file's, ADR 0024): every Gap's call
/// goes, and every pair of line endings in markup goes back to one. An odd one, such as a line
/// ending added in another editor, is kept, so it ends a Paragraph too.
pub fn from_typst(typst: &str) -> String {
    let typst = typst.replace(GAP, "\n\n");
    let mut dropped = Vec::new();
    for run in markup_line_endings(&typst) {
        let pairs = &run.newlines[usize::from(run.after_break)..];
        dropped.extend(pairs.iter().skip(1).step_by(2).map(|n| run.start + n));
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

/// Is `line` a line of prose, which a Gap can stand next to? Not a heading, code or a Story
/// element (`#…`), a comment, a list item, maths, raw text, an Inclusion, or the end of a bracket.
fn is_prose(line: &str) -> bool {
    let t = line.trim_start();
    !t.is_empty()
        && !t.starts_with(['#', '=', '$', '`', ')', ']', '}', INCLUSION])
        && !t.starts_with("//") && !t.starts_with("/*")
        && !["- ", "+ ", "/ "].iter().any(|marker| t.starts_with(marker))
        && !matches!(t.trim_end(), "-" | "+")
}

/// The line that ends where `at` is (bytes).
fn line_before(text: &str, at: usize) -> &str {
    let start = text[..at].rfind('\n').map_or(0, |i| i + 1);
    &text[start..at]
}

/// The line that starts where `at` is (bytes).
fn line_after(text: &str, at: usize) -> &str {
    let end = text[at..].find('\n').map_or(text.len(), |i| at + i);
    &text[at..end]
}

/// A run of whitespace in markup holding a line ending.
struct Run {
    /// Where it is (bytes), and its line endings, from its start.
    start: usize,
    len: usize,
    newlines: Vec<usize>,
    /// Right after Typst's line break (`\`).
    after_break: bool,
    /// In the text's own markup, not inside brackets, emphasis or a list item.
    top: bool,
}

/// Every run of whitespace in `text`'s markup that holds a line ending.
fn markup_line_endings(text: &str) -> Vec<Run> {
    let root = typst_syntax::parse(text);
    let mut out = Vec::new();
    walk(&root, 0, true, &mut out);
    out
}

fn walk(node: &SyntaxNode, start: usize, top: bool, out: &mut Vec<Run>) {
    let mut at = start;
    let mut previous = None;
    for child in node.children() {
        let kind = child.kind();
        if node.kind() == SyntaxKind::Markup && matches!(kind, SyntaxKind::Space | SyntaxKind::Parbreak) {
            let newlines: Vec<usize> = child.leaf_text().match_indices('\n').map(|(i, _)| i).collect();
            if !newlines.is_empty() {
                out.push(Run { start: at, len: child.len(), newlines, after_break: previous == Some(SyntaxKind::Linebreak), top });
            }
        } else if child.children().len() > 0 {
            walk(child, at, false, out);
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
    fn a_blank_line_between_paragraphs_of_prose_is_a_gap() {
        assert_eq!(to_typst("One.\n\nTwo."), "One.\n\n#wrtier-gap()\n\n\nTwo.");
        // However many blank lines, one Gap.
        assert_eq!(gaps("One.\n\n\n\nTwo.\nThree."), vec![4]);
    }

    #[test]
    fn a_blank_line_anywhere_else_is_only_a_paragraph_break() {
        for text in [
            "= Rain\n\nIt fell.",                       // after a heading
            "It fell.\n\n= Snow",                       // before one
            "It fell.\n\n#scene-break()\n\nIt rose.",   // next to a Story element
            "\n\nIt fell.\n\n",                         // at the start and the end
            "#epigraph[\nOne.\n\nTwo.\n]",              // inside a Story element's text
            "One.#footnote[A.\n\nB.] Two.",             // inside a Footnote's
            "- a list\n\nThen prose.",                  // next to a list item
            "Verse,\\\n\nProse.",                       // after a line break
            "// a comment\n\nProse.",
        ] {
            assert!(gaps(text).is_empty(), "{text:?}: {}", to_typst(text));
        }
        assert_eq!(to_typst("= Rain\n\nIt fell."), "= Rain\n\n\n\nIt fell.");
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
        for text in ["One.\nTwo.", "One.\n\nTwo.\n\n\nThree.", "Verse,\\\nmore verse.\nProse.", "#f(\n a,\n)\nText.", "*Bold.*\n_It._\n", "= Rain\n\nOne.\n \nTwo."] {
            assert_eq!(from_typst(&to_typst(text)), text, "{text:?}");
        }
    }

    #[test]
    fn a_single_line_ending_added_in_another_editor_ends_a_paragraph() {
        assert_eq!(from_typst("One.\n\nTwo.\nThree."), "One.\nTwo.\nThree.");
    }

    /// About a novel's worth of prose (~1 MB) at every line ending, with Gaps, scene breaks and
    /// Footnotes. Run on its own: `cargo test -p wrtier --release paragraphs_timing -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn paragraphs_timing() {
        let mut text = String::new();
        for chapter in 0..40 {
            text.push_str(&format!("= Chapter {chapter}\n\n"));
            for p in 0..120 {
                text.push_str("She walked down to the harbour where the boats lay quiet under a grey sky, and nobody spoke of it again.");
                if p % 17 == 0 { text.push_str("#footnote[A note.]"); }
                text.push('\n');
                if p % 40 == 39 { text.push_str("\n#scene-break()\n\n"); } else if p % 13 == 12 { text.push('\n'); }
            }
        }
        for _ in 0..3 {
            let start = std::time::Instant::now();
            let parsed = typst_syntax::parse(&text);
            let parse = start.elapsed();
            let start = std::time::Instant::now();
            let mut runs = Vec::new();
            walk(&parsed, 0, true, &mut runs);
            let walk_time = start.elapsed();
            let start = std::time::Instant::now();
            let written = written(&text);
            let all = start.elapsed();
            eprintln!("{} KB: parse {parse:?}, walk {walk_time:?}, written (all) {all:?}, {} rewritten", text.len() / 1024, written.len());
        }
    }

    proptest! {
        #[test]
        fn prose_comes_back_exactly(lines in proptest::collection::vec("[A-Za-z ,.\"'!?-]{0,20}(\\\\)?", 0..8)) {
            let text = lines.join("\n");
            prop_assert_eq!(from_typst(&to_typst(&text)), text);
        }
    }
}
