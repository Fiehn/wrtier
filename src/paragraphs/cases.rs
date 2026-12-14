//! The specification of where Paragraphs end and where Gaps are, shared by every implementation
//! of the rule, Rust and TypeScript: the cases in `tests/fixtures/paragraphs.txt` (its preamble
//! describes the format). Here the core crate reads them and checks each against what Typst
//! prints.

use std::collections::{BTreeMap, HashMap};
use typst_syntax::{SyntaxKind, SyntaxNode};
use super::{unwritten, written, Written};

/// A line ending that ends a Paragraph.
const END: char = '¶';
/// A line ending that is the first of a Gap's blank lines (and ends a Paragraph).
const GAP: char = '§';

/// One case: what it shows, and its annotated text for one or both Paragraph settings.
pub(crate) struct Case {
    pub title: String,
    pub sections: Vec<Section>,
}

pub(crate) struct Section {
    /// Paragraphs end at every line ending (`--- line`), or only at a blank line (`--- blank`).
    pub at_every_line: bool,
    /// The text, with `END` or `GAP` right before each line ending that ends a Paragraph.
    pub annotated: String,
}

impl Section {
    /// The text itself, without its markers.
    pub fn text(&self) -> String {
        self.annotated.replace([END, GAP], "")
    }

    fn setting(&self) -> &'static str {
        if self.at_every_line { "line" } else { "blank" }
    }
}

/// Every case in the file. (A malformed one panics, naming it.)
pub(crate) fn cases() -> Vec<Case> {
    read(include_str!("../../tests/fixtures/paragraphs.txt")).unwrap_or_else(|why| panic!("tests/fixtures/paragraphs.txt: {why}"))
}

/// Does `section` hold? If not, why, with the annotated text produced next to the expected one.
///
/// At every line ending: the rewrite (`written`) doubles a line ending in exactly the marked runs
/// and writes a Gap at exactly the `GAP` ones; Typst's parse of the rewritten text starts a block
/// in exactly the marked runs; and reading the rewrite back gives the text. Only at a blank line:
/// Typst's parse of the text as typed starts a block in exactly the marked runs.
fn check(section: &Section) -> Result<(), String> {
    let text = section.text();
    let expected = &section.annotated;
    let runs = runs(&text);
    let differs = |what: &str, produced: String| {
        if produced == *expected { Ok(()) } else { Err(format!("{what}\nexpected:\n{expected}\nproduced:\n{produced}")) }
    };
    if !section.at_every_line {
        let ends = block_starts(&text).into_iter().map(|at| (runs[&at], END)).collect();
        return differs("Typst's parse of the text as typed starts blocks elsewhere.", annotated(&text, ends));
    }
    let written = written(&text);
    let mut marks = BTreeMap::new();
    for &(at, how) in &written {
        match how {
            Written::Twice => { marks.entry(runs[&at]).or_insert(END); }
            Written::Gap => { marks.insert(at, GAP); }
        }
    }
    differs("The rewrite writes other line endings or Gaps.", annotated(&text, marks.clone()))?;

    let (typst, to_text) = rewritten(&text, &written);
    let ends = block_starts(&typst).into_iter().map(|at| {
        let run = runs[&to_text[at]];
        (run, if marks.get(&run) == Some(&GAP) { GAP } else { END })
    });
    differs("Typst's parse of the rewritten text starts blocks elsewhere.", annotated(&text, ends.collect()))?;

    let read = unwritten(&typst);
    if read != text {
        return Err(format!("The rewrite doesn't read back as the text.\nexpected:\n{text}\nread back:\n{read}\nfrom:\n{typst}"));
    }
    Ok(())
}

/// `text` with `marks` (by the byte of the line ending each goes before).
fn annotated(text: &str, marks: BTreeMap<usize, char>) -> String {
    let mut out = String::with_capacity(text.len() + 2 * marks.len());
    let mut from = 0;
    for (at, mark) in marks {
        out.push_str(&text[from..at]);
        out.push(mark);
        from = at;
    }
    out.push_str(&text[from..]);
    out
}

