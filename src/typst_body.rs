//! A Work's text as Typst, for everything compiled: the Page preview, the Exports and the Text
//! file (ADR 0024). One `TypstBody` writes it, and answers every question about where a place
//! in the Work's text is in that Typst, and the reverse.
//!
//! An Inclusion (ADR 0015) is written out as a block, and the included Work's text in it is a
//! `TypstBody` of its own, built by that Work's own setting: places in it map through the
//! Inclusion (`included`) into the body around it, and back (`Place::inside`).

use std::cell::Cell;
use std::collections::HashMap;
use std::ops::Range;
use crate::change::INCLUSION;
use crate::doc::Doc;
use crate::ids::CharId;
use crate::paragraphs;
use crate::text_file::inclusion_block;

/// A Work's text as Typst, and where each place in the text is in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypstBody {
    typst: String,
    /// The characters of the text written as something other than themselves, in order.
    rewritten: Vec<Rewritten>,
    /// Every `EVERY`th character of the text: where it is in both, so a position question only
    /// walks the characters after the checkpoint before it.
    checkpoints: Vec<Checkpoint>,
    /// The Inclusions written out as blocks, in order (not one only in the open burst, which is
    /// written as nothing).
    blocks: Vec<Block>,
    /// Where the Work's own text names an Image (a name with no `/`): the bytes in the body the
    /// names start at. Where the body is spliced into another, they're named in its Work's folder.
    names: Vec<usize>,
}

/// How many characters of the text there are between checkpoints.
const EVERY: usize = 256;

/// A character of the Work's text written as something other than itself: a line ending written
/// twice or as a Gap (ADR 0024), one followed by Footnotes, or an Inclusion written out (or, in
/// the open burst, as nothing).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Rewritten {
    /// Where it is in the text (UTF-16).
    at: usize,
    /// How long what it's written as is (bytes).
    len: usize,
    /// The character it is in the text.
    c: char,
}

/// A character of the text and where it is in the body.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Checkpoint {
    /// Where it is in the text (UTF-16) and in the body (bytes).
    at: usize,
    byte: usize,
    /// How many line endings the text has before it.
    lines: usize,
    /// How many of `rewritten` come before it.
    rewritten: usize,
}

/// An Inclusion written out as its block.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Block {
    inclusion: CharId,
    /// Where its character is in the text (UTF-16).
    at: usize,
    /// The included text in it, if it's shown.
    spliced: Option<Spliced>,
}

/// An included Work's body as it's written into its Inclusion's block: from `start` (a byte in
/// the body around it), with each of its Image names in that Work's folder (`prefix` bytes more
/// before each).
#[derive(Clone, Debug, PartialEq, Eq)]
struct Spliced {
    body: TypstBody,
    start: usize,
    prefix: usize,
}

impl Spliced {
    /// A byte of the included body as a byte in the body around it. On an Image name, the
    /// start of its folder.
    fn to_outer(&self, byte: usize) -> usize {
        self.start + byte + self.prefix * self.body.names.partition_point(|&n| n < byte)
    }

    /// `to_outer`, but on an Image name, the name itself (after its folder).
    fn to_outer_after(&self, byte: usize) -> usize {
        self.start + byte + self.prefix * self.body.names.partition_point(|&n| n <= byte)
    }

    /// A byte in the body around it (`contains`) as a byte of the included body. In an Image
    /// name's folder, the name's start.
    fn to_inner(&self, byte: usize) -> usize {
        let at = byte - self.start;
        let names = &self.body.names;
        // How many of the names' folders end before `at`.
        let (mut lo, mut hi) = (0, names.len());
        while lo < hi {
            let mid = (lo + hi) / 2;
            if names[mid] + (mid + 1) * self.prefix <= at { lo = mid + 1 } else { hi = mid }
        }
        match names.get(lo) {
            Some(&name) if at >= name + lo * self.prefix => name,
            _ => at - lo * self.prefix,
        }
    }

    /// Whether a byte of the body around it is in the included text (its end included).
    fn contains(&self, byte: usize) -> bool {
        let len = self.body.typst.len() + self.prefix * self.body.names.len();
        (self.start..=self.start + len).contains(&byte)
    }
}

/// Where a byte of the body is in the Work's text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Place {
    /// UTF-16, in this Work's text. In something written as more than one character (a line
    /// ending written twice or as a Gap, an Inclusion's block), that character.
    pub at: usize,
    /// The line of this Work's text it's on, from 1.
    pub line: usize,
    /// Some when the byte is in an Inclusion's block.
    pub inside: Option<Inside>,
}

/// The Inclusion a byte of the body is in, and where in its text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inside {
    /// The Inclusion's character.
    pub inclusion: CharId,
    /// Where it is in the included Work's text; None in the block's title, markers or note.
    pub place: Option<Box<Place>>,
}

/// An Inclusion's body as seen from a body it's written into, at any depth (see `included`).
pub struct Nested<'a> {
    /// The Inclusions from the outer body in.
    through: Vec<&'a Spliced>,
}

impl<'a> Nested<'a> {
    /// The included Work's body.
    pub fn body(&self) -> &'a TypstBody {
        &self.through.last().expect("one at least").body
    }

    /// A place in the included Work's text (UTF-16) as a byte in the outer body (see
    /// `TypstBody::to_body`). On an Image name, the start of its folder.
    pub fn to_body(&self, at: usize) -> usize {
        self.through.iter().rev().fold(self.body().to_body(at), |byte, spliced| spliced.to_outer(byte))
    }

    /// A range of the included Work's text as bytes in the outer body (see
    /// `TypstBody::to_body_range`): an Image name's folder is left out at either end.
    pub fn to_body_range(&self, range: Range<usize>) -> Range<usize> {
        let inner = self.body().to_body_range(range);
        let start = self.through.iter().rev().fold(inner.start, |byte, spliced| spliced.to_outer_after(byte));
        let end = self.through.iter().rev().fold(inner.end, |byte, spliced| spliced.to_outer(byte));
        start..end.max(start)
    }

    /// An Inclusion inside this one, as seen from the outer body.
    pub fn included(&self, at: CharId) -> Option<Nested<'a>> {
        let spliced = self.body().spliced(at)?;
        let mut through = self.through.clone();
        through.push(spliced);
        Some(Nested { through })
    }
}

/// Writes a body a character of the text at a time, keeping its position index.
struct Writer {
    body: TypstBody,
    /// Where the next character is in the text: in characters, UTF-16, and after how many lines.
    chars: usize,
    at: usize,
    lines: usize,
}

