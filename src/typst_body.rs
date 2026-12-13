//! A Work's text as Typst, for everything compiled: the Page preview, the Exports and the Text
//! file (ADR 0024). One `TypstBody` writes it, and answers every question about where a place
//! in the Work's text is in that Typst, and the reverse.

use std::collections::HashMap;
use crate::change::INCLUSION;
use crate::doc::Doc;
use crate::ids::CharId;
use crate::paragraphs;

/// A Work's text as Typst, and where each place in the text is in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TypstBody {
    typst: String,
    /// The characters of the text written as something other than themselves, in order.
    rewritten: Vec<Rewritten>,
    /// Every `EVERY`th character of the text: where it is in both, so a position question only
    /// walks the characters after the checkpoint before it.
    checkpoints: Vec<Checkpoint>,
}

/// How many characters of the text there are between checkpoints.
const EVERY: usize = 256;

/// A character of the Work's text written as something other than itself: a line ending written
/// twice or as a Gap (ADR 0024), or an Inclusion written out (or, in the open burst, as nothing).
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

/// Where a byte of the body is in the Work's text.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Place {
    /// UTF-16, in this Work's text. In something written as more than one character (a line
    /// ending written twice or as a Gap), that character.
    pub at: usize,
    /// The line of this Work's text it's on, from 1.
    pub line: usize,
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
    fn new(capacity: usize) -> Writer {
        let body = TypstBody { typst: String::with_capacity(capacity), rewritten: Vec::new(), checkpoints: Vec::new() };
        Writer { body, chars: 0, at: 0, lines: 0 }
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

    fn done(mut self) -> TypstBody {
        if self.body.checkpoints.is_empty() {
            self.body.checkpoints.push(Checkpoint { at: 0, byte: 0, lines: 0, rewritten: 0 });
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

    /// Every other case: a Milestone, an Export, the Text file.
    pub fn build(text: Text, inclusions: &Inclusions, _how: &How) -> TypstBody {
        let written = if text.at_every_line { paragraphs::written(&text.text) } else { Vec::new() };
        let mut rewritten = written.into_iter().peekable();
        let mut ids = text.inclusions.iter();
        let mut out = Writer::new(text.text.len() + text.text.len() / 8);
        for (byte, c) in text.text.char_indices() {
            if c == INCLUSION {
                // One only in the open burst is written as nothing: there's nothing to show yet.
                let block = match ids.next() {
                    Some(&Some(id)) => {
                        let label = inclusions.get(&id).map_or("an Inclusion", |i| i.label.as_str());
                        crate::text_file::inclusion_block(id, label, "")
                    }
                    _ => String::new(),
                };
                out.write(c, Some(&block));
                continue;
            }
            let how = rewritten.next_if(|&(at, _)| at == byte).map(|(_, how)| how.typst());
            out.write(c, how);
        }
        out.done()
    }

    /// No Doc and no rewrite: `text` as it is.
    pub fn plain(text: &str) -> TypstBody {
        let mut out = Writer::new(text.len());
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
    /// than itself, the start of what it was written as. Past the end, the end; in the middle of
    /// a character, its start.
    pub fn to_body(&self, at: usize) -> usize {
        let from = self.checkpoints.partition_point(|c| c.at <= at) - 1;
        let (step, _) = self.walk(from, |s| s.at + s.units <= at);
        step.byte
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
        Place { at: step.at, line: lines + 1 }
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

/// A Work's text to write as Typst: the text, its Inclusions' characters, and where its
/// Paragraphs end.
#[derive(Clone, Debug)]
pub struct Text {
    text: String,
    /// The character of each Inclusion in `text`, in order; None for one only in the open burst.
    inclusions: Vec<Option<CharId>>,
    at_every_line: bool,
}

impl Text {
    /// The text the Author sees in the editor, the open burst included.
    pub fn editor(doc: &Doc) -> Text {
        Text { text: doc.text(), inclusions: doc.text_inclusions(), at_every_line: paragraphs::at_every_line(doc) }
    }

    /// The History's text, without the open burst: a Milestone's, an Export's, the Text file's.
    pub fn committed(doc: &Doc) -> Text {
        let inclusions = doc.inclusions().into_iter().map(|(id, _)| Some(id)).collect();
        Text { text: doc.committed_text(), inclusions, at_every_line: paragraphs::at_every_line(doc) }
    }
}

/// What each Inclusion in a body is written as, by its character. One with no entry is written
/// as a placeholder block that reads back as the same Inclusion.
pub type Inclusions = HashMap<CharId, Inclusion>;

/// An Inclusion to write out. (So far only its label, for its block: what it shows comes with
/// writing Inclusions out in full.)
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Inclusion {
    pub label: String,
}

/// How a body is written, beyond the text's own setting. (So far always the same: Image names
/// as typed.)
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct How {}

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
            assert_eq!(back, Place { at, line }, "{text:?} at {at}, written as {:?}", body.text());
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
        assert_eq!(body.to_text("One.\n\n#wrtier".len()), Place { at: 4, line: 1 });
        // Inside a line ending written twice: that line ending.
        assert_eq!(body.to_text("One.\n\n#wrtier-gap()\n\n\nTwo.\n".len()), Place { at: 10, line: 3 });
    }

    #[test]
    fn nothing_is_out_of_range() {
        let text = "Rain é.\nSnow.";
        let body = TypstBody::of(&work(text, true), &Inclusions::new());
        let end = Place { at: text.encode_utf16().count(), line: 2 };
        assert_eq!(body.to_body(1_000), body.text().len());
        assert_eq!(body.to_text(1_000), end);
        assert_eq!(body.to_text(body.text().len()), end);
        // A byte in the middle of "é" is "é".
        let e = text.find('é').unwrap();
        assert_eq!(body.to_text(e + 1), Place { at: e, line: 1 });
        // A place in the middle of "😊" is its start.
        let body = TypstBody::plain("a😊b");
        assert_eq!(body.to_body(2), 1);
        assert_eq!(body.to_body(3), 5);
        // An empty body.
        let body = TypstBody::plain("");
        assert_eq!((body.to_body(3), body.to_text(3)), (0, Place { at: 0, line: 1 }));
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
        assert_eq!(body.to_text(6), Place { at: 5, line: 2 });
        assert_eq!(body.to_text(body.to_body(7)), Place { at: 7, line: 3 });
    }

    #[test]
    fn a_committed_inclusion_with_nothing_to_write_is_a_placeholder_block() {
        let text = format!("One.\n{INCLUSION}\nTwo.");
        let doc = work(&text, false);
        let (id, _) = doc.inclusions()[0];
        let body = TypstBody::of(&doc, &Inclusions::new());
        let block = crate::text_file::inclusion_block(id, "an Inclusion", "");
        assert_eq!(body.text(), format!("One.\n{block}\nTwo."));
        round_trips(&text, &body);
        // Anywhere in it is its character, on its line.
        assert_eq!(body.to_text("One.\n".len() + block.len() / 2), Place { at: 5, line: 2 });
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
    fn a_plain_body_is_the_text_as_it_is() {
        assert_eq!(TypstBody::plain("One.\nTwo.\n\nThree.").text(), "One.\nTwo.\n\nThree.");
    }
}