/// Each line ending in `text` (bytes), with the first line ending of its run: the run of line
/// endings with only spaces or tabs between them that it's in.
fn runs(text: &str) -> HashMap<usize, usize> {
    let mut out = HashMap::new();
    let mut run = None;
    for (at, c) in text.char_indices() {
        match c {
            '\n' => { out.insert(at, *run.get_or_insert(at)); }
            ' ' | '\t' => {}
            _ => run = None,
        }
    }
    out
}

/// `text` as `written` writes it for Typst, with the byte in `text` each byte of it was written
/// from (and one past the end).
fn rewritten(text: &str, written: &[(usize, Written)]) -> (String, Vec<usize>) {
    let mut typst = String::with_capacity(2 * text.len());
    let mut to_text = Vec::with_capacity(2 * text.len());
    let mut written = written.iter().peekable();
    for (at, c) in text.char_indices() {
        let how = written.next_if(|(line_ending, _)| *line_ending == at);
        let piece = how.map_or(&text[at..at + c.len_utf8()], |(_, how)| how.typst());
        typst.push_str(piece);
        to_text.extend(std::iter::repeat_n(at, piece.len()));
    }
    to_text.push(text.len());
    (typst, to_text)
}

/// Where Typst's syntax starts a block at a line ending in `typst`, at any depth of markup: the
/// first line ending of each paragraph break, and of each line ending before or after a heading
/// or a list, numbered-list or term item. (Bytes.)
fn block_starts(typst: &str) -> Vec<usize> {
    let mut out = Vec::new();
    starts_in(&typst_syntax::parse(typst), 0, &mut out);
    out
}

fn starts_in(node: &SyntaxNode, start: usize, out: &mut Vec<usize>) {
    let children: Vec<&SyntaxNode> = node.children().collect();
    let block = |i: Option<usize>| {
        i.and_then(|i| children.get(i))
            .is_some_and(|c| matches!(c.kind(), SyntaxKind::Heading | SyntaxKind::ListItem | SyntaxKind::EnumItem | SyntaxKind::TermItem))
    };
    let mut at = start;
    for (i, child) in children.iter().enumerate() {
        if node.kind() == SyntaxKind::Markup && matches!(child.kind(), SyntaxKind::Space | SyntaxKind::Parbreak)
            && let Some(line_ending) = child.leaf_text().find('\n')
            && (child.kind() == SyntaxKind::Parbreak || block(i.checked_sub(1)) || block(Some(i + 1)))
        {
            out.push(at + line_ending);
        }
        starts_in(child, at, out);
        at += child.len();
    }
}

/// The cases in `file`, each checked to be well-formed: markers only right before the first
/// line ending of a run, and both sections the same text once they're taken out.
pub(crate) fn read(file: &str) -> Result<Vec<Case>, String> {
    let lines: Vec<&str> = file.split('\n').collect();
    let header = |line: &&str| line.starts_with("=== ");
    let mut at = lines.iter().position(header).ok_or("no cases")?;
    let mut cases = Vec::new();
    while at < lines.len() {
        let title = lines[at]["=== ".len()..].trim().to_string();
        let name = format!("=== {title}");
        let end = lines[at + 1..].iter().position(header).map_or(lines.len(), |n| at + 1 + n);
        // One blank line ends a case: the line ending before it and its own are separators.
        let Some((&"", mut rest)) = lines[at + 1..end].split_last() else {
            return Err(format!("{name}: a case ends with a blank line before the next case or the end of the file"));
        };
        let mut sections: Vec<Section> = Vec::new();
        if rest.is_empty() {
            return Err(format!("{name}: a case has a `--- line` or `--- blank` section"));
        }
        while let Some((first, after)) = rest.split_first() {
            let at_every_line = match *first {
                "--- line" => true,
                "--- blank" => false,
                _ => return Err(format!("{name}: {first:?} is not `--- line` or `--- blank`")),
            };
            if sections.iter().any(|s| s.at_every_line == at_every_line) {
                return Err(format!("{name}: `{first}` twice"));
            }
            let next = after.iter().position(|line| line.starts_with("--- ")).unwrap_or(after.len());
            sections.push(Section { at_every_line, annotated: after[..next].join("\n") });
            rest = &after[next..];
        }
        let case = Case { title, sections };
        well_formed(&case).map_err(|why| format!("{name}: {why}"))?;
        cases.push(case);
        at = end;
    }
    Ok(cases)
}