impl Writer {
    /// A body for a text whose first character is at `at` (UTF-16), after `lines` lines.
    fn new(capacity: usize, at: usize, lines: usize) -> Writer {
        let body = TypstBody {
            typst: String::with_capacity(capacity), rewritten: Vec::new(), checkpoints: Vec::new(), blocks: Vec::new(), names: Vec::new(),
        };
        Writer { body, chars: 0, at, lines }
    }

    /// The text's next character, `c`, written as itself (None) or as `written`.
    fn write(&mut self, c: char, written: Option<&str>) {
        let body = &mut self.body;
        if self.chars.is_multiple_of(EVERY) {
            body.checkpoints.push(Checkpoint { at: self.at, byte: body.typst.len(), lines: self.lines, rewritten: body.rewritten.len() });
        }
        match written {
            None => body.typst.push(c),
            Some(written) => {
                body.rewritten.push(Rewritten { at: self.at, len: written.len(), c });
                body.typst.push_str(written);
            }
        }
        self.chars += 1;
        self.at += c.len_utf16();
        self.lines += usize::from(c == '\n');
    }

    /// The Inclusion whose character is next, written out as its block (see `block`).
    fn inclusion(&mut self, id: CharId, inclusion: Option<&Inclusion>) {
        let (block, spliced) = block(id, inclusion);
        let start = self.body.typst.len();
        let spliced = spliced.map(|s| Spliced { start: start + s.start, ..s });
        self.body.blocks.push(Block { inclusion: id, at: self.at, spliced });
        self.write(INCLUSION, Some(&block));
    }

    fn done(mut self) -> TypstBody {
        if self.body.checkpoints.is_empty() {
            self.body.checkpoints.push(Checkpoint { at: self.at, byte: 0, lines: self.lines, rewritten: 0 });
        }
        self.body
    }
}

/// One character of the text, as a walk through the body meets it.
struct Step {
    /// Where it is in the text (UTF-16) and in the body (bytes).
    at: usize,
    byte: usize,
    /// How long it is in the text (UTF-16) and in the body (bytes).
    units: usize,
    len: usize,
}

impl TypstBody {
    /// The Page preview's body: the editor's text (open burst included), Paragraphs by the
    /// Work's own setting, Image names as typed.
    pub fn of(doc: &Doc, inclusions: &Inclusions) -> TypstBody {
        TypstBody::build(Text::editor(doc), inclusions, &How::default())
    }

    /// Every other case: a Milestone, an Export, the Text file, an included Work's body.
    pub fn build(text: Text, inclusions: &Inclusions, how: &How) -> TypstBody {
        BUILT.with(|built| built.set(built.get() + 1));
        let written = if text.at_every_line { paragraphs::written(&text.text) } else { Vec::new() };
        let mut rewritten = written.into_iter().peekable();
        let mut names = crate::images::named_in(&text.text).into_iter()
            .filter(|name| !name.is_empty() && !text.text[name.clone()].contains('/'))
            .map(|name| name.start)
            .peekable();
        let mut notes: Vec<&(usize, String)> = how.notes.iter().collect();
        notes.sort_by_key(|&&(at, _)| at); // (stable: notes at one place print in their order)
        let mut notes = notes.into_iter().peekable();
        let mut ids = text.inclusions.iter();
        let mut out = Writer::new(text.text.len() + text.text.len() / 8, text.at, text.lines);
        for (byte, c) in text.text.char_indices() {
            if names.next_if_eq(&byte).is_some() {
                out.body.names.push(out.body.typst.len());
            }
            if c == INCLUSION {
                match ids.next() {
                    Some(&Some(id)) => out.inclusion(id, inclusions.get(&id)),
                    // One only in the open burst is written as nothing: there's nothing to show yet.
                    _ => out.write(c, Some("")),
                }
                continue;
            }
            let how = rewritten.next_if(|&(at, _)| at == byte).map(|(_, how)| how.typst());
            // Footnotes after it: what's written there goes after them.
            let after = out.at + c.len_utf16();
            while notes.next_if(|&&(at, _)| at < after).is_some() {} // (none can be printed inside a character)
            let mut footnotes = String::new();
            while let Some((_, note)) = notes.next_if(|&&(at, _)| at == after) {
                footnotes.push_str(&format!("#footnote[{note}]"));
            }
            if footnotes.is_empty() {
                out.write(c, how);
            } else {
                let mut written = how.map_or_else(|| c.to_string(), str::to_string);
                written.push_str(&footnotes);
                out.write(c, Some(&written));
            }
        }
        out.done()
    }

    /// No Doc and no rewrite: `text` as it is.
    pub fn plain(text: &str) -> TypstBody {
        let mut out = Writer::new(text.len(), 0, 0);
        for c in text.chars() {
            out.write(c, None);
        }
        out.done()
    }

    /// The Typst.
    pub fn text(&self) -> &str {
        &self.typst
    }

    /// A place in the Work's text (UTF-16) as a byte in the body. On a character written as more
    /// than itself, the start of what it was written as. Before the text, its start; past the
    /// end, the end; in the middle of a character, its start.
    pub fn to_body(&self, at: usize) -> usize {
        let from = self.checkpoints.partition_point(|c| c.at <= at).saturating_sub(1);
        let (step, _) = self.walk(from, |s| s.at + s.units <= at);
        step.byte
    }

    /// A range of the Work's text (UTF-16) as bytes in the body: from where its first character
    /// is written (see `to_body`) to right after its last character itself, leaving out what's
    /// written after that character (Footnotes, the rest of a line ending written twice or as a
    /// Gap). An Inclusion's character is its whole block. A range ending before it starts is
    /// empty.
    pub fn to_body_range(&self, range: Range<usize>) -> Range<usize> {
        let start = self.to_body(range.start);
        start..self.end_to_body(range.end).max(start)
    }

    /// A place in the Work's text as the end of a range (see `to_body_range`).
    fn end_to_body(&self, at: usize) -> usize {
        let from = self.checkpoints.partition_point(|c| c.at < at).saturating_sub(1);
        // The character that ends at `at`.
        let (step, _) = self.walk(from, |s| s.at + s.units < at);
        if step.units == 0 || step.at + step.units != at {
            return step.byte; // the end; the text's start; the middle of a character
        }
        match self.rewritten.binary_search_by_key(&step.at, |r| r.at) {
            // Written as itself and then more: a line ending is written first, a Footnote after.
            Ok(k) if self.rewritten[k].c != INCLUSION => step.byte + self.rewritten[k].c.len_utf8(),
            _ => step.byte + step.len,
        }
    }

    /// A byte in the body as a place in the Work's text. Past the end, the end; in the middle of
    /// a character, that character.
    pub fn to_text(&self, byte: usize) -> Place {
        let mut byte = byte.min(self.typst.len());
        while !self.typst.is_char_boundary(byte) {
            byte -= 1;
        }
        // The last checkpoint before the byte (an Inclusion in the open burst, written as
        // nothing, shares its byte with the character after it: the walk stops on it).
        let from = self.checkpoints.partition_point(|c| c.byte < byte).saturating_sub(1);
        let (step, lines) = self.walk(from, |s| s.byte + s.len <= byte && (s.len > 0 || s.byte < byte));
        let inside = self.blocks.binary_search_by_key(&step.at, |b| b.at).ok().map(|k| {
            let block = &self.blocks[k];
            let place = block.spliced.as_ref().filter(|s| s.contains(byte)).map(|s| Box::new(s.body.to_text(s.to_inner(byte))));
            Inside { inclusion: block.inclusion, place }
        });
        Place { at: step.at, line: lines + 1, inside }
    }

    /// An Inclusion's body, as seen from this one: None if it isn't written out here, or can't
    /// be shown.
    pub fn included(&self, at: CharId) -> Option<Nested<'_>> {
        self.spliced(at).map(|spliced| Nested { through: vec![spliced] })
    }

    fn spliced(&self, at: CharId) -> Option<&Spliced> {
        self.blocks.iter().find(|b| b.inclusion == at)?.spliced.as_ref()
    }

    /// Walks the text from checkpoint `from`, a character at a time, while `go_on` says to: the
    /// character it stopped on (or the end), and how many line endings come before it.
    fn walk(&self, from: usize, go_on: impl Fn(&Step) -> bool) -> (Step, usize) {
        let c = self.checkpoints[from];
        let (mut at, mut byte, mut lines, mut k) = (c.at, c.byte, c.lines, c.rewritten);
        loop {
            let (units, len, newline) = match self.rewritten.get(k).filter(|r| r.at == at) {
                Some(r) => (r.c.len_utf16(), r.len, r.c == '\n'),
                None => match self.typst[byte..].chars().next() {
                    Some(c) => (c.len_utf16(), c.len_utf8(), c == '\n'),
                    None => (0, 0, false), // the end
                },
            };
            let step = Step { at, byte, units, len };
            if units == 0 || !go_on(&step) {
                return (step, lines);
            }
            if self.rewritten.get(k).is_some_and(|r| r.at == at) {
                k += 1;
            }
            at += units;
            byte += len;
            lines += usize::from(newline);
        }
    }
}

thread_local! {
    static BUILT: Cell<usize> = const { Cell::new(0) };
}

/// How many bodies this thread has written from a Work's text (`of` and `build`, not `plain`),
/// so a test can show that an Export writes its text once.
pub fn built() -> usize {
    BUILT.with(Cell::get)
}

/// An Inclusion's block (see `text_file::inclusion_block`), and the included body in it, with
/// its start in the block. One with no entry is a placeholder; one that can't be shown, a note
/// saying why.
fn block(id: CharId, inclusion: Option<&Inclusion>) -> (String, Option<Spliced>) {
    let Some(inclusion) = inclusion else { return (inclusion_block(id, "an Inclusion", ""), None) };
    let label = &inclusion.label;
    match &inclusion.shown {
        Err(why) => (inclusion_block(id, label, &format!("#[\n\n#emph({})\n\n]", string(&format!("[{label}: {why}]")))), None),
        Ok(included) => {
            let folder = format!("{}{}/", crate::images::INCLUDED, included.key);
            let (wrapped, at) = included.wrapped(&included.in_folder(&folder));
            let block = inclusion_block(id, label, &wrapped);
            let start = block.find('\n').map_or(0, |n| n + 1) + at;
            (block, Some(Spliced { body: included.body.clone(), start, prefix: folder.len() }))
        }
    }
}

/// TEMPORARY, remove with typst-body issue 04 (the Text file written by `TypstBody`): the block
/// the Text file writes for an Inclusion.
pub fn block_of(id: CharId, inclusion: &Inclusion) -> String {
    block(id, Some(inclusion)).0
}

/// A Work's text to write as Typst: the text, its Inclusions' characters, and where its
/// Paragraphs end.
#[derive(Clone, Debug)]
pub struct Text {
    text: String,
    /// The character of each Inclusion in `text`, in order; None for one only in the open burst.
    inclusions: Vec<Option<CharId>>,
    at_every_line: bool,
    /// Where `text` starts in its Work's text (UTF-16), and after how many line endings.
    at: usize,
    lines: usize,
}

impl Text {
    /// The text the Author sees in the editor, the open burst included.
    pub fn editor(doc: &Doc) -> Text {
        Text { text: doc.text(), inclusions: doc.text_inclusions(), at_every_line: paragraphs::at_every_line(doc), at: 0, lines: 0 }
    }

    /// The History's text, without the open burst: a Milestone's, an Export's, the Text file's.
    pub fn committed(doc: &Doc) -> Text {
        let inclusions = doc.inclusions().into_iter().map(|(id, _)| Some(id)).collect();
        Text { text: doc.committed_text(), inclusions, at_every_line: paragraphs::at_every_line(doc), at: 0, lines: 0 }
    }

    /// The History's text from character `chars.start` to `chars.end`, such as one Chapter. Its
    /// places and lines are still the whole Work's.
    pub fn chapter(doc: &Doc, chars: Range<usize>) -> Text {
        let (mut text, mut at, mut lines) = (String::new(), 0, 0);
        for (i, c) in doc.committed_text().chars().enumerate().take(chars.end) {
            if i < chars.start {
                at += c.len_utf16();
                lines += usize::from(c == '\n');
            } else {
                text.push(c);
            }
        }
        let inclusions = doc.inclusions().into_iter().filter(|(_, i)| chars.contains(i)).map(|(id, _)| Some(id)).collect();
        Text { text, inclusions, at_every_line: paragraphs::at_every_line(doc), at, lines }
    }
}

/// What each Inclusion in a body is written as, by its character. One with no entry is written
/// as a placeholder block that reads back as the same Inclusion.
pub type Inclusions = HashMap<CharId, Inclusion>;