/// Markers only right before the first line ending of a run, and the same text in both sections.
fn well_formed(case: &Case) -> Result<(), String> {
    for section in &case.sections {
        let annotated = &section.annotated;
        for (at, marker) in annotated.match_indices([END, GAP]) {
            let line = annotated[..at].rsplit('\n').next().unwrap_or_default();
            if !annotated[at + marker.len()..].starts_with('\n') {
                return Err(format!("--- {}: {marker} is not right before a line ending, after {line:?}", section.setting()));
            }
            if annotated[..at].trim_end_matches([' ', '\t']).ends_with('\n') {
                return Err(format!("--- {}: {marker} is not on the first line ending of its run, after {line:?}", section.setting()));
            }
        }
    }
    if let [one, two] = &case.sections[..] && one.text() != two.text() {
        return Err(format!("the sections are not the same text without their markers:\n{:?}\n{:?}", one.text(), two.text()));
    }
    Ok(())
}

#[cfg(test)]
mod test {
    use super::*;

    #[test]
    fn every_case_holds_by_what_typst_prints() {
        let mut failures = Vec::new();
        for case in cases() {
            for section in &case.sections {
                if let Err(why) = check(section) {
                    failures.push(format!("=== {}\n--- {}: {why}", case.title, section.setting()));
                }
            }
        }
        assert!(failures.is_empty(), "{} failing:\n\n{}", failures.len(), failures.join("\n\n"));
    }

    fn fails(file: &str, why: &str) {
        match read(file) {
            Ok(_) => panic!("read as well-formed: {file:?}"),
            Err(message) => {
                assert!(message.contains("=== the case"), "doesn't name the case: {message}");
                assert!(message.contains(why), "doesn't say {why:?}: {message}");
            }
        }
    }

    #[test]
    fn a_well_formed_case_is_read_with_its_sections() {
        let cases = read("Anything before the first case.\n\n=== the case\n--- line\nOne.¶\nTwo.\n--- blank\nOne.\nTwo.\n\n=== the next\n--- blank\nEnd.\n\n").unwrap();
        assert_eq!(cases.len(), 2);
        assert_eq!(cases[0].title, "the case");
        assert_eq!(cases[0].sections.len(), 2);
        assert!(cases[0].sections[0].at_every_line);
        assert_eq!(cases[0].sections[0].annotated, "One.¶\nTwo.");
        assert_eq!(cases[0].sections[1].text(), "One.\nTwo.");
        // The last case's text ends with a line ending: one more than the separating blank line.
        assert_eq!(cases[1].sections[0].annotated, "End.\n");
    }

    #[test]
    fn a_marker_in_the_text_is_malformed() {
        fails("=== the case\n--- line\nOne.¶ Two.\n\n", "not right before a line ending");
        fails("=== the case\n--- line\nOne.¶\n", "not right before a line ending"); // the separator isn't the text's
    }

    #[test]
    fn sections_that_disagree_are_malformed() {
        fails("=== the case\n--- line\nOne.¶\nTwo.\n--- blank\nOne.\nTwo\n\n", "not the same text");
    }

    #[test]
    fn a_marker_on_a_later_line_ending_of_a_run_is_malformed() {
        fails("=== the case\n--- line\nOne.\n \t§\nTwo.\n\n", "not on the first line ending of its run");
    }

    #[test]
    fn a_case_needs_known_sections_and_a_blank_line_after_it() {
        fails("=== the case\n--- lines\nOne.\n\n", "`--- line` or `--- blank`");
        fails("=== the case\nOne.\n\n", "`--- line` or `--- blank`");
        fails("=== the case\n--- line\nOne.\n--- line\nOne.\n\n", "twice");
        fails("=== the case\n--- line\nOne.\n=== next\n--- line\nTwo.\n\n", "a blank line");
        fails("=== the case\n--- line\nOne.", "a blank line");
    }
}