/// An Inclusion to write out.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inclusion {
    /// What it includes, as the Author reads it: "Zampanò", or "Zampanò: The Navidson Record".
    pub label: String,
    /// What it shows, or why it can't be shown.
    pub shown: Result<Included, String>,
}

/// An included Work's text, and how it's set in the including Work's Look.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Included {
    /// Built by the included Work's own setting, its Image names as typed.
    pub body: TypstBody,
    /// The included Work's Image folder key (`images::included_key`).
    pub key: String,
    /// The included Work's language ("" for none).
    pub language: String,
    /// A whole Work's title, and its author's name when it's to be shown; None for a Chapter.
    pub heading: Option<(String, Option<String>)>,
    /// Styles for this Inclusion only, as Typst.
    pub styles: Vec<String>,
    /// The name its Styles are scoped by (see `SCOPE_START`): the included Work's.
    pub scope_name: String,
}

/// The labels of the markers around an Inclusion with Styles of its own: invisible and moving
/// nothing, so a `.docx` Export can give its text styles of its own ("Normal (Zampanò)").
pub const SCOPE_START: &str = "wrtier-inclusion-start";
pub const SCOPE_END: &str = "wrtier-inclusion-end";

impl Included {
    /// The body's Typst with its Image names in `folder`.
    fn in_folder(&self, folder: &str) -> String {
        let typst = &self.body.typst;
        let mut out = String::with_capacity(typst.len() + folder.len() * self.body.names.len());
        let mut last = 0;
        for &name in &self.body.names {
            out.push_str(&typst[last..name]);
            out.push_str(folder);
            last = name;
        }
        out.push_str(&typst[last..]);
        out
    }

    /// `text` as Typst that renders in the including Work's Look: in its own language, a whole
    /// Work under its title (labelled `<inclusion-title>`, its author's name `<inclusion-author>`
    /// metadata, so a Style can show them its own way) with its Chapters a level down, then its
    /// own Styles, kept apart from the text around it by paragraph breaks. With Styles of its
    /// own, the text after the title is bracketed by `SCOPE_START` and `SCOPE_END` metadata.
    /// Returns the Typst, and where in it (in bytes) `text` starts.
    fn wrapped(&self, text: &str) -> (String, usize) {
        let mut out = String::from("#[\n\n");
        if !self.language.trim().is_empty() {
            out.push_str(&format!("#set text({})\n", text_language(&self.language)));
        }
        if let Some((title, author)) = &self.heading {
            out.push_str(&format!("#heading(level: 1, {})<inclusion-title>\n", string(title)));
            if let Some(author) = author {
                out.push_str(&format!("#metadata({})<inclusion-author>\n", string(author)));
            }
            out.push_str("#set heading(offset: 1)\n");
        }
        let scoped = !self.styles.is_empty();
        if scoped {
            out.push_str(&format!("#metadata({})<{SCOPE_START}>\n", string(&self.scope_name)));
        }
        for style in &self.styles {
            out.push_str(style);
            if !style.ends_with('\n') {
                out.push('\n');
            }
        }
        let at = out.len();
        out.push_str(text);
        out.push_str("\n\n");
        if scoped {
            out.push_str(&format!("#metadata(none)<{SCOPE_END}>\n"));
        }
        out.push(']');
        (out, at)
    }
}

/// How a body is written, beyond the text's own setting.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct How {
    /// Footnotes to print after places in the text (UTF-16), each its body as Typst: an
    /// included Work's Annotations (ADR 0020). Those at one place print in this order.
    pub notes: Vec<(usize, String)>,
}

/// A Typst string literal for `s` (on one line).
pub fn string(s: &str) -> String {
    format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"").replace(['\n', '\r'], " "))
}

/// A language as it's kept: the language in small letters and the region in capitals ("en-GB").
pub fn normal_language(language: &str) -> String {
    let language = language.trim();
    match language.split_once('-') {
        Some((lang, region)) => format!("{}-{}", lang.to_ascii_lowercase(), region.to_ascii_uppercase()),
        None => language.to_ascii_lowercase(),
    }
}

/// A language as `#set text(…)`'s arguments: `lang: "en"`, and `region: "GB"` if it has one.
pub fn text_language(language: &str) -> String {
    let language = normal_language(language);
    match language.split_once('-') {
        Some((lang, region)) => format!("lang: {}, region: {}", string(lang), string(region)),
        None => format!("lang: {}", string(&language)),
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use crate::change::PREAMBLE_RECORD;
    use crate::doc::Doc;
    use crate::ids::DeviceId;

    /// A Work holding `text`, its Paragraphs ending at every line ending or only at blank lines.
    fn work(text: &str, at_every_line: bool) -> Doc {
        let mut doc = Doc::new(DeviceId(1));
        if !text.is_empty() {
            doc.insert_local(0, text, 1_000);
        }
        let setting = if at_every_line { crate::paragraphs::AT_LINE } else { crate::paragraphs::AT_BLANK };
        doc.set_field_local(PREAMBLE_RECORD, crate::paragraphs::FIELD, setting, 1_000);
        doc
    }

    /// Text with no Inclusions, its Paragraph setting, and the body it's written as.
    const TABLE: &[(&str, bool, &str)] = &[
        // Only at blank lines, as in Typst: written as typed.
        ("One.\nTwo.\n\nThree.", false, "One.\nTwo.\n\nThree."),
        ("#image(\"rain.png\")\nIt fell.", false, "#image(\"rain.png\")\nIt fell."),
        // At every line ending: each line ending that ends a Paragraph written twice.
        ("One.\nTwo.\nThree.", true, "One.\n\nTwo.\n\nThree."),
        // A Gap: a blank line between Paragraphs of prose, written as its call.
        ("One.\n\nTwo.", true, "One.\n\n#wrtier-gap()\n\n\nTwo."),
        // A blank line after a heading is no Gap.
        ("= Rain\n\nIt fell.", true, "= Rain\n\n\n\nIt fell."),
        // A line ending after `\` goes on in the same Paragraph.
        ("Roses are red,\\\nviolets are blue.\nNext.", true, "Roses are red,\\\nviolets are blue.\n\nNext."),
        // Code, strings, comments, raw text and maths are left alone.
        ("#set text(\n  size: 12pt,\n)\nNext.", true, "#set text(\n  size: 12pt,\n)\n\nNext."),
        ("#let s = \"a\nb\"\nNext.", true, "#let s = \"a\nb\"\n\nNext."),
        ("/* a\nb */\nNext.", true, "/* a\nb */\n\nNext."),
        ("```\nraw\ntext\n```\nNext.", true, "```\nraw\ntext\n```\n\nNext."),
        ("$ x\n y $\nNext.", true, "$ x\n y $\n\nNext."),
        // Image names as typed.
        ("#image(\"rain.png\")\nIt fell.", true, "#image(\"rain.png\")\n\nIt fell."),
        // Characters of two UTF-16 units and of two bytes.
        ("Rain 😊.\nSnow é.\n\nSun.", true, "Rain 😊.\n\nSnow é.\n\n#wrtier-gap()\n\n\nSun."),
    ];

    #[test]
    fn a_works_text_is_written_as_the_table_says() {
        for &(text, at_every_line, body) in TABLE {
            let doc = work(text, at_every_line);
            assert_eq!(TypstBody::of(&doc, &Inclusions::new()).text(), body, "{text:?}, at every line ending: {at_every_line}");
            assert_eq!(TypstBody::build(Text::committed(&doc), &Inclusions::new(), &How::default()).text(), body, "{text:?}");
        }
    }

    /// Every place in `text` (UTF-16, between characters) maps into `body` and back to itself,
    /// on its own line; and every byte of `body` is on a line of `text`.
    fn round_trips(text: &str, body: &TypstBody) {
        let lines = text.matches('\n').count() + 1;
        let mut at = 0;
        for (byte, c) in text.char_indices().chain([(text.len(), '\n')]) {
            let line = text[..byte].matches('\n').count() + 1;
            let back = body.to_text(body.to_body(at));
            assert_eq!(back, Place { at, line, inside: None }, "{text:?} at {at}, written as {:?}", body.text());
            // Each character's own range is the character itself.
            if byte < text.len() {
                assert_eq!(&body.text()[body.to_body_range(at..at + c.len_utf16())], c.to_string(), "{text:?} at {at}");
            }
            at += c.len_utf16();
        }
        for byte in 0..=body.text().len() {
            let place = body.to_text(byte);
            assert!((1..=lines).contains(&place.line), "{text:?}: byte {byte} is on line {}", place.line);
        }
    }

    #[test]
    fn every_place_maps_into_the_body_and_back() {
        for &(text, at_every_line, _) in TABLE {
            round_trips(text, &TypstBody::of(&work(text, at_every_line), &Inclusions::new()));
        }
        round_trips("Rain 😊.\nSnow.", &TypstBody::plain("Rain 😊.\nSnow."));
    }

    #[test]
    fn a_line_ending_written_as_more_maps_to_the_start_of_what_it_was_written_as() {
        let text = "One.\n\nTwo.\nThree.";
        let body = TypstBody::of(&work(text, true), &Inclusions::new());
        assert_eq!(body.text(), "One.\n\n#wrtier-gap()\n\n\nTwo.\n\nThree.");
        assert_eq!(body.to_body(4), 4, "the Gap's line ending");
        assert_eq!(body.to_body(6), "One.\n\n#wrtier-gap()\n\n\n".len(), "\"Two.\"");
        assert_eq!(body.to_body(10), "One.\n\n#wrtier-gap()\n\n\nTwo.".len(), "its line ending");
        // Inside the Gap's call: its line ending, on the line it ends.
        assert_eq!(body.to_text("One.\n\n#wrtier".len()), Place { at: 4, line: 1, inside: None });
        // Inside a line ending written twice: that line ending.
        assert_eq!(body.to_text("One.\n\n#wrtier-gap()\n\n\nTwo.\n".len()), Place { at: 10, line: 3, inside: None });
    }

    #[test]
    fn a_range_ends_after_its_last_character_not_after_what_is_written_after_it() {
        // Footnotes printed after its last character.
        let how = How { notes: vec![(12, "Truant.".into()), (21, "Last.".into())] };
        let body = TypstBody::build(Text::committed(&work("The rain had stopped.", false)), &Inclusions::new(), &how);
        assert_eq!(body.text(), "The rain had#footnote[Truant.] stopped.#footnote[Last.]");
        assert_eq!(&body.text()[body.to_body_range(4..12)], "rain had");
        assert_eq!(&body.text()[body.to_body_range(12..21)], " stopped.");
        // A line ending written twice, or as a Gap: only the line ending itself.
        let body = TypstBody::of(&work("One.\n\nTwo.\nThree.", true), &Inclusions::new());
        assert_eq!(body.text(), "One.\n\n#wrtier-gap()\n\n\nTwo.\n\nThree.");
        assert_eq!(&body.text()[body.to_body_range(0..5)], "One.\n");
        assert_eq!(&body.text()[body.to_body_range(6..11)], "Two.\n");
        assert_eq!(&body.text()[body.to_body_range(6..10)], "Two.");
        // An Inclusion's character: its whole block.
        let case = cases().remove(0);
        let body = TypstBody::of(&case.outer, &case.inclusions);
        assert_eq!(&body.text()[body.to_body_range(5..6)], &case.body["One.\n".len()..case.body.len() - "\nTwo.".len()]);
        // Empty, back to front, in the middle of a character, past the end.
        let body = TypstBody::plain("a😊b");
        assert_eq!(body.to_body_range(1..1), 1..1);
        assert_eq!(body.to_body_range(Range { start: 3, end: 1 }), 5..5);
        assert_eq!(body.to_body_range(0..2), 0..1);
        assert_eq!(body.to_body_range(2..9), 1..6);
    }

    #[test]
    fn nothing_is_out_of_range() {
        let text = "Rain é.\nSnow.";
        let body = TypstBody::of(&work(text, true), &Inclusions::new());
        let end = Place { at: text.encode_utf16().count(), line: 2, inside: None };
        assert_eq!(body.to_body(1_000), body.text().len());
        assert_eq!(body.to_text(1_000), end);
        assert_eq!(body.to_text(body.text().len()), end);
        // A byte in the middle of "é" is "é".
        let e = text.find('é').unwrap();
        assert_eq!(body.to_text(e + 1), Place { at: e, line: 1, inside: None });
        // A place in the middle of "😊" is its start.
        let body = TypstBody::plain("a😊b");
        assert_eq!(body.to_body(2), 1);
        assert_eq!(body.to_body(3), 5);
        // An empty body.
        let body = TypstBody::plain("");
        assert_eq!((body.to_body(3), body.to_text(3)), (0, Place { at: 0, line: 1, inside: None }));
    }

    #[test]
    fn a_long_text_maps_as_a_short_one_does() {
        let text: String = (0..400).map(|i| if i % 9 == 8 { "\n".to_string() } else { format!("Line {i} 😊 é.\n") }).collect();
        round_trips(&text, &TypstBody::of(&work(&text, true), &Inclusions::new()));
        round_trips(&text, &TypstBody::of(&work(&text, false), &Inclusions::new()));
    }

    #[test]
    fn an_inclusion_only_in_the_open_burst_is_written_as_nothing() {
        let mut doc = work("One.\nTwo.", true);
        doc.type_text(4, &format!("\n{INCLUSION}"), 2_000);
        assert_eq!(doc.text(), format!("One.\n{INCLUSION}\nTwo."));
        let body = TypstBody::of(&doc, &Inclusions::new());
        assert_eq!(body.text(), "One.\n\n\n\nTwo.");
        // Its place and the one after it are at the same byte; the byte is its place.
        assert_eq!(body.to_body(5), 6);
        assert_eq!(body.to_body(6), 6);
        assert_eq!(body.to_text(6), Place { at: 5, line: 2, inside: None });
        assert_eq!(body.to_text(body.to_body(7)), Place { at: 7, line: 3, inside: None });
    }

    proptest::proptest! {
        #[test]
        fn generated_text_maps_into_the_body_and_back(
            lines in proptest::collection::vec(proptest::prop_oneof![
                "[A-Za-z ,.é😊]{0,12}(\\\\)?",
                proptest::strategy::Just(String::new()),
                proptest::strategy::Just("= Rain".to_string()),
                proptest::strategy::Just("#f(\n  a,\n)".to_string()),
                proptest::strategy::Just("// a note".to_string()),
                proptest::strategy::Just("```\nraw\n```".to_string()),
                proptest::strategy::Just("#let s = \"a\nb\"".to_string()),
            ], 0..60),
            at_every_line: bool,
        ) {
            let text = lines.join("\n");
            round_trips(&text, &TypstBody::of(&work(&text, at_every_line), &Inclusions::new()));
        }
    }

    #[test]
    fn each_body_written_from_a_works_text_is_counted() {
        let before = built();
        let doc = work("One.\nTwo.", true);
        TypstBody::of(&doc, &Inclusions::new());
        TypstBody::build(Text::committed(&doc), &Inclusions::new(), &How::default());
        TypstBody::plain("No Work.");
        assert_eq!(built() - before, 2);
    }

    #[test]
    fn a_plain_body_is_the_text_as_it_is() {
        assert_eq!(TypstBody::plain("One.\nTwo.\n\nThree.").text(), "One.\nTwo.\n\nThree.");
    }

    // ---- Inclusions ----

    /// The IDs of the Inclusions' characters in a Work's History, in order.
    fn ids(doc: &Doc) -> Vec<CharId> {
        doc.inclusions().into_iter().map(|(id, _)| id).collect()
    }

    /// An included Work's body, shown plainly: no language, title or Styles of its own.
    fn shown(body: TypstBody, key: &str) -> Included {
        Included { body, key: key.into(), language: String::new(), heading: None, styles: Vec::new(), scope_name: key.into() }
    }

    fn live(label: &str, included: Included) -> Inclusion {
        Inclusion { label: label.into(), shown: Ok(included) }
    }

    /// `expected` with `{0}`, `{1}`… the IDs given, and `{start}` and `{end}` the start of an
    /// Inclusion's block's first line and its last line.
    fn fill(expected: &str, ids: &[CharId]) -> String {
        let mut out = expected.replace("{start}", "// ---- Included by wrtier").replace("{end}", "// ---- End of the inclusion ----");
        for (k, id) in ids.iter().enumerate() {
            out = out.replace(&format!("{{{k}}}"), &id.to_string());
        }
        out
    }

    /// A Work's text with Inclusions, and the body it's written as.
    struct Case {
        name: &'static str,
        outer: Doc,
        inclusions: Inclusions,
        body: String,
    }

    /// One Inclusion in "One.\n￼\nTwo.", and the body expected (see `fill`).
    fn one(name: &'static str, at_every_line: bool, inclusion: Inclusion, body: &str) -> Case {
        let outer = work(&format!("One.\n{INCLUSION}\nTwo."), at_every_line);
        let id = ids(&outer)[0];
        Case { name, body: fill(body, &[id]), inclusions: Inclusions::from([(id, inclusion)]), outer }
    }

    /// The table of Inclusions.
    fn cases() -> Vec<Case> {
        let rain = |text: &str, at_every_line: bool| TypstBody::of(&work(text, at_every_line), &Inclusions::new());
        let mut cases = vec![
            one("live, plainly", false, live("Rain", shown(rain("The rain.\nIt fell.", false), "rain")),
                "One.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\nThe rain.\nIt fell.\n\n]\n{end}\nTwo."),
            one("live, in its own language, under its title and author, with Styles of its own", false,
                live("Rain", Included {
                    body: rain("The rain.", false), key: "rain".into(), language: "en-gb".into(),
                    heading: Some(("Rain at \"Night\"".into(), Some("Ana Lind".into()))),
                    styles: vec!["#set par(leading: 1em)".into(), "#set text(size: 9pt)\n".into()], scope_name: "Rain".into(),
                }),
                "One.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\n\
                 #set text(lang: \"en\", region: \"GB\")\n#heading(level: 1, \"Rain at \\\"Night\\\"\")<inclusion-title>\n\
                 #metadata(\"Ana Lind\")<inclusion-author>\n#set heading(offset: 1)\n#metadata(\"Rain\")<wrtier-inclusion-start>\n\
                 #set par(leading: 1em)\n#set text(size: 9pt)\nThe rain.\n\n#metadata(none)<wrtier-inclusion-end>\n]\n{end}\nTwo."),
            one("a Chapter: no title", false,
                live("Rain: Two", Included { language: "da".into(), ..shown(rain("= Two", false), "rain") }),
                "One.\n{start} ({0}): Rain: Two. Change it in that Work: edits here are dropped. ----\n#[\n\n#set text(lang: \"da\")\n= Two\n\n]\n{end}\nTwo."),
            one("missing, with a reason", false, Inclusion { label: "Rain".into(), shown: Err("Rain is in the trash.".into()) },
                "One.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\n#emph(\"[Rain: Rain is in the trash.]\")\n\n]\n{end}\nTwo."),
            one("both at every line ending: each written by its own setting", true, live("Rain", shown(rain("A.\nB.", true), "rain")),
                "One.\n\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\nA.\n\nB.\n\n]\n{end}\n\nTwo."),
            one("the included Work's Paragraphs at blank lines, in one at every line ending", true, live("Rain", shown(rain("A.\nB.", false), "rain")),
                "One.\n\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\nA.\nB.\n\n]\n{end}\n\nTwo."),
            one("Annotations' Footnotes, after the text they're on", false,
                live("Rain", shown(TypstBody::build(Text::committed(&work("The rain had stopped.", false)), &Inclusions::new(), &How {
                    notes: vec![(21, "Last.".into()), (12, "Truant.#footnote[Editors.]".into()), (12, "Again.".into())],
                }), "rain")),
                "One.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\n\
                 The rain had#footnote[Truant.#footnote[Editors.]]#footnote[Again.] stopped.#footnote[Last.]\n\n]\n{end}\nTwo."),
            one("Image names, in the included Work's folder", false,
                live("Rain", shown(rain("#image(\"map.png\")\nSee #image(\"/shared/x.png\") and #image(\"\").", false), "rain")),
                "One.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\n\
                 #image(\"/.included/rain/map.png\")\nSee #image(\"/shared/x.png\") and #image(\"\").\n\n]\n{end}\nTwo."),
        ];
        // A committed Inclusion with nothing to write: a placeholder.
        let outer = work(&format!("One.\n{INCLUSION}\nTwo."), false);
        let body = fill("One.\n{start} ({0}): an Inclusion. Change it in that Work: edits here are dropped. ----\n\n{end}\nTwo.", &ids(&outer));
        cases.push(Case { name: "no entry", outer, inclusions: Inclusions::new(), body });
        cases.push(two_deep().0);
        // One only in the open burst, before a committed one: written as nothing, and the
        // committed one is still its own.
        let mut outer = work(&format!("One.\n{INCLUSION}\nTwo."), false);
        let id = ids(&outer)[0];
        outer.type_text(0, &format!("{INCLUSION}\n"), 2_000);
        assert_eq!(outer.text(), format!("{INCLUSION}\nOne.\n{INCLUSION}\nTwo."));
        cases.push(Case {
            name: "one in the open burst before a committed one",
            body: fill("\nOne.\n{start} ({0}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\nThe rain.\n\n]\n{end}\nTwo.", &[id]),
            inclusions: Inclusions::from([(id, live("Rain", shown(rain("The rain.", false), "rain")))]),
            outer,
        });
        cases
    }

    /// "Book" includes "Story", which includes "Rain"; each names an Image of its own. Also
    /// the ID of Rain's Inclusion in Story, and Story's and Rain's bodies.
    fn two_deep() -> (Case, CharId, TypstBody, TypstBody) {
        let rain = TypstBody::of(&work("Rain #image(\"g.png\").", false), &Inclusions::new());
        let story = work(&format!("Story.\n{INCLUSION}\nEnd #image(\"c.png\")."), false);
        let in_story = ids(&story)[0];
        let story = TypstBody::of(&story, &Inclusions::from([(in_story, live("Rain", shown(rain.clone(), "rain")))]));
        let outer = work(&format!("Book.\n{INCLUSION}"), false);
        let in_book = ids(&outer)[0];
        let body = fill(
            "Book.\n{start} ({0}): Story. Change it in that Work: edits here are dropped. ----\n#[\n\n\
             Story.\n{start} ({1}): Rain. Change it in that Work: edits here are dropped. ----\n#[\n\n\
             Rain #image(\"/.included/rain/g.png\").\n\n]\n{end}\n\
             End #image(\"/.included/story/c.png\").\n\n]\n{end}",
            &[in_book, in_story],
        );
        let inclusions = Inclusions::from([(in_book, live("Story", shown(story.clone(), "story")))]);
        (Case { name: "two deep", body, inclusions, outer }, in_story, story, rain)
    }

    #[test]
    fn inclusions_are_written_as_the_table_says() {
        for case in cases() {
            let body = TypstBody::of(&case.outer, &case.inclusions);
            assert_eq!(body.text(), case.body, "{}", case.name);
            if case.outer.burst().is_none() {
                let committed = TypstBody::build(Text::committed(&case.outer), &case.inclusions, &How::default());
                assert_eq!(committed.text(), case.body, "{}, committed", case.name);
            }
        }
    }

    #[test]
    fn every_place_around_inclusions_maps_into_the_body_and_back() {
        for case in cases() {
            let text = case.outer.text();
            let burst = case.outer.burst().is_some(); // its Inclusion is at 0
            let body = TypstBody::of(&case.outer, &case.inclusions);
            let mut at = 0;
            for (byte, c) in text.char_indices().chain([(text.len(), '\n')]) {
                let line = text[..byte].matches('\n').count() + 1;
                let back = body.to_text(body.to_body(at));
                // (One written as nothing shares its byte with what follows it.)
                let expected = if burst && at == 1 { (0, 1) } else { (at, line) };
                assert_eq!((back.at, back.line), expected, "{}: {at}", case.name);
                at += c.len_utf16();
            }
            // Every byte is on a line of the outer Work's text, and one in a block is inside
            // its Inclusion.
            for byte in 0..=body.text().len() {
                let place = body.to_text(byte);
                assert!((1..=text.matches('\n').count() + 1).contains(&place.line), "{}: byte {byte}", case.name);
                let in_block = text.encode_utf16().nth(place.at) == Some(INCLUSION as u16) && !(burst && place.at == 0);
                assert_eq!(place.inside.is_some(), in_block, "{}: byte {byte}", case.name);
            }
        }
    }

    /// Every place in `nested`, an included Work's body, maps `through` its Inclusion to the
    /// bytes in `outer` it was written as, where `to_text` finds it inside (as `inside` says).
    fn maps_through(outer: &TypstBody, through: &Nested, nested: &TypstBody, inside: impl Fn(Place) -> Place, name: &str) {
        let end = nested.to_text(nested.text().len()).at;
        for at in nested.to_text(0).at..=end {
            let (inner, byte) = (nested.to_body(at), through.to_body(at));
            if nested.to_text(inner).at != at {
                continue; // inside a character of two UTF-16 units
            }
            // The same Typst there, or an Image name's folder before it.
            let (wanted, written) = (nested.text()[inner..].chars().next(), &outer.text()[byte..]);
            assert!(wanted.is_none() || written.chars().next() == wanted || written.starts_with(crate::images::INCLUDED),
                "{name}: {at} is written as {written:?}");
            assert_eq!(outer.to_text(byte), inside(nested.to_text(inner)), "{name}: {at}");
        }
    }

    /// Where `body` writes the block of the Inclusion `id`: its place there.
    fn block_place(body: &TypstBody, id: CharId) -> Place {
        body.to_text(body.text().find(&format!("({id})")).expect("its block"))
    }

    #[test]
    fn an_included_works_places_map_through_its_inclusion_into_the_body_and_back() {
        for case in cases() {
            let body = TypstBody::of(&case.outer, &case.inclusions);
            for (&id, inclusion) in &case.inclusions {
                let Ok(included) = &inclusion.shown else {
                    assert!(body.included(id).is_none(), "{}: nothing is shown", case.name);
                    continue;
                };
                let place = block_place(&body, id);
                let inside = |inner: Place| Place { inside: Some(Inside { inclusion: id, place: Some(Box::new(inner)) }), ..place.clone() };
                maps_through(&body, &body.included(id).expect("it's shown"), &included.body, inside, case.name);
            }
        }
        // Two deep: "Rain" inside "Story" inside "Book".
        let (case, in_story, story, rain) = two_deep();
        let body = TypstBody::of(&case.outer, &case.inclusions);
        let in_book = *case.inclusions.keys().next().unwrap();
        let (book_place, story_place) = (block_place(&body, in_book), block_place(&story, in_story));
        let inside = |inner: Place| Place {
            inside: Some(Inside { inclusion: in_book, place: Some(Box::new(Place {
                inside: Some(Inside { inclusion: in_story, place: Some(Box::new(inner)) }), ..story_place.clone()
            })) }),
            ..book_place.clone()
        };
        let through = body.included(in_book).unwrap().included(in_story).expect("shown in it");
        maps_through(&body, &through, &rain, inside, "two deep");
    }

    #[test]
    fn an_included_range_is_its_own_text_without_footnotes_after_it_or_a_folder_before_it() {
        let case = |name: &str| cases().into_iter().find(|c| c.name.starts_with(name)).expect(name);
        let in_body = |case: &Case, range: Range<usize>| {
            let body = TypstBody::of(&case.outer, &case.inclusions);
            let nested = body.included(*case.inclusions.keys().next().unwrap()).expect("shown");
            body.text()[nested.to_body_range(range)].to_string()
        };
        // "The rain had#footnote[…]#footnote[…] stopped.#footnote[Last.]"
        let footnotes = case("Annotations");
        assert_eq!(in_body(&footnotes, 4..12), "rain had");
        assert_eq!(in_body(&footnotes, 13..21), "stopped.");
        // "#image(\"/.included/rain/map.png\")"
        let names = case("Image names");
        assert_eq!(in_body(&names, 0..8), "#image(\"");
        assert_eq!(in_body(&names, 8..15), "map.png");
        assert_eq!(in_body(&names, 0..17), "#image(\"/.included/rain/map.png\")");
        // Both at every line ending: "A.\n\nB."
        assert_eq!(in_body(&case("both at every line ending"), 0..3), "A.\n");
        // Two deep: "Rain #image(\"/.included/rain/g.png\")." in Story in Book.
        let (case, in_story, _, _) = two_deep();
        let body = TypstBody::of(&case.outer, &case.inclusions);
        let through = body.included(*case.inclusions.keys().next().unwrap()).unwrap().included(in_story).unwrap();
        assert_eq!(&body.text()[through.to_body_range(0..4)], "Rain");
        assert_eq!(&body.text()[through.to_body_range(13..18)], "g.png");
    }

    #[test]
    fn a_byte_in_an_inclusions_markers_title_or_note_is_inside_it_but_not_in_its_text() {
        for case in cases() {
            let body = TypstBody::of(&case.outer, &case.inclusions);
            for &id in case.inclusions.keys() {
                assert_eq!(block_place(&body, id).inside, Some(Inside { inclusion: id, place: None }), "{}", case.name);
            }
        }
    }

    #[test]
    fn a_committed_inclusion_after_one_in_the_open_burst_is_still_its_own() {
        let mut doc = work(&format!("One.\n{INCLUSION}\nTwo."), true);
        let id = ids(&doc)[0];
        doc.type_text(0, &format!("{INCLUSION}\n"), 2_000);
        let inclusions = Inclusions::from([(id, live("Rain", shown(TypstBody::plain("The rain."), "rain")))]);
        let body = TypstBody::of(&doc, &inclusions);
        let committed = "\u{FFFC}\nOne.\n".encode_utf16().count();
        assert!(body.text()[body.to_body(committed)..].starts_with(&format!("// ---- Included by wrtier ({id}): Rain.")), "{}", body.text());
        assert_eq!(body.to_text(body.to_body(committed)).inside.map(|i| i.inclusion), Some(id));
    }

    #[test]
    fn a_chapter_is_written_alone_with_places_and_lines_in_its_whole_works_terms() {
        let whole = "= One\nFirst 😊.\n= Two\nSecond.";
        let doc = work(whole, true);
        let start = whole.find("= Two").unwrap();
        let chars = whole[..start].chars().count()..whole.chars().count();
        let body = TypstBody::build(Text::chapter(&doc, chars), &Inclusions::new(), &How::default());
        assert_eq!(body.text(), "= Two\n\nSecond.");
        let two = whole[..start].encode_utf16().count();
        assert_eq!(body.to_body(two), 0);
        assert_eq!(body.to_text(0), Place { at: two, line: 3, inside: None });
        let second = two + "= Two\n".len();
        assert_eq!(body.to_text(body.to_body(second)), Place { at: second, line: 4, inside: None });
        // A place before it is its start; past it, its end.
        assert_eq!(body.to_body(0), 0);
        assert_eq!(body.to_text(body.text().len()).at, whole.encode_utf16().count());
    }

    #[test]
    fn a_language_and_a_string_are_written_for_typst() {
        assert_eq!(text_language("en-gb"), "lang: \"en\", region: \"GB\"");
        assert_eq!(text_language(" DA "), "lang: \"da\"");
        assert_eq!(normal_language(" en-gb "), "en-GB");
        assert_eq!(string("A \"quote\"\\ on\ntwo lines"), "\"A \\\"quote\\\"\\\\ on two lines\"");
    }
}
