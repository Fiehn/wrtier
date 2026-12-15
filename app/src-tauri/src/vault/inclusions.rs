//! Inclusions (ADR 0015): another Work, or one Chapter of it, shown live inside a Work's text.
//!
//! An Inclusion is one character in the including Work's text (`change::INCLUSION`), on a line
//! of its own, with a record saying what it includes. Here it's worked out: the included Work is
//! found by its ID, wherever it is in the Vault, and its text (with its own Inclusions) is put
//! where the character is, for the editor, the Page preview, Exports and the Text file.
//!
//! The Page preview shows each included Work as it is now. Everything that must stay as it was
//! (Milestones, Exports, the Text file) shows the version the including Work recorded, which it
//! records on the same rule as Styles: just before a Device's first edit in a sitting, and before
//! any Export.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use serde::Serialize;
use wrtier::change::{included_record, inclusion_record, Change, INCLUSION};
use wrtier::doc::Doc;
use wrtier::ids::{CharId, DeviceId};
use wrtier::storage;
use wrtier::text_file::{parse_version, version_text};
use wrtier::typst_body::{How, Included, Inclusion, Inclusions, Text, TypstBody};
use crate::library::Kind;
use crate::preamble::{self, Preamble, Shelf, Version};
use crate::work::{CommentHighlight, Op, OpenWork};
use super::{err, file_stamp, Vault};
use super::annotations::{annotations_of, on_note, printed, Ann, NoteShown};

/// A Work's version: the highest Change counter it holds from each Device.
pub type VersionOf = Vec<(DeviceId, u32)>;

/// What an Inclusion's record says it includes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    /// The included Work's ID (`storage::identity`), which follows it through renames.
    pub work: String,
    /// The first character of the included Chapter's heading line; None for the whole Work.
    pub chapter: Option<CharId>,
    /// Styles for this Inclusion only, on top of the including Work's Look.
    pub styles: Vec<String>,
    /// For a Chapter: the first character of the heading that came after it when it was
    /// included (or the Author last looked): a new one between them shows a note on the bar.
    pub next: Option<CharId>,
}

impl Target {
    pub fn of(doc: &Doc, at: CharId) -> Option<Target> {
        let record = inclusion_record(at);
        let work = doc.field(&record, "work")?.to_string();
        let chapter = doc.field(&record, "chapter").and_then(|c| c.parse().ok());
        let styles = doc.field(&record, "styles").unwrap_or("").lines()
            .map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
        let next = doc.field(&record, "next").and_then(|c| c.parse().ok());
        Some(Target { work, chapter, styles, next })
    }

    /// The Changes recording this as what the Inclusion at `at` includes.
    pub fn record(&self, doc: &mut Doc, at: CharId, now_ms: u64) -> Vec<Change> {
        let record = inclusion_record(at);
        let mut changes = vec![doc.set_field_local(&record, "work", &self.work, now_ms)];
        if let Some(chapter) = self.chapter {
            changes.push(doc.set_field_local(&record, "chapter", &chapter.to_string(), now_ms));
        }
        if let Some(next) = self.next {
            changes.push(doc.set_field_local(&record, "next", &next.to_string(), now_ms));
        }
        if !self.styles.is_empty() {
            changes.push(doc.set_field_local(&record, "styles", &self.styles.join("\n"), now_ms));
        }
        changes
    }
}

/// Where a Work is, found by its ID.
#[derive(Clone, Debug, PartialEq)]
pub struct Located {
    pub db: PathBuf,
    /// Its ID in the Vault ("Short stories/Rain"), or in the trash.
    pub id: String,
    pub trashed: bool,
    /// Another `.db` has the same ID (a Work copied by hand): which one is meant can't be told.
    pub duplicate: bool,
}

/// Every Work in the Vault and its trash, by ID.
pub type Index = HashMap<String, Located>;

/// A `.db`'s stamp, if it has one.
type Stamp = Option<crate::stamps::Stamp>;

/// Included Works read from disk: `.db` and version ("" for the latest) → the file as it was
/// read (to see when it changes) and the Work. Each entry is a whole Work, and every newer
/// version an including Work records adds one, so an entry nothing used for a while is let go
/// (`sweep`, from the timer). An open tab works its Inclusions out every few seconds, which
/// keeps what it shows.
#[derive(Default)]
pub struct DocCache {
    entries: HashMap<(PathBuf, String), (Stamp, Arc<Doc>, std::time::Instant)>,
}

/// How long an entry nothing uses is kept.
const KEEP_UNUSED: std::time::Duration = std::time::Duration::from_secs(60);

impl DocCache {
    /// An entry, if there is one (which counts as using it).
    pub fn get(&mut self, key: &(PathBuf, String)) -> Option<(Stamp, Arc<Doc>)> {
        let (stamp, doc, used) = self.entries.get_mut(key)?;
        *used = std::time::Instant::now();
        Some((*stamp, doc.clone()))
    }

    /// An entry's stamp, without counting as a use.
    pub fn stamp_of(&self, key: &(PathBuf, String)) -> Option<Stamp> {
        self.entries.get(key).map(|(stamp, _, _)| *stamp)
    }

    pub fn insert(&mut self, key: (PathBuf, String), stamp: Stamp, doc: Arc<Doc>) {
        self.entries.insert(key, (stamp, doc, std::time::Instant::now()));
    }

    /// Lets go of what nothing used for a while.
    pub fn sweep(&mut self) {
        self.entries.retain(|_, (_, _, used)| used.elapsed() < KEEP_UNUSED);
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod doc_cache_tests {
    use super::*;

    #[test]
    fn an_entry_nothing_used_for_a_while_is_let_go() {
        let mut cache = DocCache::default();
        let doc = Arc::new(Doc::new(DeviceId(1)));
        let (latest, old) = ((PathBuf::from("Rain.db"), String::new()), (PathBuf::from("Rain.db"), "00000001:3".to_string()));
        cache.insert(latest.clone(), None, doc.clone());
        cache.insert(old.clone(), None, doc);
        let Some(long_ago) = std::time::Instant::now().checked_sub(KEEP_UNUSED * 2) else { return };
        cache.entries.get_mut(&old).unwrap().2 = long_ago;
        cache.sweep();
        assert_eq!(cache.len(), 1);
        assert!(cache.get(&latest).is_some(), "the one used lately stays");
    }
}

/// One Inclusion, worked out.
#[derive(Clone, Debug)]
pub struct Shown {
    pub at: CharId,
    /// Where its character is in the including Work's `committed_text` (in characters).
    pub index: usize,
    pub target: Option<Target>,
    /// The included Work's ID in the Vault, if it was found.
    pub name: Option<String>,
    /// What it includes, as the Author reads it: "Zampanò", or "Zampanò: The Navidson Record".
    pub label: String,
    /// The included Chapter's title ("The Navidson Record"), if it includes one and it was found.
    pub chapter: Option<String>,
    /// Why it can't be shown, if it can't.
    pub missing: Option<String>,
    /// The included text as written there (its own Inclusions written out the same way).
    pub plain: String,
    /// The included text as Typst, and how it's set: None if it can't be shown.
    pub included: Option<Included>,
    /// The version of the included Work shown, if it was found.
    pub version: Option<VersionOf>,
    /// The included Work's language, for the spellchecker and quotation marks.
    pub language: String,
    /// Where the included Work's Paragraphs end (ADR 0024): its text is read by its own setting.
    pub paragraphs: preamble::Paragraphs,
    /// The Author's own Story elements its text uses (its own, and those its Inclusions use).
    pub elements: Vec<String>,
    /// The included Work's title, which heads a whole-Work Inclusion; None for one Chapter.
    pub title: Option<String>,
    /// Where the included text starts in its own Work (UTF-16), for "Go to".
    pub starts: usize,
    /// Where the included Work's own text is in `plain` (not its own Inclusions'): runs of
    /// (start in `plain`, start in the included Work's `committed_text`, length), in characters.
    pub runs: Vec<(usize, usize, usize)>,
    /// The included Work's Comments on that text, ranges in `plain` (UTF-16); names left to fill in.
    pub comments: Vec<CommentHighlight>,
    /// `runs` in UTF-16: (start in `plain`, start in the included Work's `committed_text`,
    /// length), so a `.docx` can put its Comments where the text came out.
    pub runs_utf16: Vec<(usize, usize, usize)>,
    /// The included Work's author name, for its Author's Comments.
    pub author: String,
    /// A new Chapter found right after the included one (see `Target::next`), if one.
    pub split: Option<SplitNote>,
    /// Where each Work's own text is in `plain`, at any depth of Inclusions: runs of (start in
    /// `plain`, start in that Work's `committed_text`, length) in characters, and that Work's ID.
    pub all_runs: Vec<(usize, usize, usize, String)>,
    /// The Annotations printed in the included text (ADR 0020), by the Works around it, places
    /// in `plain` (UTF-16), in the order they print.
    pub notes: Vec<NoteShown>,
    /// The Images the included text can show (ADR 0021): the included Work's, as of the version
    /// shown, and its own Inclusions'. Its text names them under `images::INCLUDED`.
    pub images: Vec<IncludedImage>,
    /// Which working out this is: every one gets a new number, so the same number means the
    /// same Inclusion as kept (see `ShownCache`), whatever its position: the stamp the editor
    /// will hold for it.
    pub generation: u64,
}

/// Numbers the workings out (`Shown::generation`).
static WORKED_OUT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// An Image of an included Work, as `typst` names it.
#[derive(Clone, Debug)]
pub struct IncludedImage {
    /// The path the included text names it by, without the leading `/` and in lowercase:
    /// `.included/<key>/map.png`.
    pub path: String,
    pub value: wrtier::images::ImageValue,
    /// The included Work's History, which holds the picture (or its Past pictures folder does).
    pub db: PathBuf,
}

/// What working out Inclusions reads from.
pub(super) struct Ctx<'a> {
    pub works: &'a HashMap<String, OpenWork>,
    pub index: &'a Index,
    pub cache: &'a mut DocCache,
    pub shelf: &'a Shelf,
    pub device: DeviceId,
    /// Show the versions the including Works recorded (a Milestone, an Export, the Text
    /// file), not the latest.
    pub recorded: bool,
    /// What was read while working out (see `Read`).
    pub read: Read,
}

/// What working out an Inclusion read, besides the including Work: if none of it changed, nor
/// did the Inclusion (see `ShownCache`).
#[derive(Default)]
pub(super) struct Read {
    /// Every Work looked up by its ID (nested ones too), and where it was found.
    found: Vec<(String, Option<Located>)>,
    /// Every Work read as it is now (nested ones too): an open Work's version, or a `.db`'s
    /// stamp. (A version it recorded never changes, once the file has all of it.)
    docs: Vec<(PathBuf, Source)>,
    /// Some Inclusion in it has Styles of its own, from the Style library.
    styled: bool,
    /// Something read can't be kept: a version the file hasn't caught up with yet, or a
    /// Work that couldn't be read.
    passing: bool,
}

/// Where a Work was read as it is now.
#[derive(Clone, Debug, PartialEq)]
enum Source {
    Open(VersionOf),
    File(Stamp),
}

impl Source {
    /// How the Work in `db` would be read now.
    fn now(works: &HashMap<String, OpenWork>, db: &Path) -> Source {
        match works.values().find(|w| w.db == db) {
            Some(open) => Source::Open(open.doc.version()),
            None => Source::File(file_stamp(db)),
        }
    }
}

/// An included Work: the open one, or one read from disk.
pub(super) enum DocRef<'a> {
    Open(&'a Doc),
    Read(Arc<Doc>),
}

impl std::ops::Deref for DocRef<'_> {
    type Target = Doc;
    fn deref(&self) -> &Doc {
        match self {
            DocRef::Open(doc) => doc,
            DocRef::Read(doc) => doc,
        }
    }
}

impl<'a> Ctx<'a> {
    /// An included Work, as it is now or at `version`.
    pub(super) fn doc(&mut self, located: &Located, version: Option<&[(DeviceId, u32)]>) -> Result<DocRef<'a>, String> {
        let read = self.read_doc(located, version);
        if read.is_err() {
            self.read.passing = true;
        }
        read
    }

    fn read_doc(&mut self, located: &Located, version: Option<&[(DeviceId, u32)]>) -> Result<DocRef<'a>, String> {
        let works = self.works;
        if version.is_none() {
            if let Some(open) = works.values().find(|w| w.db == located.db) {
                self.read.docs.push((located.db.clone(), Source::Open(open.doc.version())));
                return Ok(DocRef::Open(&open.doc));
            }
        }
        let key = (located.db.clone(), version.map(version_text).unwrap_or_default());
        let stamp = file_stamp(&located.db);
        if version.is_none() {
            self.read.docs.push((located.db.clone(), Source::File(stamp)));
        }
        if let Some((seen, doc)) = self.cache.get(&key) {
            // A version never changes once the file has all of it; the latest does.
            if version.is_some() || seen == stamp {
                return Ok(DocRef::Read(doc));
            }
        }
        let doc = match version {
            None => storage::load(&located.db, self.device).map_err(err)?.1,
            Some(version) => {
                let held = |id: wrtier::ids::ChangeId| version.iter().any(|&(d, n)| d == id.device && id.counter <= n);
                let changes = storage::read_all(&located.db).map_err(err)?;
                let mut doc = Doc::new(self.device);
                doc.apply_all(&changes.into_iter().filter(|c| held(c.id)).collect::<Vec<_>>());
                let have: HashMap<DeviceId, u32> = doc.version().into_iter().collect();
                if version.iter().any(|(d, n)| have.get(d).is_none_or(|h| h < n)) {
                    // The file hasn't caught up with the version yet: show what's here, but
                    // don't keep it, so the rest shows once it arrives.
                    self.read.passing = true;
                    return Ok(DocRef::Read(Arc::new(doc)));
                }
                doc
            }
        };
        let doc = Arc::new(doc);
        self.cache.insert(key, stamp, doc.clone());
        Ok(DocRef::Read(doc))
    }
}

/// The Inclusions in `doc`, worked out, in reading order. `stack`: the IDs of the Works being
/// worked out around it (itself last), so a Work that would include itself shows a placeholder.
pub(super) fn expand(ctx: &mut Ctx, doc: &Doc, stack: &mut Vec<String>) -> Vec<Shown> {
    expand_with(ctx, doc, stack, &[])
}

/// `expand`, with the Annotations of the Works around `doc` (`around`), which print on the text
/// of the Works it includes too.
fn expand_with(ctx: &mut Ctx, doc: &Doc, stack: &mut Vec<String>, around: &[Ann]) -> Vec<Shown> {
    let inclusions = doc.inclusions();
    if inclusions.is_empty() {
        return Vec::new();
    }
    let owner = stack.last().cloned().unwrap_or_default();
    let mut notes = around.to_vec();
    notes.extend(annotations_of(doc, &owner));
    inclusions.into_iter().map(|(at, index)| shown(ctx, doc, at, index, stack, &notes)).collect()
}

fn shown(ctx: &mut Ctx, including: &Doc, at: CharId, index: usize, stack: &mut Vec<String>, notes: &[Ann]) -> Shown {
    let mut s = Shown {
        at, index, target: Target::of(including, at), name: None, label: "An Inclusion".into(), chapter: None,
        missing: None, plain: String::new(), included: None, version: None, language: String::new(), paragraphs: preamble::Paragraphs::Blank, elements: Vec::new(), title: None, starts: 0, runs: Vec::new(), comments: Vec::new(), runs_utf16: Vec::new(), author: String::new(), split: None,
        all_runs: Vec::new(), notes: Vec::new(), images: Vec::new(),
        generation: WORKED_OUT.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
    };
    let result = (|| {
        let target = s.target.clone().ok_or("This Inclusion has lost what it includes.")?;
        let located = ctx.index.get(&target.work).cloned();
        ctx.read.found.push((target.work.clone(), located.clone()));
        ctx.read.styled |= !target.styles.is_empty();
        let located = located.ok_or("The Work it includes isn't in this Vault (yet). It may still be syncing.")?;
        let name = located.id.rsplit('/').next().unwrap_or(&located.id).to_string();
        s.label = name.clone();
        s.name = Some(located.id.clone());
        if located.duplicate {
            return Err(format!("Two Works claim to be {name}: move one to the trash, so it's clear which is meant (see Sync problems)."));
        }
        if located.trashed {
            return Err(format!("{name} is in the trash."));
        }
        if stack.contains(&target.work) {
            return Err(format!("Inclusion loop: {name} would include itself."));
        }
        let version = if ctx.recorded {
            including.field(&included_record(&target.work), "version").and_then(parse_version)
        } else {
            None
        };
        let doc = ctx.doc(&located, version.as_deref()).map_err(|e| format!("{name} can't be opened right now: {e}"))?;
        let preamble = Preamble::of(&doc);
        let title = if preamble.title.trim().is_empty() { name.clone() } else { preamble.title.clone() };
        let chars: Vec<char> = doc.committed_text().chars().collect();
        let (from, to) = match target.chapter {
            None => (0, chars.len()),
            Some(chapter) => {
                let range = doc.index_of_char(chapter).and_then(|start| chapter_range(&chars, start));
                let range = range.ok_or_else(|| format!("The Chapter it includes is no longer in {name}."))?;
                let heading: String = chars[range.0..].iter().take_while(|&&c| c != '\n').collect();
                let heading = heading.trim_start_matches('=').trim().to_string();
                s.label = format!("{name}: {heading}");
                s.chapter = Some(heading);
                s.starts = chars[..range.0].iter().map(|c| c.len_utf16()).sum();
                // A new heading between this Chapter and the one that followed it when it was
                // included: it was split, or a Chapter was put after it (live only).
                if let (false, Some(was)) = (ctx.recorded, target.next) {
                    let visible = doc.visible();
                    let now = visible.get(range.1).map(|&(id, _)| id);
                    let still_later = doc.index_of_char(was).is_some_and(|i| i > range.1);
                    if now.is_some_and(|n| n != was) && still_later {
                        let title: String = chars[range.1..].iter().take_while(|&&c| c != '\n').collect();
                        s.split = Some(SplitNote {
                            title: title.trim_start_matches('=').trim().to_string(),
                            at: chars[..range.1].iter().map(|c| c.len_utf16()).sum(),
                        });
                    }
                }
                range
            }
        };
        stack.push(target.work.clone());
        let all_nested = expand_with(ctx, &doc, stack, notes);
        stack.pop();
        // The Annotations on this Work's text here: each printed after the last of its
        // characters shown (ADR 0020), by where it ends; those on Annotations go in theirs.
        let mut ends: HashMap<usize, Vec<(&Ann, Vec<usize>)>> = HashMap::new();
        for ann in notes.iter().filter(|a| a.note.work == target.work && !a.spans.is_empty()) {
            let covered: Vec<usize> = doc.covered(&ann.spans).into_iter()
                .filter(|&i| i >= from && i < to && chars[i] != INCLUSION)
                .collect();
            if let Some(&last) = covered.last() {
                ends.entry(last).or_default().push((ann, covered));
            }
        }
        // Where each of this Work's characters an Annotation covers is in `plain` (UTF-16), to
        // say what they cover.
        let annotated: std::collections::HashSet<usize> = ends.values().flatten().flat_map(|(_, c)| c.iter().copied()).collect();
        let mut placed_at: HashMap<usize, (usize, usize)> = HashMap::new();
        let mut placed: Vec<(&Ann, Vec<usize>, usize)> = Vec::new();
        let nested: Vec<&Shown> = all_nested.iter().filter(|n| n.index >= from && n.index < to).collect();
        let mut plain = String::new();
        let mut plain_len = 0; // in characters
        let mut runs: Vec<(usize, usize, usize)> = Vec::new();
        let mut runs_utf16: Vec<(usize, usize, usize)> = Vec::new();
        let mut plain_u16 = 0;
        // Where each character is in the included Work's own text (UTF-16).
        let mut text_u16: usize = chars[..from].iter().map(|c| c.len_utf16()).sum();
        // The Annotations' Footnotes, after the places in that text where they end.
        let mut how = How::default();
        let mut next = nested.iter().peekable();
        for (i, &c) in chars.iter().enumerate().take(to).skip(from) {
            match next.peek() {
                Some(n) if n.index == i => {
                    let inner = match &n.missing {
                        Some(why) => format!("[{}: {why}]", n.label),
                        None => n.plain.clone(),
                    };
                    if n.missing.is_none() {
                        s.all_runs.extend(n.all_runs.iter().map(|(p, b, len, w)| (p + plain_len, *b, *len, w.clone())));
                        s.notes.extend(n.notes.iter().map(|note| shifted(note, plain_u16)));
                    }
                    plain_len += inner.chars().count();
                    plain_u16 += inner.encode_utf16().count();
                    plain.push_str(&inner);
                    next.next();
                }
                _ => {
                    match runs.last_mut() {
                        Some((p, b, len)) if *p + *len == plain_len && *b + *len == i => *len += 1,
                        _ => runs.push((plain_len, i, 1)),
                    }
                    plain_len += 1;
                    match runs_utf16.last_mut() {
                        Some((p, t, len)) if *p + *len == plain_u16 && *t + *len == text_u16 => *len += c.len_utf16(),
                        _ => runs_utf16.push((plain_u16, text_u16, c.len_utf16())),
                    }
                    if annotated.contains(&i) {
                        placed_at.insert(i, (plain_u16, plain_u16 + c.len_utf16()));
                    }
                    plain_u16 += c.len_utf16();
                    plain.push(c);
                    // Annotations ending here: their footnotes, right after it.
                    if let Some(here) = ends.remove(&i) {
                        for (ann, covered) in here {
                            how.notes.push((text_u16 + c.len_utf16(), printed(ann, notes, 0)));
                            placed.push((ann, covered, plain_u16));
                        }
                    }
                }
            }
            text_u16 += c.len_utf16();
        }
        s.comments = comments_in(&doc, &plain, &runs);
        s.all_runs.extend(runs.iter().map(|&(p, b, len)| (p, b, len, target.work.clone())));
        s.all_runs.sort_by_key(|r| r.0);
        for (ann, covered, at) in placed {
            let mut ranges: Vec<(usize, usize)> = Vec::new();
            for (a, b) in covered.iter().filter_map(|i| placed_at.get(i).copied()) {
                match ranges.last_mut() {
                    Some((_, end)) if *end == a => *end = b,
                    _ => ranges.push((a, b)),
                }
            }
            s.notes.push(NoteShown {
                id: ann.id.clone(), owner: ann.owner.clone(), owner_label: String::new(), mine: false, at, ranges,
                body: ann.note.body.clone(), quote: ann.note.quote.clone(), notes: on_note(ann, notes, at, 0),
            });
        }
        // In the order they print: by place (a stable sort keeps the order they were placed in).
        s.notes.sort_by_key(|n| n.at);
        s.runs = runs;
        s.runs_utf16 = runs_utf16;
        s.author = preamble.author.clone();
        let mode = if ctx.recorded { Version::Recorded } else { Version::Library };
        let styles: Vec<String> = target.styles.iter()
            .filter_map(|style| preamble::find(including, ctx.shelf, mode, Kind::Style, style))
            .map(|used| used.content)
            .collect();
        // A whole Work's title, and its author's name when it isn't the including Work's.
        let heading = target.chapter.is_none().then(|| {
            let author = preamble.author.trim();
            let shown = !author.is_empty() && author != Preamble::of(including).author.trim();
            (title.clone(), shown.then(|| author.to_string()))
        });
        s.title = target.chapter.is_none().then_some(title);
        s.plain = plain;
        s.version = Some(doc.version());
        let mut elements = preamble.elements.clone();
        for name in preamble::included_elements(&doc).into_iter().chain(nested.iter().flat_map(|n| n.elements.clone())) {
            if !elements.contains(&name) {
                elements.push(name);
            }
        }
        s.elements = elements;
        s.language = preamble.language;
        s.paragraphs = preamble.paragraphs;
        // Its Images are named in its own folder (`images::INCLUDED`), so they never meet the
        // including Work's.
        let key = wrtier::images::included_key(&target.work);
        s.images = wrtier::images::images_of(&doc).into_iter()
            .map(|value| IncludedImage { path: format!("{}{key}/{}", &wrtier::images::INCLUDED[1..], value.name.to_lowercase()), value, db: located.db.clone() })
            .chain(nested.iter().flat_map(|n| n.images.clone()))
            .collect();
        // Its text as Typst, by its own setting, with its own Inclusions in it.
        drop(nested);
        let inclusions = into_inclusions(all_nested.into_iter().filter(|n| n.index >= from && n.index < to).collect());
        let body = TypstBody::build(Text::chapter(&doc, from..to), &inclusions, &how);
        s.included = Some(Included { body, key, language: s.language.clone(), heading, styles, scope_name: name });
        Ok(())
    })();
    if let Err(why) = result {
        s.missing = Some(why);
    }
    s
}

impl Shown {
    /// What `TypstBody` writes for it.
    fn into_inclusion(self) -> Inclusion {
        let shown = self.included.ok_or_else(|| self.missing.unwrap_or_default());
        Inclusion { label: self.label, shown }
    }

    /// `into_inclusion`, copying only what it needs.
    fn inclusion(&self) -> Inclusion {
        let shown = self.included.clone().ok_or_else(|| self.missing.clone().unwrap_or_default());
        Inclusion { label: self.label.clone(), shown }
    }
}

/// What `TypstBody` writes for each Inclusion, by its character.
pub fn inclusions<S: Borrow<Shown>>(shown: &[S]) -> Inclusions {
    shown.iter().map(Borrow::borrow).map(|s: &Shown| (s.at, s.inclusion())).collect()
}

/// `inclusions`, taking them.
pub fn into_inclusions(shown: Vec<Shown>) -> Inclusions {
    shown.into_iter().map(|s| (s.at, s.into_inclusion())).collect()
}

/// A place in the shown text (`text()`, with the open burst's draft) as a place in
/// `committed_text`: the draft isn't there, and what it's typed over still is.
fn committed_at(doc: &Doc, at: usize) -> usize {
    let Some(burst) = doc.burst() else { return at };
    let text_len = doc.len();
    let committed_len = doc.visible().len();
    let draft = burst.draft.chars().count();
    let hidden = committed_len + draft - text_len;
    let start = doc.burst_at();
    if at <= start {
        at
    } else if at <= start + draft {
        start
    } else {
        at - draft + hidden
    }
}

/// The included Work's Comments on its own text in `plain` (`runs` says where that is), with
/// their ranges in `plain` (UTF-16). A Comment none of whose text is shown there is left out.
pub(super) fn comments_in(doc: &Doc, plain: &str, runs: &[(usize, usize, usize)]) -> Vec<CommentHighlight> {
    let comments = doc.comments();
    if comments.is_empty() || runs.is_empty() {
        return Vec::new();
    }
    // UTF-16 position of each character of `plain` (and its end).
    let mut utf16 = Vec::with_capacity(plain.len() + 1);
    let mut at = 0;
    for c in plain.chars() {
        utf16.push(at);
        at += c.len_utf16();
    }
    utf16.push(at);
    comments.into_iter().filter_map(|c| {
        let mut ranges = Vec::new();
        for &(from, to) in &c.ranges {
            let (from, to) = (committed_at(doc, from), committed_at(doc, to));
            for &(p, b, len) in runs {
                let (lo, hi) = (from.max(b), to.min(b + len));
                if lo < hi {
                    ranges.push((utf16[p + lo - b], utf16[p + hi - b]));
                }
            }
        }
        // Detached ones aren't shown on the Inclusion, and nor are Work comments: they're
        // about the included Work as a whole, so they show only in it.
        if ranges.is_empty() {
            return None;
        }
        let id = c.id.to_string();
        Some(crate::work::CommentHighlight {
            id, ranges, on_work: false, on_annotation: None, annotation_gone: false, sender: c.sender, name: String::new(), colour: String::new(), body: c.body,
            resolved: c.resolved, quote: c.quote, time_ms: c.hlc.0, other_body: None,
            replies: c.replies.into_iter().map(|r| crate::work::CommentReply {
                id: r.id.to_string(), sender: r.sender, name: String::new(), colour: String::new(),
                body: r.body, time_ms: r.hlc.0, other_body: None,
            }).collect(),
        })
    }).collect()
}

/// The Chapter whose heading line starts at `start`: from there to the next Chapter or Part,
/// or the end (as the Chapter list reads them). None if no Chapter starts there.
pub fn chapter_range(chars: &[char], start: usize) -> Option<(usize, usize)> {
    let line_starts = |i: usize| i == 0 || chars.get(i - 1) == Some(&'\n');
    let begins = |i: usize, s: &str| s.chars().enumerate().all(|(k, c)| chars.get(i + k) == Some(&c));
    if !line_starts(start) || !begins(start, "= ") {
        return None;
    }
    let is_part = |i: usize| begins(i, "#part") && matches!(chars.get(i + 5..).and_then(|r| r.iter().find(|c| !c.is_whitespace())), Some('[' | '('));
    let mut i = start;
    loop {
        match chars[i..].iter().position(|&c| c == '\n') {
            None => return Some((start, chars.len())),
            Some(n) => i += n + 1,
        }
        if begins(i, "= ") || is_part(i) {
            return Some((start, i));
        }
    }
}

/// The Inclusion whose character is at `at` (UTF-16) in `doc`'s text as the editor shows it.
pub(super) fn inclusion_at<'a, S: Borrow<Shown>>(doc: &Doc, at: usize, shown: &'a [S]) -> Option<&'a Shown> {
    let mut ids = doc.text_inclusions().into_iter();
    let mut utf16 = 0;
    for c in doc.text().chars() {
        if c == INCLUSION {
            let id = ids.next().flatten();
            if utf16 == at {
                return shown.iter().map(Borrow::borrow).find(|s: &&Shown| Some(s.at) == id);
            }
        }
        utf16 += c.len_utf16();
    }
    None
}

/// An Annotation shown in an Inclusion inside this one, with its places moved by `by` (UTF-16).
fn shifted(note: &NoteShown, by: usize) -> NoteShown {
    NoteShown {
        at: note.at + by,
        ranges: note.ranges.iter().map(|&(a, b)| (a + by, b + by)).collect(),
        notes: note.notes.iter().map(|n| shifted(n, by)).collect(),
        ..note.clone()
    }
}

/// Where Comments are in the Work's Typst body, as byte ranges: `own`, the Work's own, with
/// ranges in its text (UTF-16), and each Inclusion's Comments on its included text (`included`:
/// each Inclusion with the ones to place, from its `Shown::comments`), wherever that text came
/// out. A Work comment has no ranges; a Comment on text that isn't in the body (a missing
/// Inclusion's) has none either, and is left out. Each lands on its words only, never on what's
/// written after them (see `TypstBody::to_body_range`).
pub fn comments_in_body(body: &TypstBody, included: Vec<(&Shown, Vec<CommentHighlight>)>, own: Vec<CommentHighlight>) -> Vec<(CommentHighlight, Vec<std::ops::Range<usize>>)> {
    let mut out = Vec::new();
    for highlight in own {
        let ranges = highlight.ranges.iter().map(|&(from, to)| body.to_body_range(from..to)).collect();
        out.push((highlight, ranges));
    }
    for (s, comments) in included {
        let Some(nested) = body.included(s.at) else { continue };
        // A range in the included text as shown (`plain`) lies in one run of its Work's own
        // text: as a range in that Work's text.
        let in_text = |from: usize, to: usize| s.runs_utf16.iter()
            .find(|&&(start, _, len)| from >= start && to <= start + len)
            .map(|&(start, at, _)| at + from - start..at + to - start);
        for highlight in comments {
            let ranges: Vec<_> = highlight.ranges.iter()
                .filter_map(|&(from, to)| Some(nested.to_body_range(in_text(from, to)?)))
                .collect();
            if !ranges.is_empty() {
                out.push((highlight, ranges));
            }
        }
    }
    out
}

/// An Inclusion as the editor shows it.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct InclusionView {
    /// Where its character is in the editor's text (UTF-16).
    pub at: usize,
    /// The included Work's ID in the Vault, to open it ("Go to"); None if it wasn't found.
    pub work: Option<String>,
    pub label: String,
    /// The included Chapter's title, if it includes one Chapter and it was found.
    pub chapter: Option<String>,
    /// The included text, read-only.
    pub text: String,
    pub missing: Option<String>,
    pub language: String,
    /// Where the included Work's Paragraphs end (ADR 0024).
    pub paragraphs: preamble::Paragraphs,
    pub whole: bool,
    /// Where the included text starts in its own Work (UTF-16): "Go to" opens it there.
    pub starts: usize,
    /// The included Work's Comments on its text here, ranges in `text` (UTF-16): they belong to that
    /// Work, and show in both.
    pub comments: Vec<CommentHighlight>,
    /// A new Chapter found right after the included one (see `Target::next`), if one.
    pub split: Option<SplitNote>,
    /// Styles given to this Inclusion only.
    pub styles: Vec<String>,
    /// The Annotations printed in the included text (by this Work, and by the Works it
    /// includes), places in `text` (UTF-16), in the order they print.
    pub annotations: Vec<NoteShown>,
    /// Which version of it this is, whatever its `at`: the same stamp, the same contents. The
    /// editor holds it, so an Inclusion it holds as it is isn't sent again (`InclusionNow`).
    pub stamp: u64,
}

/// An Inclusion as the editor is sent it: in full, unless it holds it as it is.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum InclusionNow {
    /// The editor holds it as it is (by its stamp): only where its character is now (UTF-16).
    Held { at: usize, stamp: u64 },
    /// New to the editor, or changed: all of it.
    Shown(InclusionView),
}

/// A new Chapter right after an included one, not included: the included Chapter was split, or
/// a Chapter was put after it.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct SplitNote {
    pub title: String,
    /// Where its heading starts in its Work's text (UTF-16), to include it too.
    pub at: usize,
}

/// A Chapter that can be included.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct ChapterChoice {
    pub title: String,
    /// Where its heading line starts in its Work's text (UTF-16).
    pub at: usize,
}

/// The Inclusions as the editor shows them, at the Inclusion characters in `text` (whose IDs
/// are `ids`, in order; None for one only in the open burst, which shows nothing yet).
pub fn views<S: Borrow<Shown>>(text: &str, ids: &[Option<CharId>], shown: &[S]) -> Vec<InclusionView> {
    placed(text, ids, shown).into_iter()
        .map(|(at, s)| view(at, s, s.comments.clone(), s.notes.clone(), s.generation))
        .collect()
}

/// Where each Inclusion's character is in `text` (UTF-16), as `views` places them.
fn placed<'a, S: Borrow<Shown>>(text: &str, ids: &[Option<CharId>], shown: &'a [S]) -> Vec<(usize, &'a Shown)> {
    let mut out = Vec::new();
    let mut ids = ids.iter();
    let mut at = 0;
    for c in text.chars() {
        if c == INCLUSION {
            let id = ids.next().copied().flatten();
            if let Some(s) = shown.iter().map(Borrow::borrow).find(|s: &&Shown| Some(s.at) == id) {
                out.push((at, s));
            }
        }
        at += c.len_utf16();
    }
    out
}

/// The Inclusion `s` as the editor shows it at `at`, with its Comments and Annotations as given
/// (names filled in, or not).
fn view(at: usize, s: &Shown, comments: Vec<CommentHighlight>, annotations: Vec<NoteShown>, stamp: u64) -> InclusionView {
    InclusionView {
        at, work: s.name.clone(), label: s.label.clone(), chapter: s.chapter.clone(), text: s.plain.clone(),
        missing: s.missing.clone(), language: s.language.clone(), paragraphs: s.paragraphs,
        whole: s.target.as_ref().is_some_and(|t| t.chapter.is_none()),
        starts: s.starts,
        comments,
        split: s.split.clone(),
        styles: s.target.as_ref().map(|t| t.styles.clone()).unwrap_or_default(),
        annotations,
        stamp,
    }
}

/// The stamp the editor holds an Inclusion by: which working out it is (`Shown::generation`),
/// and the names filled in for the editor (a Reviewer's, a Work's), which aren't part of it.
/// Within the 53 bits a JavaScript number holds exactly.
fn editor_stamp(generation: u64, comments: &[CommentHighlight], annotations: &[NoteShown]) -> u64 {
    fn owners(notes: &[NoteShown], hasher: &mut std::collections::hash_map::DefaultHasher) {
        for n in notes {
            (&n.owner_label, n.mine).hash(hasher);
            owners(&n.notes, hasher);
        }
    }
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    generation.hash(&mut hasher);
    for c in comments {
        (&c.name, &c.colour).hash(&mut hasher);
        for r in &c.replies {
            (&r.name, &r.colour).hash(&mut hasher);
        }
    }
    owners(annotations, &mut hasher);
    hasher.finish() & ((1 << 53) - 1)
}

/// What `shown_in` worked out for one open Work, kept while its tab is open (it goes with the
/// `OpenWork`): the editor asks for the Inclusions every few seconds, and the Page preview and
/// many commands ask too, while what they show rarely changes. Each Inclusion is kept with what
/// it was worked out from (`Sources`); asking again checks only that, and works out again only
/// the Inclusions whose sources changed.
#[derive(Default)]
pub struct ShownCache {
    /// As the included Works are now, by Inclusion character.
    now: HashMap<CharId, Entry>,
    /// At the versions the Work recorded, by Inclusion character.
    recorded: HashMap<CharId, Entry>,
}

impl ShownCache {
    fn mode(&mut self, recorded: bool) -> &mut HashMap<CharId, Entry> {
        if recorded { &mut self.recorded } else { &mut self.now }
    }
}

/// One Inclusion, worked out, with what it was worked out from.
struct Entry {
    shown: Arc<Shown>,
    sources: Sources,
}

/// What an Inclusion was worked out from: while none of it changed, nor did the Inclusion.
struct Sources {
    including: Including,
    /// A hash of the including Work's Annotations that can print in it.
    annotations: u64,
    /// The Style library's generation, if an Inclusion in it (or in one it includes) has
    /// Styles of its own.
    library: Option<u64>,
    read: Read,
}

impl Sources {
    /// Is everything it was worked out from still the same?
    fn hold(&self, including: &Including, around: &Around, library: u64, index: &Index, works: &HashMap<String, OpenWork>) -> bool {
        self.including == *including
            && self.library.is_none_or(|was| was == library)
            && self.read.found.iter().all(|(work, was)| index.get(work) == was.as_ref())
            && self.read.docs.iter().all(|(db, was)| Source::now(works, db) == *was)
            && around.hash_for(&self.read) == self.annotations
    }
}

/// What the including Work says about one of its Inclusions.
#[derive(PartialEq)]
struct Including {
    /// Its record: what it includes, and its own Styles.
    record: Vec<(String, String)>,
    /// The version of the included Work recorded (shown at the versions recorded only).
    version: Option<String>,
    /// Its own Styles, as they'd be used.
    styles: Vec<Option<String>>,
    /// The including Work's author (a whole Work's heading names a different one) and ID.
    author: String,
    me: Option<String>,
}

impl Including {
    fn of(doc: &Doc, at: CharId, recorded: bool, shelf: &Shelf, around: &Around) -> Including {
        let target = Target::of(doc, at);
        let version = target.as_ref().filter(|_| recorded)
            .and_then(|t| doc.field(&included_record(&t.work), "version")).map(str::to_string);
        let mode = if recorded { Version::Recorded } else { Version::Library };
        let styles = target.iter().flat_map(|t| &t.styles)
            .map(|style| preamble::find(doc, shelf, mode, Kind::Style, style).map(|used| used.content))
            .collect();
        Including { record: doc.fields_of(&inclusion_record(at)), version, styles, author: around.author.clone(), me: around.me.clone() }
    }
}

/// What every Inclusion of an open Work is worked out in, read from it once per asking.
struct Around {
    /// Its ID, if it has one yet.
    me: Option<String>,
    author: String,
    /// Its Annotations.
    notes: Vec<Ann>,
}

impl Around {
    fn of(doc: &Doc, me: Option<&str>) -> Around {
        Around { me: me.map(str::to_string), author: Preamble::of(doc).author, notes: annotations_of(doc, me.unwrap_or_default()) }
    }

    /// A hash of the Annotations that can print in an Inclusion that read `read`: those on the
    /// Works it shows (or on their Annotations), and those on this Work's own.
    fn hash_for(&self, read: &Read) -> u64 {
        let me = self.me.as_deref().unwrap_or_default();
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for ann in self.notes.iter().filter(|a| a.note.work == me || read.found.iter().any(|(work, _)| *work == a.note.work)) {
            (&ann.id, &ann.note.work, &ann.note.pieces, &ann.note.on, &ann.note.quote, &ann.note.body).hash(&mut hasher);
        }
        hasher.finish()
    }
}

impl Vault {
    /// A `.db`'s Work ID (`storage::identity`), read once and kept while the file is unchanged.
    /// A different Work can come to have the same path (one renamed away, another made or moved
    /// there), and an empty one gets its ID with its first Change: either way the file's time
    /// differs, so it's read again.
    pub(super) fn identity_of(&mut self, db: &Path) -> Option<String> {
        let stamp = std::fs::metadata(db).and_then(|m| m.modified()).ok();
        if let Some((at, known)) = self.identities.get(db) {
            if stamp.is_some() && *at == stamp {
                return known.clone();
            }
        }
        let read = storage::identity(db).ok().flatten();
        self.identities.insert(db.to_path_buf(), (stamp, read.clone()));
        read
    }

    /// Works in the Vault (`dbs`, its Histories) that have the same Work ID, because one was
    /// copied by hand: a Sync problem until one is removed, since an Inclusion of it can't tell
    /// which is meant. One problem per Work, on the copies after the first.
    pub(super) fn duplicate_problems(&mut self, dbs: &[PathBuf]) -> Vec<super::SyncProblem> {
        let mut by_identity: HashMap<String, Vec<PathBuf>> = HashMap::new();
        for db in dbs {
            if let Some(identity) = self.identity_of(db) {
                by_identity.entry(identity).or_default().push(db.clone());
            }
        }
        let mut groups: Vec<Vec<String>> = by_identity.into_values()
            .filter(|dbs| dbs.len() > 1)
            .map(|dbs| {
                // The one with the plainest name first ("Rain" before "Old/Rain copy"): it names them.
                let mut ids: Vec<String> = dbs.iter().map(|db| self.id_of(db)).collect();
                let short = |id: &String| id.rsplit('/').next().unwrap_or(id).chars().count();
                ids.sort_by_key(|id| (short(id), id.to_lowercase()));
                ids
            })
            .collect();
        groups.sort();
        groups.into_iter().map(|ids| {
            let name = ids[0].rsplit('/').next().unwrap_or(&ids[0]).to_string();
            let count = if ids.len() == 2 { "Two".to_string() } else { ids.len().to_string() };
            super::SyncProblem {
                path: ids[1..].join(", "),
                reason: format!(
                    "{count} Works claim to be {name} ({}): one was copied from the other outside the app. Move all but one to the trash, so it's clear which one Inclusions show.",
                    ids.join(", "),
                ),
                newer: false,
            }
        }).collect()
    }

    /// The Inclusions of an open Work, worked out. `recorded`: at the versions it recorded.
    /// What was worked out is kept with the Work (see `ShownCache`): asking again works out
    /// only the Inclusions whose sources changed, and gives the others as they were.
    pub(super) fn shown_in(&mut self, id: &str, recorded: bool) -> Result<Vec<Arc<Shown>>, String> {
        let id = self.current_id(id);
        let work = self.works.get_mut(&id).ok_or_else(|| format!("{id} isn't open."))?;
        let inclusions = work.doc.inclusions();
        let mut kept = std::mem::take(work.shown.mode(recorded));
        // Most Works include nothing: then the Vault isn't looked through at all.
        if inclusions.is_empty() {
            return Ok(Vec::new());
        }
        let index = self.work_index();
        let shelf = self.shelf();
        let library = self.shelves.generation();
        let work = &self.works[&id];
        let around = Around::of(&work.doc, work.identity());
        let mut ctx = Ctx { works: &self.works, index: &index, cache: &mut self.included_docs, shelf: &shelf, device: self.device, recorded, read: Read::default() };
        let mut out = Vec::with_capacity(inclusions.len());
        let mut keep = HashMap::new();
        for (at, position) in inclusions {
            let including = Including::of(&work.doc, at, recorded, &shelf, &around);
            let still = kept.remove(&at).filter(|e| e.sources.hold(&including, &around, library, &index, &self.works));
            let entry = match still {
                Some(mut entry) => {
                    // Typing in the including Work moves it, and changes nothing else.
                    if entry.shown.index != position {
                        Arc::make_mut(&mut entry.shown).index = position;
                    }
                    entry
                }
                None => {
                    let mut stack: Vec<String> = around.me.iter().cloned().collect();
                    let shown = Arc::new(shown(&mut ctx, &work.doc, at, position, &mut stack, &around.notes));
                    let read = std::mem::take(&mut ctx.read);
                    let sources = Sources {
                        annotations: around.hash_for(&read), library: read.styled.then_some(library), including, read,
                    };
                    Entry { shown, sources }
                }
            };
            out.push(entry.shown.clone());
            if !entry.sources.read.passing {
                keep.insert(at, entry);
            }
        }
        drop(ctx);
        if let Some(work) = self.works.get_mut(&id) {
            *work.shown.mode(recorded) = keep;
        }
        Ok(out)
    }

    /// The Inclusions of a Work that isn't open (or of a Work as it was at a Milestone),
    /// worked out at the versions it recorded. Nothing is kept: each call works them out.
    pub(super) fn shown_in_doc(&mut self, doc: &Doc) -> Vec<Arc<Shown>> {
        self.shown_in_doc_as(doc, true)
    }

    /// `shown_in_doc`, as the included Works are now (`recorded` false) or as recorded.
    fn shown_in_doc_as(&mut self, doc: &Doc, recorded: bool) -> Vec<Arc<Shown>> {
        if doc.inclusions().is_empty() {
            return Vec::new();
        }
        let index = self.work_index();
        let shelf = self.shelf();
        let identity = doc.field(storage::WORK_RECORD, storage::WORK_ID_FIELD).map(str::to_string);
        let mut ctx = Ctx { works: &self.works, index: &index, cache: &mut self.included_docs, shelf: &shelf, device: self.device, recorded, read: Read::default() };
        expand(&mut ctx, doc, &mut identity.into_iter().collect()).into_iter().map(Arc::new).collect()
    }

    /// `record_inclusions`, for a Work that isn't open: the Changes, to be saved by the caller.
    pub(super) fn record_inclusions_in(&mut self, doc: &mut Doc, now_ms: u64) -> Vec<Change> {
        let shown = self.shown_in_doc_as(doc, false);
        unrecorded(doc, &shown).into_iter()
            .map(|(record, field, value)| doc.set_field_local(&record, &field, &value, now_ms))
            .collect()
    }

    /// Records what an open Work keeps about its Inclusions (the versions shown, and the Story
    /// elements they use) where that changed, unless a burst is open (then it's done before a
    /// later edit). Called before edits, Exports and Milestones.
    pub(super) fn record_inclusions(&mut self, id: &str, now_ms: u64) {
        let key = self.current_id(id);
        let Some(work) = self.works.get(&key) else { return };
        if work.doc.burst().is_some() || work.doc.inclusions().is_empty() {
            return;
        }
        let Ok(shown) = self.shown_in(id, false) else { return };
        let Some(work) = self.works.get_mut(&key) else { return };
        let fields = unrecorded(&work.doc, &shown);
        if !fields.is_empty() {
            work.record_fields(&fields, now_ms);
        }
    }

    /// The Inclusions of a Work (open or not) that can't be shown now, each as "label: why",
    /// so an Export can ask before going ahead without them.
    pub fn missing_inclusions(&mut self, id: &str) -> Result<Vec<String>, String> {
        let shown = if self.works.contains_key(&self.current_id(id)) {
            self.shown_in(id, false)?
        } else {
            let (db, _) = self.paths(id)?;
            let doc = storage::load(&db, self.device).map_err(err)?.1;
            self.shown_in_doc_as(&doc, false)
        };
        Ok(shown.iter().filter_map(|s| s.missing.as_ref().map(|why| format!("{}: {why}", s.label))).collect())
    }

    /// The Inclusions of an open Work, for the editor, which holds the ones it has by their
    /// stamps (`held`): one it holds as it is is sent as only where it is now.
    pub fn changed_inclusions(&mut self, id: &str, held: &[u64]) -> Result<Vec<InclusionNow>, String> {
        let shown = self.shown_in(id, false)?;
        let work = self.works.get(&self.current_id(id)).ok_or_else(|| format!("{id} isn't open."))?;
        let me = work.identity().unwrap_or_default().to_string();
        let placed = placed(&work.text(), &work.doc.text_inclusions(), &shown);
        let held: std::collections::HashSet<u64> = held.iter().copied().collect();
        let mut out = Vec::with_capacity(placed.len());
        for (at, s) in placed {
            // The names go into copies, never into what's kept.
            let mut comments = s.comments.clone();
            for highlight in &mut comments {
                (highlight.name, highlight.colour) = self.included_sender(&s.author, &highlight.sender);
                for reply in &mut highlight.replies {
                    (reply.name, reply.colour) = self.included_sender(&s.author, &reply.sender);
                }
            }
            let mut annotations = s.notes.clone();
            self.name_owners(&mut annotations, &me);
            let stamp = editor_stamp(s.generation, &comments, &annotations);
            out.push(if held.contains(&stamp) {
                InclusionNow::Held { at, stamp }
            } else {
                InclusionNow::Shown(view(at, s, comments, annotations, stamp))
            });
        }
        Ok(out)
    }

    /// The Inclusions of an open Work, all in full, as an editor that holds none is sent them.
    #[cfg(test)]
    pub fn inclusions(&mut self, id: &str) -> Result<Vec<InclusionView>, String> {
        Ok(self.changed_inclusions(id, &[])?.into_iter().filter_map(|now| match now {
            InclusionNow::Shown(view) => Some(view),
            InclusionNow::Held { .. } => None,
        }).collect())
    }

    /// The name and colour of a Comment's sender in an included Work (`author`: its author name).
    pub(super) fn included_sender(&self, author: &str, sender: &str) -> (String, String) {
        match sender.strip_prefix("reviewer/") {
            None => (if author.trim().is_empty() { "Author".into() } else { author.to_string() }, "author".into()),
            Some(id) => match self.reviewer(id) {
                Some(r) => (r.name, r.colour),
                None => ("Unknown reviewer".into(), "unknown".into()),
            },
        }
    }

    /// A new Comment on included text, made in the including Work `id` but kept in the Work it
    /// includes (ADR 0015): `at` is where the Inclusion's character is in `id`'s text, `from..to`
    /// what was selected in the included text as shown (UTF-16). It can't reach past the
    /// included Work's own text (into its own Inclusions).
    pub fn comment_on_inclusion(&mut self, id: &str, at: usize, from: usize, to: usize, sender: &str, body: &str, now_ms: u64) -> Result<(), String> {
        let shown = self.shown_in(id, false)?;
        let doc = &self.works.get(&self.current_id(id)).ok_or_else(|| format!("{id} isn't open."))?.doc;
        let s = inclusion_at(doc, at, &shown).ok_or("That Inclusion isn't there any more.")?;
        let work = s.name.clone().ok_or("The Work it includes can't be found.")?;
        let chars = |p: usize| crate::positions::Positions::new(&s.plain).to_char(p).map_err(|e| e.to_string());
        let (from, to) = (chars(from)?, chars(to)?);
        if from >= to {
            return Err("Select some of the included text to comment on.".into());
        }
        let &(p, b, _) = s.runs.iter().find(|&&(p, _, len)| from >= p && to <= p + len)
            .ok_or("A Comment can't reach past the edge of the included text: select less.")?;
        let (from, to) = (b + from - p, b + to - p);
        self.edit_other(&work, now_ms, |text| {
            let positions = crate::positions::Positions::new(text);
            vec![Op::Comment { from: positions.to_utf16(from), to: positions.to_utf16(to), sender: sender.into(), body: body.into(), sender_name: None }]
        })
    }

    /// The Author saw the note about a new Chapter after the Inclusion whose character is at
    /// `at` (UTF-16) in `id` (and included it too, or dismissed it): the Inclusion now remembers
    /// the heading that follows its Chapter now, so the note goes.
    pub fn settle_split(&mut self, id: &str, at: usize, now_ms: u64) -> Result<(), String> {
        let shown = self.shown_in(id, false)?;
        let key = self.current_id(id);
        let work = self.works.get(&key).ok_or_else(|| format!("{id} isn't open."))?;
        let found = inclusion_at(&work.doc, at, &shown).ok_or("That Inclusion isn't there any more.")?;
        let Some(target) = &found.target else { return Ok(()) };
        if found.split.is_none() {
            return Ok(());
        }
        // The heading after the Chapter now, in the included Work as it is now.
        let index = self.work_index();
        let located = index.get(&target.work).cloned().ok_or("The Work it includes can't be found.")?;
        let shelf = self.shelf();
        let next = {
            let mut ctx = Ctx { works: &self.works, index: &index, cache: &mut self.included_docs, shelf: &shelf, device: self.device, recorded: false, read: Default::default() };
            let doc = ctx.doc(&located, None)?;
            let chars: Vec<char> = doc.committed_text().chars().collect();
            let start = target.chapter.and_then(|c| doc.index_of_char(c)).ok_or("The Chapter it includes is gone.")?;
            let (_, end) = chapter_range(&chars, start).ok_or("The Chapter it includes is gone.")?;
            doc.visible().get(end).map(|&(id, _)| id)
        };
        let Some(next) = next else { return Ok(()) };
        let record = inclusion_record(found.at);
        self.with_work(id, now_ms, |w, _| {
            w.close_burst(now_ms);
            w.record_fields(&[(record, "next".into(), next.to_string())], now_ms);
            w.save();
            Ok(())
        })
    }

    /// Gives the Inclusion whose character is at `at` (UTF-16) in `id` these Styles (from the
    /// Style library, by name), for it only, on top of the Work's Look. Recorded in `id`, like
    /// what it includes, so Milestones keep them; the Styles' content is recorded on the next edit.
    pub fn set_inclusion_styles(&mut self, id: &str, at: usize, styles: &[String], now_ms: u64) -> Result<(), String> {
        if styles.iter().any(|s| s.trim().is_empty() || s.contains('\n')) {
            return Err("Not a Style's name.".into());
        }
        let shown = self.shown_in(id, false)?;
        let key = self.current_id(id);
        let doc = &self.works.get(&key).ok_or_else(|| format!("{id} isn't open."))?.doc;
        let found = inclusion_at(doc, at, &shown).ok_or("That Inclusion isn't there any more.")?;
        let record = inclusion_record(found.at);
        let shelf = self.shelf();
        let generation = self.library_generation;
        self.with_work(id, now_ms, |w, _| {
            w.close_burst(now_ms);
            w.record_fields(&[(record, "styles".into(), styles.join("\n"))], now_ms);
            // The Styles' content too, now, so the Text file and Exports have them.
            w.record_library(&shelf, generation, now_ms);
            w.save();
            Ok(())
        })
    }

    /// Comment ops (by Comment ID: Reply, Resolve, Edit, Delete…) on a Work that may not be
    /// open, from the Comments panel of a Work that includes it.
    pub fn comment_in(&mut self, work: &str, ops: Vec<Op>, now_ms: u64) -> Result<(), String> {
        if ops.iter().any(|op| !matches!(op, Op::Reply { .. } | Op::EditComment { .. } | Op::SetCommentSender { .. } | Op::Resolve { .. } | Op::DeleteComment { .. })) {
            return Err("Only a Comment's Replies and settings can be changed this way.".into());
        }
        self.edit_other(work, now_ms, |_| ops)
    }

    /// Edits another Work (`work`: its ID in the Vault) from elsewhere: opened here for it if it
    /// isn't open, and closed again. Its open burst closes first, so `ops` (made from its text by
    /// `make`) see the text as its History has it.
    fn edit_other(&mut self, work: &str, now_ms: u64, make: impl FnOnce(&str) -> Vec<Op>) -> Result<(), String> {
        let opened_here = !self.works.contains_key(&self.current_id(work));
        if opened_here {
            self.open_work(work, now_ms)?;
        }
        let result = (|| {
            let text = self.with_work(work, now_ms, |w, _| {
                w.close_burst(now_ms);
                w.save();
                Ok(w.text())
            })?;
            self.edit(work, make(&text), now_ms).map(|_| ())
        })();
        if opened_here {
            self.close_work(work, now_ms);
        }
        result
    }

    /// The Chapters of a Work (an ID in the Vault), to pick one to include: each one's title and
    /// where its heading starts (UTF-16).
    pub fn chapters_of(&mut self, work: &str) -> Result<Vec<ChapterChoice>, String> {
        let (db, _) = self.paths(work)?;
        if !db.exists() {
            return Err(format!("{work} isn't in the Vault any more."));
        }
        let text = match self.works.values().find(|w| w.db == db) {
            Some(w) => w.doc.committed_text(),
            None => storage::load(&db, self.device).map_err(err)?.1.committed_text(),
        };
        let mut found = Vec::new();
        let mut at = 0;
        for line in text.split_inclusive('\n') {
            if let Some(title) = line.strip_prefix("= ") {
                let title = wrtier::footnotes::without_footnotes(title).trim().replace(['*', '_', '`'], "");
                found.push(ChapterChoice { title: if title.is_empty() { "Untitled".into() } else { title }, at });
            }
            at += line.encode_utf16().count();
        }
        Ok(found)
    }

    /// Can the Work `work` (an ID in the Vault) be included in the open Work `id`? Not if that
    /// would make a Work include itself (ADR 0015): `id` itself, or a Work that already includes
    /// `id` (directly, or through Works it includes). Asked before the Inclusion is put in the
    /// text, so a refusal changes nothing.
    pub fn check_inclusion(&mut self, id: &str, work: &str) -> Result<(), String> {
        let target = self.target_for(work, None)?;
        self.refuse_loop(id, work, &target)
    }

    /// `check_inclusion`, for a Target already worked out.
    pub(super) fn refuse_loop(&mut self, id: &str, work: &str, target: &Target) -> Result<(), String> {
        let Some(me) = self.works.get(&self.current_id(id)).and_then(|w| w.identity()).map(str::to_string) else { return Ok(()) };
        let name = work.rsplit('/').next().unwrap_or(work);
        if target.work == me {
            return Err("A Work can't include itself.".into());
        }
        let index = self.work_index();
        let mut seen = std::collections::HashSet::new();
        let mut todo = vec![target.work.clone()];
        while let Some(next) = todo.pop() {
            if !seen.insert(next.clone()) {
                continue;
            }
            let Some(located) = index.get(&next) else { continue };
            let read;
            let doc = match self.works.values().find(|w| w.db == located.db) {
                Some(open) => &open.doc,
                None => match storage::load(&located.db, self.device) {
                    Ok((_, doc)) => {
                        read = doc;
                        &read
                    }
                    Err(_) => continue, // can't be read now: nothing it includes can be known
                },
            };
            let includes: Vec<String> = doc.inclusions().into_iter().filter_map(|(at, _)| Target::of(doc, at)).map(|t| t.work).collect();
            if includes.contains(&me) {
                return Err(format!("{name} already includes this Work, so including it here would make it include itself."));
            }
            todo.extend(includes);
        }
        Ok(())
    }

    /// "New Collection from selected Works…": a new Work `id` holding an Inclusion of each of
    /// `works` (IDs in the Vault), whole and in that order, with a blank line between them.
    /// Every one is checked before anything is made.
    pub fn create_collection(&mut self, id: &str, works: &[String], now_ms: u64) -> Result<crate::vault::OpenedWork, String> {
        if works.is_empty() {
            return Err("Select the Works to collect first.".into());
        }
        for work in works {
            self.target_for(work, None)?;
        }
        let created = self.create_work(id, now_ms)?;
        // One character each, on lines of their own: at 0, 3, 6…
        let mut ops = vec![Op::Paste { from: 0, to: 0, text: vec![INCLUSION.to_string(); works.len()].join("\n\n") }];
        ops.extend(works.iter().enumerate().map(|(k, work)| Op::Include { at: 3 * k, work: work.clone(), chapter: None, target: None }));
        self.edit(&created.id, ops, now_ms)?;
        let text = self.works.get(&self.current_id(&created.id)).map(|w| w.text()).unwrap_or_default();
        Ok(crate::vault::OpenedWork { text, ..created })
    }

    /// What an Inclusion of the Work `work` (an ID in the Vault) should record: its ID, and the
    /// character starting the heading of the Chapter that starts at `chapter` (a position in
    /// its text, UTF-16), if one.
    pub(super) fn target_for(&mut self, work: &str, chapter: Option<usize>) -> Result<Target, String> {
        let (db, _) = self.paths(work)?;
        // (Loading a `.db` that isn't there would make an empty one.)
        if !db.exists() {
            return Err(format!("{work} isn't in the Vault any more."));
        }
        let open = self.works.values().find(|w| w.db == db);
        let loaded;
        let doc = match open {
            Some(w) => &w.doc,
            None => {
                loaded = storage::load(&db, self.device).map_err(err)?.1;
                &loaded
            }
        };
        let identity = doc.field(storage::WORK_RECORD, storage::WORK_ID_FIELD).map(str::to_string)
            .or_else(|| storage::identity(&db).ok().flatten())
            .ok_or_else(|| format!("{work} has no ID yet: open it once, then include it."))?;
        let (chapter, next) = match chapter {
            None => (None, None),
            Some(at) => {
                let text = doc.committed_text();
                let index = crate::positions::Positions::new(&text).to_char(at).map_err(|e| e.to_string())?;
                let chars: Vec<char> = text.chars().collect();
                let (_, end) = chapter_range(&chars, index).ok_or("There's no Chapter heading there.")?;
                let visible = doc.visible();
                (Some(visible[index].0), visible.get(end).map(|&(id, _)| id))
            }
        };
        Ok(Target { work: identity, chapter, styles: Vec::new(), next })
    }
}

/// A Work's ID under `base` (the trash): its path from there, without the extension.
pub(super) fn relative_id(base: &Path, db: &Path) -> String {
    let relative = db.strip_prefix(base).unwrap_or(db);
    let joined = relative.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/");
    joined.strip_suffix(".db").map(str::to_string).unwrap_or(joined)
}

/// What an including Work should record now (ADR 0015), where it differs from what it
/// recorded: the version shown of each Work it includes directly, and the Story elements its
/// Inclusions use. Returns (record, field, value).
pub fn unrecorded(doc: &Doc, shown: &[Arc<Shown>]) -> Vec<(String, String, String)> {
    let mut out: Vec<(String, String, String)> = Vec::new();
    for s in shown {
        let (Some(target), Some(version)) = (&s.target, &s.version) else { continue };
        let record = included_record(&target.work);
        let version = version_text(version);
        if doc.field(&record, "version") != Some(version.as_str()) && !out.iter().any(|(r, _, _)| *r == record) {
            out.push((record, "version".into(), version));
        }
    }
    // Only ever added to: an element an Inclusion stopped using costs nothing to keep.
    let mut elements = preamble::included_elements(doc);
    let before = elements.len();
    for name in shown.iter().flat_map(|s| &s.elements) {
        if !elements.contains(name) {
            elements.push(name.clone());
        }
    }
    if elements.len() != before {
        out.push((preamble::INCLUDED_ELEMENTS.into(), "names".into(), elements.join("\n")));
    }
    out
}

/// The Story elements the Inclusions use, for a Page preview that shows them as they are now.
pub fn elements_of(shown: &[Arc<Shown>]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for name in shown.iter().flat_map(|s| &s.elements) {
        if !out.contains(name) {
            out.push(name.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::vault::tests_support::open;
    use crate::vault::Export;
    use crate::work::Origin;

    fn chars(s: &str) -> Vec<char> {
        s.chars().collect()
    }

    fn typing(from: usize, text: &str) -> Op {
        Op::Type { from, to: from, text: text.into(), origin: Origin::Input }
    }

    /// Pastes an Inclusion character at `at` in `id` (on a line of its own) and says it
    /// includes `work`, or its Chapter starting at `chapter`.
    fn include(v: &mut Vault, id: &str, at: usize, work: &str, chapter: Option<usize>, now_ms: u64) {
        v.edit(id, vec![
            Op::Paste { from: at, to: at, text: INCLUSION.to_string() },
            Op::Include { at, work: work.into(), chapter, target: None },
        ], now_ms).unwrap();
    }

    const RAIN: &str = "= One\n\nThe rain had stopped.\n\n= Two\n\nShe went home.";

    /// A Vault with a short story, "Rain" (in Danish, two Chapters), and "Collected", which
    /// has an introduction of its own and then includes all of "Rain".
    fn collected(dir: &Path) -> Vault {
        let mut v = open(dir);
        v.create_work("Rain", 1000).unwrap();
        let p = Preamble { looks: vec!["Paperback".into()], title: "Rain at Night".into(), language: "da".into(), ..Preamble::default() };
        v.set_preamble("Rain", &p, 1100).unwrap();
        v.edit("Rain", vec![typing(0, RAIN)], 1200).unwrap();
        v.close_work("Rain", 1300);
        v.create_work("Collected", 2000).unwrap();
        v.edit("Collected", vec![typing(0, "My introduction.\n\n")], 2100).unwrap();
        v.tick(10_000); // the typing burst closes
        include(&mut v, "Collected", 18, "Rain", None, 11_000);
        v
    }

    fn compiles(header: &crate::preamble::Header, body: TypstBody) -> usize {
        let mut t = crate::typeset::Typesetter::new(false);
        let c = t.compile("x", Path::new("none"), header, body);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        c.pages.len()
    }

    #[test]
    fn included_text_keeps_its_own_works_paragraphs() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = open(dir.path());
        // "Verse" is new, so its Paragraphs end at every line ending; "Book" ends them at blank lines.
        v.create_work("Verse", 1000).unwrap();
        v.edit("Verse", vec![typing(0, "One.\nTwo.")], 1100).unwrap();
        v.close_work("Verse", 1200);
        v.create_work("Book", 2000).unwrap();
        v.set_preamble("Book", &Preamble::default(), 2050).unwrap();
        v.edit("Book", vec![typing(0, "Book line\njoined.\n\n")], 2100).unwrap();
        v.tick(10_000);
        include(&mut v, "Book", 19, "Verse", None, 11_000);

        let views = v.inclusions("Book").unwrap();
        assert_eq!(views[0].paragraphs, preamble::Paragraphs::Line);
        let (body, header) = v.typeset_input("Book", None, 12_000).unwrap();
        assert!(body.text().starts_with("Book line\njoined.\n\n"), "the Book's own lines stay joined: {}", body.text());
        assert!(body.text().contains("One.\n\nTwo."), "the included lines are Paragraphs: {}", body.text());
        compiles(&header, body);
    }

    #[test]
    fn a_work_shows_another_and_typesets_it_in_its_own_look() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views.len(), 1);
        assert_eq!((views[0].at, views[0].label.as_str(), views[0].text.as_str()), (18, "Rain", RAIN));
        assert!(views[0].whole && views[0].missing.is_none());
        let (body, header) = v.typeset_input("Collected", None, 12_000).unwrap();
        assert!(body.text().contains("The rain had stopped.") && body.text().contains("lang: \"da\"") && body.text().contains("\"Rain at Night\""), "{}", body.text());
        assert!(compiles(&header, body) >= 2, "the Collection's own page, then the story's");
    }

    #[test]
    fn asking_for_the_inclusions_again_reads_neither_the_library_nor_the_vault_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.inclusions("Collected").unwrap();
        let (reads, index) = (v.shelves.reads(), v.work_index());
        v.inclusions("Collected").unwrap();
        v.inclusions("Collected").unwrap();
        assert_eq!(v.shelves.reads(), reads, "the Style library isn't read again");
        assert!(Arc::ptr_eq(&index, &v.work_index()), "nor is the Vault walked again");

        // Once the library changes, it's read again (once).
        std::fs::write(dir.path().join("styles/Mine.typ"), "// Style: Mine\n").unwrap();
        assert!(v.library_changed());
        v.inclusions("Collected").unwrap();
        v.inclusions("Collected").unwrap();
        assert_eq!(v.shelves.reads(), reads + 1);
    }

    /// Which of `after` are the very same Inclusions as in `before` (kept, not worked out again).
    fn kept(before: &[Arc<Shown>], after: &[Arc<Shown>]) -> Vec<bool> {
        before.iter().zip(after).map(|(b, a)| Arc::ptr_eq(b, a)).collect()
    }

    #[test]
    fn asking_again_with_nothing_changed_gives_the_very_same_inclusions() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        for recorded in [false, true] {
            let first = v.shown_in("Collected", recorded).unwrap();
            let again = v.shown_in("Collected", recorded).unwrap();
            assert_eq!(kept(&first, &again), [true], "recorded: {recorded}");
        }
    }

    #[test]
    fn typing_and_deleting_in_the_including_work_works_out_no_inclusion_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.edit("Collected", vec![typing(0, "Note. ")], 12_000).unwrap(); // records the version shown
        v.tick(20_000); // the burst closes
        let generations = |shown: &[Arc<Shown>]| shown.iter().map(|s| s.generation).collect::<Vec<_>>();
        let (now, recorded) = (v.shown_in("Collected", false).unwrap(), v.shown_in("Collected", true).unwrap());
        let built = wrtier::typst_body::built();
        // "Note. My introduction.": typed before it, a delete in it, more typing.
        v.edit("Collected", vec![typing(0, "More. ")], 21_000).unwrap();
        v.edit("Collected", vec![Op::Delete { from: 15, to: 17, origin: Origin::Input }], 21_100).unwrap();
        v.edit("Collected", vec![typing(0, "x")], 21_200).unwrap();
        let (now_after, recorded_after) = (v.shown_in("Collected", false).unwrap(), v.shown_in("Collected", true).unwrap());
        v.inclusions("Collected").unwrap();
        assert_eq!(wrtier::typst_body::built(), built, "nothing was worked out again");
        assert_eq!((generations(&now_after), generations(&recorded_after)), (generations(&now), generations(&recorded)));
        // Each where its character is now.
        let position = v.works["Collected"].doc.inclusions()[0].1;
        assert_ne!(position, now[0].index);
        assert_eq!((now_after[0].index, recorded_after[0].index), (position, position));
    }

    /// `collected`, with "Sun" included too, before the introduction: Sun's Inclusion first,
    /// then Rain's (at 20).
    fn two_stories(dir: &Path) -> Vault {
        let mut v = collected(dir);
        v.create_work("Sun", 12_000).unwrap();
        v.edit("Sun", vec![typing(0, "It was sunny.")], 12_100).unwrap();
        v.close_work("Sun", 12_200);
        include(&mut v, "Collected", 0, "Sun", None, 13_000);
        v.edit("Collected", vec![typing(1, "\n")], 13_100).unwrap(); // records the versions shown
        v.tick(20_000);
        v
    }

    #[test]
    fn an_edit_in_an_included_work_open_in_another_tab_works_out_only_its_inclusion_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        v.open_work("Rain", 21_000).unwrap();
        let before = v.shown_in("Collected", false).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " The end.")], 21_100).unwrap();
        v.tick(30_000); // the burst closes
        let after = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&before, &after), [true, false]);
        assert!(after[1].plain.ends_with("The end."), "{}", after[1].plain);
    }

    /// The stamp of an Inclusion as the editor was sent it.
    fn stamp_of(now: &InclusionNow) -> u64 {
        match now {
            InclusionNow::Held { stamp, .. } => *stamp,
            InclusionNow::Shown(view) => view.stamp,
        }
    }

    #[test]
    fn the_editor_is_sent_in_full_only_the_inclusions_it_does_not_hold_as_they_are() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        let first = v.changed_inclusions("Collected", &[]).unwrap();
        let [InclusionNow::Shown(sun), InclusionNow::Shown(rain)] = &first[..] else { panic!("{first:?}") };
        assert_eq!((sun.text.as_str(), rain.text.as_str()), ("It was sunny.", RAIN));
        let held: Vec<u64> = first.iter().map(stamp_of).collect();
        // Asked again with the stamps held: no texts, only where each is and its stamp.
        let again = v.changed_inclusions("Collected", &held).unwrap();
        assert_eq!(again, [
            InclusionNow::Held { at: sun.at, stamp: held[0] },
            InclusionNow::Held { at: rain.at, stamp: held[1] },
        ]);
        // Rain changes in its own tab: only its Inclusion comes back in full, with a new stamp.
        v.open_work("Rain", 21_000).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " The end.")], 21_100).unwrap();
        v.tick(30_000);
        let after = v.changed_inclusions("Collected", &held).unwrap();
        assert_eq!(after[0], InclusionNow::Held { at: sun.at, stamp: held[0] });
        let InclusionNow::Shown(changed) = &after[1] else { panic!("{:?}", after[1]) };
        assert!(changed.text.ends_with("The end."), "{}", changed.text);
        assert!(!held.contains(&changed.stamp));
        // Typing in the Collection moves them, and sends no text.
        v.edit("Collected", vec![typing(sun.at + 1, "\nA line.")], 31_000).unwrap();
        let held = [held[0], changed.stamp];
        let moved = v.changed_inclusions("Collected", &held).unwrap();
        assert_eq!(moved, [
            InclusionNow::Held { at: sun.at, stamp: held[0] },
            InclusionNow::Held { at: rain.at + 8, stamp: held[1] },
        ]);
    }

    #[test]
    fn a_reviewer_renamed_sends_again_the_inclusions_their_comments_show_in() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let reviewer = v.add_reviewer("Ann", "Editor", 11_500).unwrap();
        let from = RAIN.find("rain had").unwrap();
        v.comment_on_inclusion("Collected", 18, from, from + 8, &format!("reviewer/{}", reviewer.id), "Too plain?", 12_000).unwrap();
        let held: Vec<u64> = v.changed_inclusions("Collected", &[]).unwrap().iter().map(stamp_of).collect();
        v.update_reviewer(&reviewer.id, "Annie", "Editor", &reviewer.colour, 13_000).unwrap();
        let after = v.changed_inclusions("Collected", &held).unwrap();
        let [InclusionNow::Shown(view)] = &after[..] else { panic!("{after:?}") };
        assert_eq!(view.comments[0].name, "Annie");
    }

    #[test]
    fn an_included_work_changed_in_its_file_works_out_only_its_inclusion_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        let before = v.shown_in("Collected", false).unwrap();
        // Another Device's edit arrives in Rain's file.
        let crate::vault::Opened::Vault(mut other) = Vault::open(dir.path(), wrtier::ids::DeviceId(2), false, &dir.path().join(".other")).unwrap() else { panic!() };
        other.open_work("Rain", 21_000).unwrap();
        other.edit("Rain", vec![typing(RAIN.len(), " Elsewhere.")], 21_100).unwrap();
        other.close_work("Rain", 21_200);
        let after = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&before, &after), [true, false]);
        assert!(after[1].plain.ends_with("Elsewhere."), "{}", after[1].plain);
    }

    #[test]
    fn an_edit_in_a_work_included_two_deep_works_out_only_the_inclusion_it_is_in_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        v.close_work("Collected", 21_000);
        // "Book" includes "Sun", and "Collected", which includes "Rain".
        v.create_work("Book", 22_000).unwrap();
        v.edit("Book", vec![typing(0, "Editors.\n\n")], 22_100).unwrap();
        v.tick(30_000);
        include(&mut v, "Book", 10, "Collected", None, 31_000);
        include(&mut v, "Book", 0, "Sun", None, 31_100);
        v.open_work("Rain", 32_000).unwrap();
        let before = v.shown_in("Book", false).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " The end.")], 32_100).unwrap();
        v.tick(40_000);
        let after = v.shown_in("Book", false).unwrap();
        assert_eq!(kept(&before, &after), [true, false]);
        assert!(after[1].plain.ends_with("The end."), "{}", after[1].plain);
    }

    #[test]
    fn an_annotation_made_or_changed_works_out_only_the_inclusion_it_prints_in_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        let before = v.shown_in("Collected", false).unwrap();
        let from = RAIN.find("rain had").unwrap();
        let ann = v.annotate("Collected", 20, from, from + 8, "New.", 21_000).unwrap();
        let made = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&before, &made), [true, false]);
        assert_eq!(made[1].notes[0].body, "New.");
        v.set_annotation_body("Collected", &ann, "Changed.", 22_000).unwrap();
        let changed = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&made, &changed), [true, false]);
        assert_eq!(changed[1].notes[0].body, "Changed.");
    }

    #[test]
    fn a_style_library_change_works_out_only_the_inclusions_with_styles_of_their_own_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        v.set_inclusion_styles("Collected", 20, &["Book text".into()], 21_000).unwrap();
        let before = v.shown_in("Collected", false).unwrap();
        std::fs::write(dir.path().join("styles/Mine.typ"), "// Style: Mine\n").unwrap();
        assert!(v.library_changed());
        let after = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&before, &after), [true, false]);
    }

    #[test]
    fn a_work_trashed_or_renamed_works_out_only_its_inclusion_again() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = two_stories(dir.path());
        let before = v.shown_in("Collected", false).unwrap();
        v.trash_work("Sun", 21_000).unwrap();
        let trashed = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&before, &trashed), [false, true]);
        assert_eq!(trashed[0].missing.as_deref(), Some("Sun is in the trash."));
        v.rename_work("Rain", "Showers").unwrap();
        let renamed = v.shown_in("Collected", false).unwrap();
        assert_eq!(kept(&trashed, &renamed), [true, false]);
        assert_eq!(renamed[1].name.as_deref(), Some("Showers"));
    }

    #[test]
    fn closing_the_work_lets_go_of_its_inclusions() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let before = [v.shown_in("Collected", false).unwrap(), v.shown_in("Collected", true).unwrap()];
        v.close_work("Collected", 12_000);
        v.open_work("Collected", 13_000).unwrap();
        let after = [v.shown_in("Collected", false).unwrap(), v.shown_in("Collected", true).unwrap()];
        assert_eq!((kept(&before[0], &after[0]), kept(&before[1], &after[1])), (vec![false], vec![false]));
    }

    #[test]
    fn the_timer_and_other_commands_on_other_threads_keep_the_typing_in_order() {
        use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
        use std::sync::Mutex;
        let dir = tempfile::tempdir().unwrap();
        let vault = Arc::new(Mutex::new(collected(dir.path())));
        let clock = Arc::new(AtomicU64::new(20_000));
        let stop = Arc::new(AtomicBool::new(false));
        let run = |f: fn(&mut Vault, u64)| {
            let (vault, clock, stop) = (vault.clone(), clock.clone(), stop.clone());
            std::thread::spawn(move || while !stop.load(Ordering::Relaxed) {
                let now = clock.fetch_add(10, Ordering::Relaxed);
                f(&mut vault.lock().unwrap(), now);
            })
        };
        let others = [
            run(|v, now| { v.tick(now); }),
            run(|v, _| { v.inclusions("Collected").unwrap(); }),
            run(|v, now| { v.list(now); }),
        ];
        for _ in 0..40 {
            let now = clock.fetch_add(10, Ordering::Relaxed);
            vault.lock().unwrap().edit("Collected", vec![typing(0, "a")], now).unwrap();
        }
        stop.store(true, Ordering::Relaxed);
        for thread in others {
            thread.join().expect("no thread panicked");
        }
        let mut v = Arc::try_unwrap(vault).ok().unwrap().into_inner().unwrap();
        let (text, _) = v.work_text("Collected", clock.load(Ordering::Relaxed)).unwrap();
        assert!(text.starts_with(&format!("{}My introduction.", "a".repeat(40))), "{text}");
        // And it's all saved: reopened, it's the same.
        v.close_work("Collected", clock.load(Ordering::Relaxed));
        let mut again = open(dir.path());
        assert_eq!(again.open_work("Collected", clock.load(Ordering::Relaxed)).unwrap().text, text);
    }

    #[test]
    fn the_preview_is_live_and_a_milestone_keeps_the_version_it_showed() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.make_milestone("Collected", "Sent", 12_000).unwrap();
        let sent = v.milestones("Collected", 12_100).unwrap()[0].id.clone();
        // The story changes after the Milestone, in its own tab.
        v.open_work("Rain", 13_000).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " Changed later.")], 13_100).unwrap();
        v.tick(20_000);
        let (now, _) = v.typeset_input("Collected", None, 20_100).unwrap();
        assert!(now.text().contains("Changed later."), "the Page preview follows the story");
        assert!(v.inclusions("Collected").unwrap()[0].text.ends_with("Changed later."));
        let (then, header) = v.typeset_input_at("Collected", &sent, None, 20_200).unwrap();
        assert!(then.text().contains("She went home.") && !then.text().contains("Changed later."), "the Milestone shows what was sent");
        compiles(&header, then);
    }

    #[test]
    fn the_text_file_writes_out_the_recorded_version_and_reads_back_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.edit("Collected", vec![typing(0, "Note. ")], 12_000).unwrap(); // records the version shown
        v.close_work("Collected", 13_000);
        let file = std::fs::read_to_string(dir.path().join("Collected.typ")).unwrap();
        assert!(file.contains("The rain had stopped.") && file.contains("// ---- Included by wrtier"), "{file}");
        assert!(!file.contains(INCLUSION));
        // It compiles on its own, and opening the Work again finds nothing new in it.
        let mut t = crate::typeset::Typesetter::new(false);
        let c = t.compile("file", Path::new("none"), &Default::default(), wrtier::typst_body::TypstBody::plain(&file));
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let before = storage::read_all(&dir.path().join("Collected.db")).unwrap().len();
        let opened = v.open_work("Collected", 14_000).unwrap();
        assert_eq!(opened.notice, None);
        assert_eq!(storage::read_all(&dir.path().join("Collected.db")).unwrap().len(), before);
        assert_eq!(opened.text.matches(INCLUSION).count(), 1);
    }

    #[test]
    fn a_delete_a_paste_and_typing_over_a_selection_in_a_collection_work_out_no_inclusion() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.inclusions("Collected").unwrap(); // the editor's poll: what it shows is worked out
        let built = wrtier::typst_body::built();
        // "My introduction.": the first edit records the version shown, too.
        v.edit("Collected", vec![Op::Delete { from: 0, to: 3, origin: Origin::Input }], 12_000).unwrap();
        v.edit("Collected", vec![Op::Paste { from: 0, to: 0, text: "Our ".into() }], 12_100).unwrap();
        v.edit("Collected", vec![Op::Type { from: 4, to: 16, text: "foreword".into(), origin: Origin::Input }], 12_200).unwrap();
        assert_eq!(wrtier::typst_body::built(), built, "no Inclusion was worked out");
        assert!(v.works["Collected"].text().starts_with("Our foreword."), "{}", v.works["Collected"].text());
    }

    #[test]
    fn after_a_newer_version_is_recorded_the_next_text_file_written_uses_it() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.edit("Collected", vec![typing(0, "Note. ")], 12_000).unwrap(); // records the version shown
        v.leave("Collected", 13_000).unwrap();
        let file = || std::fs::read_to_string(dir.path().join("Collected.typ")).unwrap();
        assert!(file().contains("She went home."), "{}", file());
        // The story changes in its own tab: the Collection hasn't recorded that version yet.
        v.open_work("Rain", 14_000).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " Changed later.")], 14_100).unwrap();
        v.tick(50_000); // the burst closes
        assert!(!file().contains("Changed later."), "{}", file());
        // The next edit in the Collection records it, and the timer's next Text file has it.
        v.edit("Collected", vec![typing(0, "x")], 51_000).unwrap();
        v.tick(90_000);
        assert!(file().contains("She went home. Changed later."), "{}", file());
    }

    #[test]
    fn a_chapter_can_be_included_and_goes_missing_with_its_heading() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let two = RAIN.find("= Two").unwrap();
        include(&mut v, "Collected", 0, "Rain", Some(two), 12_000);
        let views = v.inclusions("Collected").unwrap();
        assert_eq!((views[0].label.as_str(), views[0].text.as_str(), views[0].whole), ("Rain: Two", "= Two\n\nShe went home.", false));
        // The heading is deleted in the story: the Inclusion says so.
        v.open_work("Rain", 13_000).unwrap();
        v.edit("Rain", vec![Op::Delete { from: two, to: two + 6, origin: Origin::Input }], 13_100).unwrap();
        v.tick(20_000);
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views[0].missing.as_deref(), Some("The Chapter it includes is no longer in Rain."));
        let (body, header) = v.typeset_input("Collected", None, 20_100).unwrap();
        assert!(body.text().contains("no longer in Rain"));
        compiles(&header, body);
    }

    #[test]
    fn a_loop_and_a_trashed_work_show_placeholders() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.open_work("Rain", 12_000).unwrap();
        // Including "Collected" back in "Rain" is refused, before anything changes, and so is
        // including a Work in itself.
        let refused = v.check_inclusion("Rain", "Collected").unwrap_err();
        assert!(refused.contains("Collected already includes this Work"), "{refused}");
        assert_eq!(v.check_inclusion("Collected", "Collected").unwrap_err(), "A Work can't include itself.");
        assert!(v.check_inclusion("Collected", "Rain").is_ok(), "one more of it is fine");
        assert!(v.edit("Rain", vec![
            Op::Paste { from: 0, to: 0, text: INCLUSION.to_string() },
            Op::Include { at: 0, work: "Collected".into(), chapter: None, target: None },
        ], 12_050).is_err());
        // A loop can still arrive by merging (each Device made its half): as if, here.
        let target = v.target_for("Collected", None).unwrap();
        v.with_work("Rain", 12_100, |w, name| w.edit(vec![
            Op::Paste { from: 0, to: 0, text: INCLUSION.to_string() },
            Op::Include { at: 0, work: "Collected".into(), chapter: None, target: Some(target) },
        ], name, None, 12_100)).unwrap();
        let views = v.inclusions("Collected").unwrap();
        assert!(views[0].missing.is_none(), "Rain itself is still shown");
        // Inside it, where Collected would come again (it's what is being shown), a note instead.
        assert_eq!(views[0].text, format!("[Collected: Inclusion loop: Collected would include itself.]{RAIN}"));
        let (body, header) = v.typeset_input("Collected", None, 12_200).unwrap();
        assert!(body.text().contains("Inclusion loop"), "{}", body.text());
        compiles(&header, body);
        v.close_work("Rain", 12_300);
        v.trash_work("Rain", 12_400).unwrap();
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views[0].missing.as_deref(), Some("Rain is in the trash."));
    }

    #[test]
    fn a_comment_on_included_text_is_kept_in_the_included_work_and_shown_in_both() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        // Commented in "Collected", on "rain had" in the included text ("Rain" isn't open).
        let from = RAIN.find("rain had").unwrap();
        v.comment_on_inclusion("Collected", 18, from, from + 8, "author", "Too plain?", 12_000).unwrap();
        assert!(!v.works.contains_key("Rain"), "opened only to record it, then closed");
        let (_, rain) = storage::load(&dir.path().join("Rain.db"), crate::vault::tests_support::ME).unwrap();
        let comments = rain.comments();
        assert_eq!((comments.len(), comments[0].quote.as_str(), comments[0].body.as_str()), (1, "rain had", "Too plain?"));
        assert!(storage::load(&dir.path().join("Collected.db"), crate::vault::tests_support::ME).unwrap().1.comments().is_empty());
        // Shown on the Inclusion, where it is in the included text.
        let views = v.inclusions("Collected").unwrap();
        let highlight = &views[0].comments[0];
        assert_eq!((highlight.ranges.clone(), highlight.name.as_str(), highlight.colour.as_str()), (vec![(from, from + 8)], "Author", "author"));
        // Replied to from "Collected": also kept in "Rain".
        let reply = Op::Reply { comment: highlight.id.clone(), sender: "author".into(), body: "Leave it.".into(), sender_name: None };
        v.comment_in("Rain", vec![reply], 13_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].comments[0].replies[0].body, "Leave it.");
        // A Comment made in "Rain" itself shows on the Inclusion too, and one outside it doesn't.
        v.open_work("Rain", 14_000).unwrap();
        let went = RAIN.find("went").unwrap();
        v.edit("Rain", vec![Op::Comment { from: went, to: went + 4, sender: "author".into(), body: "Where?".into(), sender_name: None }], 14_100).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].comments.len(), 2);
        // Typing in "Rain" before them (its burst still open) doesn't shift them on the
        // Inclusion, which shows what "Rain" has recorded.
        v.edit("Rain", vec![typing(0, "Prologue. ")], 15_000).unwrap();
        assert!(v.works["Rain"].doc.burst().is_some());
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views[0].comments[0].ranges, vec![(from, from + 8)]);
        assert_eq!(views[0].comments[1].ranges, vec![(went, went + 4)]);
    }

    #[test]
    fn an_annotation_prints_as_a_footnote_on_included_text_and_lives_in_the_including_work() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("rain had").unwrap();
        let ann = v.annotate("Collected", 18, from, from + 8, "Truant on _this_.", 12_000).unwrap();
        // Shown on the Inclusion, after what it covers, as this Work's own.
        let views = v.inclusions("Collected").unwrap();
        let note = &views[0].annotations[0];
        assert_eq!((note.id.as_str(), note.at, note.ranges.clone(), note.mine), (ann.as_str(), from + 8, vec![(from, from + 8)], true));
        assert_eq!((note.quote.as_str(), note.body.as_str(), note.owner_label.as_str()), ("rain had", "Truant on _this_.", "Collected"));
        // Printed right there, and it compiles.
        let (body, header) = v.typeset_input("Collected", None, 12_100).unwrap();
        assert!(body.text().contains("The rain had#footnote[Truant on _this_.] stopped."), "{}", body.text());
        compiles(&header, body);
        // Kept in "Collected", not in "Rain".
        let rain = storage::load(&dir.path().join("Rain.db"), crate::vault::tests_support::ME).unwrap().1;
        assert!(rain.records("annotation/").is_empty());
        // Changed, then undone: it reads as before; undone again, it's gone.
        v.set_annotation_body("Collected", &ann, "Changed.", 13_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "Changed.");
        v.edit("Collected", vec![Op::Undo], 13_100).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "Truant on _this_.");
        v.edit("Collected", vec![Op::Undo], 13_200).unwrap();
        assert!(v.inclusions("Collected").unwrap()[0].annotations.is_empty());
        // And redone.
        v.edit("Collected", vec![Op::Redo], 13_300).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations.len(), 1);
        // Brackets that don't pair up are refused.
        assert!(v.set_annotation_body("Collected", &ann, "a ] b", 13_400).is_err());
        // Deleted: gone, and not detached.
        v.delete_annotation("Collected", &ann, 13_500).unwrap();
        assert!(v.inclusions("Collected").unwrap()[0].annotations.is_empty());
        assert!(v.detached_annotations("Collected").unwrap().is_empty());
    }

    #[test]
    fn an_annotation_follows_its_text_and_detaches_while_it_is_gone() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let went = RAIN.find("went home").unwrap();
        let ann = v.annotate("Collected", 18, went, went + 9, "Where?", 12_000).unwrap();
        // Text typed before it in "Rain" moves it along.
        v.open_work("Rain", 13_000).unwrap();
        v.edit("Rain", vec![typing(0, "Prologue. ")], 13_100).unwrap();
        v.tick(30_000);
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].at, went + 9 + 10);
        // All of its text deleted in "Rain": detached, not printed, listed with its quote.
        let at = 10 + went;
        v.edit("Rain", vec![Op::Delete { from: at, to: at + 9, origin: Origin::Input }], 31_000).unwrap();
        v.tick(60_000);
        assert!(v.inclusions("Collected").unwrap()[0].annotations.is_empty());
        let (body, _) = v.typeset_input("Collected", None, 61_000).unwrap();
        assert!(!body.text().contains("Where?"));
        let detached = v.detached_annotations("Collected").unwrap();
        assert_eq!(detached.len(), 1);
        assert_eq!((detached[0].id.as_str(), detached[0].quote.as_str(), detached[0].label.as_str()), (ann.as_str(), "went home", "Rain"));
        // The deletion undone in "Rain": attached again.
        v.edit("Rain", vec![Op::Undo], 62_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations.len(), 1);
        assert!(v.detached_annotations("Collected").unwrap().is_empty());
    }

    #[test]
    fn deleting_an_inclusion_detaches_its_annotations_and_including_again_reattaches_them() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("rain").unwrap();
        v.annotate("Collected", 18, from, from + 4, "Rain, of course.", 12_000).unwrap();
        v.edit("Collected", vec![Op::Delete { from: 18, to: 19, origin: Origin::Input }], 13_000).unwrap();
        v.tick(30_000);
        assert_eq!(v.detached_annotations("Collected").unwrap().len(), 1);
        include(&mut v, "Collected", 18, "Rain", None, 31_000);
        assert!(v.detached_annotations("Collected").unwrap().is_empty());
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "Rain, of course.");
    }

    #[test]
    fn annotations_print_where_their_work_is_included_and_can_be_annotated_from_there() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("stopped").unwrap();
        let truant = v.annotate("Collected", 18, from, from + 7, "Truant on Zampano.", 12_000).unwrap();
        v.tick(30_000);
        v.close_work("Collected", 31_000);
        // "Book" includes "Collected", which includes "Rain".
        v.create_work("Book", 32_000).unwrap();
        v.edit("Book", vec![typing(0, "Editors.\n\n")], 32_100).unwrap();
        v.tick(50_000);
        include(&mut v, "Book", 10, "Collected", None, 51_000);
        let views = v.inclusions("Book").unwrap();
        let shown = &views[0];
        let note = &shown.annotations[0];
        assert_eq!((note.body.as_str(), note.mine, note.owner_label.as_str()), ("Truant on Zampano.", false, "Collected"));
        assert_eq!(&shown.text[note.ranges[0].0..note.ranges[0].1], "stopped");
        // The Editors on Zampano's words, two Inclusions down.
        let went = shown.text.find("went").unwrap();
        v.annotate("Book", 10, went, went + 4, "Editors on Zampano.", 52_000).unwrap();
        // And on Truant's note itself, printed at the end of its footnote.
        let owner = note.owner.clone();
        v.annotate_annotation("Book", &owner, &truant, "Editors on Truant.", 53_000).unwrap();
        let views = v.inclusions("Book").unwrap();
        let notes = &views[0].annotations;
        assert_eq!(notes.iter().map(|n| n.body.as_str()).collect::<Vec<_>>(), vec!["Truant on Zampano.", "Editors on Zampano."]);
        assert_eq!(notes[0].notes[0].body, "Editors on Truant.");
        assert!(notes[1].mine && notes[0].notes[0].owner != owner && notes[0].notes[0].mine);
        let (body, header) = v.typeset_input("Book", None, 54_000).unwrap();
        assert!(body.text().contains("stopped#footnote[Truant on Zampano.#footnote[Editors on Truant.]]."), "{}", body.text());
        assert!(body.text().contains("went#footnote[Editors on Zampano.] home"), "{}", body.text());
        compiles(&header, body);
        // Neither of the Editors' notes is in "Collected".
        v.open_work("Collected", 55_000).unwrap();
        let theirs = v.inclusions("Collected").unwrap();
        assert_eq!(theirs[0].annotations.len(), 1);
        assert!(theirs[0].annotations[0].notes.is_empty());
    }

    #[test]
    fn a_replace_all_in_the_text_and_annotations_is_one_action() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("rain").unwrap();
        let ann = v.annotate("Collected", 18, from, from + 4, "The rain again.", 12_000).unwrap();
        // "My introduction." → "My preface." in the text, and in the Annotation.
        let replace = Op::Replace {
            edits: vec![crate::work::ReplaceOpEdit { from: 3, to: 15, text: "preface".into() }],
            find: "introduction".into(), with: "preface".into(), count: 2,
            annotations: vec![crate::work::AnnotationEdit { id: ann.clone(), body: "The preface again.".into() }],
        };
        v.edit("Collected", vec![replace], 13_000).unwrap();
        assert!(v.works["Collected"].text().starts_with("My preface."));
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "The preface again.");
        v.edit("Collected", vec![Op::Undo], 14_000).unwrap();
        assert!(v.works["Collected"].text().starts_with("My introduction."));
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "The rain again.", "one undo takes both back");
        // Only in an Annotation: still one action, which undo takes back.
        let only = Op::Replace {
            edits: Vec::new(), find: "rain".into(), with: "snow".into(), count: 1,
            annotations: vec![crate::work::AnnotationEdit { id: ann.clone(), body: "The snow again.".into() }],
        };
        v.edit("Collected", vec![only], 15_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "The snow again.");
        v.edit("Collected", vec![Op::Undo], 16_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].annotations[0].body, "The rain again.");
    }

    #[test]
    fn a_comment_on_an_annotation_belongs_to_its_work_and_detaches_while_it_is_deleted() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("rain").unwrap();
        let ann = v.annotate("Collected", 18, from, from + 4, "A note.", 12_000).unwrap();
        let op = Op::AnnotationComment { annotation: ann.clone(), quote: "A note.".into(), sender: "author".into(), body: "Cut it?".into(), sender_name: None };
        let state = v.edit("Collected", vec![op, Op::Highlights], 13_000).unwrap();
        let comment = state.highlights.unwrap().remove(0);
        assert_eq!((comment.on_annotation.as_deref(), comment.on_work, comment.annotation_gone), (Some(ann.as_str()), false, false));
        v.delete_annotation("Collected", &ann, 14_000).unwrap();
        let state = v.edit("Collected", vec![Op::Highlights], 15_000).unwrap();
        assert!(state.highlights.unwrap()[0].annotation_gone, "detached while the Annotation is deleted");
        // A Comment on an Annotation that isn't there is refused.
        let gone = Op::AnnotationComment { annotation: ann.clone(), quote: String::new(), sender: "author".into(), body: "?".into(), sender_name: None };
        assert!(v.edit("Collected", vec![gone], 16_000).is_err());
    }

    #[test]
    fn a_milestone_prints_exactly_the_annotations_it_had() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let from = RAIN.find("rain").unwrap();
        let ann = v.annotate("Collected", 18, from, from + 4, "Before.", 12_000).unwrap();
        v.make_milestone("Collected", "Sent", 13_000).unwrap();
        let sent = v.milestones("Collected", 13_100).unwrap()[0].id.clone();
        v.set_annotation_body("Collected", &ann, "After.", 14_000).unwrap();
        let went = RAIN.find("went").unwrap();
        v.annotate("Collected", 18, went, went + 4, "New.", 14_100).unwrap();
        let (then, header) = v.typeset_input_at("Collected", &sent, None, 15_000).unwrap();
        assert!(then.text().contains("#footnote[Before.]") && !then.text().contains("After.") && !then.text().contains("New."), "{}", then.text());
        compiles(&header, then);
        // The Text file prints them too, and still compiles on its own.
        v.close_work("Collected", 16_000);
        let file = std::fs::read_to_string(dir.path().join("Collected.typ")).unwrap();
        assert!(file.contains("rain#footnote[After.]") && file.contains("went#footnote[New.]"), "{file}");
        let mut t = crate::typeset::Typesetter::new(false);
        assert!(t.compile("file", Path::new("none"), &Default::default(), wrtier::typst_body::TypstBody::plain(&file)).errors.is_empty());
    }

    /// The text each Word comment in a `.docx` covers, by its comment's text.
    fn commented(docx: &[u8]) -> Vec<(String, String)> {
        let mut zip = zip::ZipArchive::new(std::io::Cursor::new(docx)).unwrap();
        let mut read = |name: &str| {
            let mut xml = String::new();
            std::io::Read::read_to_string(&mut zip.by_name(name).unwrap(), &mut xml).unwrap();
            xml
        };
        let (document, comments) = (read("word/document.xml"), read("word/comments.xml"));
        let (document, comments) = (roxmltree::Document::parse(&document).unwrap(), roxmltree::Document::parse(&comments).unwrap());
        let w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
        comments.descendants().filter(|n| n.has_tag_name("comment")).map(|c| {
            let id = c.attribute((w, "id")).unwrap();
            let body: String = c.descendants().filter(|n| n.has_tag_name("t")).filter_map(|n| n.text()).collect();
            let mut inside = false;
            let mut text = String::new();
            for n in document.descendants() {
                let this = n.attribute((w, "id")) == Some(id);
                if n.has_tag_name("commentRangeStart") && this {
                    inside = true;
                } else if n.has_tag_name("commentRangeEnd") && this {
                    break;
                } else if inside && n.has_tag_name("t") {
                    text.push_str(n.text().unwrap_or(""));
                }
            }
            (body, text)
        }).collect()
    }

    #[test]
    fn a_docx_report_says_which_lines_hold_what_it_cant_carry() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        // An equation in the included Work; one and a drawn line after the Inclusion.
        v.open_work("Rain", 12_000).unwrap();
        let end = RAIN.find("stopped.").unwrap() + "stopped.".len();
        v.edit("Rain", vec![typing(end, " Then $x$.")], 12_100).unwrap();
        v.open_work("Collected", 12_200).unwrap();
        v.edit("Collected", vec![typing(19, "\n\nAfter it, $y$.\n\n#line(length: 1cm)")], 12_300).unwrap();
        v.tick(20_000);
        let input = v.export_input("Collected", Export::default(), 21_000).unwrap();
        let (header, options) = crate::docx::prepare(&input, "Collected", false, false);
        let made = crate::typeset::Typesetter::new(false).export_docx(Path::new("none"), &header, input.body.clone(), &options).unwrap();
        let report: Vec<String> = crate::docx::report(&made.docx.report, &made.lines, &input.made, false).into_iter().map(|l| l.text).collect();
        assert!(report.contains(&"Equations on lines 3 (in included text) and 5 are kept as plain text, without their layout.".to_string()), "{report:?}");
        assert!(report.contains(&"A drawn line or shape on line 7 is left out.".to_string()), "lines after the Inclusion count as the Work's own: {report:?}");
    }

    #[test]
    fn a_docx_carries_the_comments_on_its_own_and_its_included_text() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        // In the Collection: one on its own text, with a Reply; one on the whole Work; a resolved one.
        v.open_work("Collected", 12_000).unwrap();
        let comment = |from: usize, to: usize, body: &str| Op::Comment { from, to, sender: "author".into(), body: body.into(), sender_name: None };
        v.edit("Collected", vec![comment(3, 15, "Shorter?"), comment(0, 2, "Done.")], 12_100).unwrap();
        v.edit("Collected", vec![Op::WorkComment { sender: "author".into(), body: "Whole thing.".into(), sender_name: None }], 12_200).unwrap();
        let highlights = v.works["Collected"].highlights();
        let id = |body: &str| highlights.iter().find(|m| m.body == body).unwrap().id.clone();
        v.edit("Collected", vec![Op::Reply { comment: id("Shorter?"), sender: "author".into(), body: "No.".into(), sender_name: None }], 12_300).unwrap();
        v.edit("Collected", vec![Op::Resolve { id: id("Done."), resolved: true }], 12_400).unwrap();
        // In "Rain", which it includes, after a Chapter heading of its own.
        v.open_work("Rain", 13_000).unwrap();
        let went = RAIN.find("went home").unwrap();
        v.edit("Rain", vec![comment(went, went + 9, "Where?")], 13_100).unwrap();
        v.tick(20_000);

        let input = v.export_input("Collected", Export { comments: true, ..Export::default() }, 21_000).unwrap();
        let mut found: Vec<(String, String)> = input.comments.iter()
            .map(|(m, ranges)| (m.body.clone(), ranges.iter().map(|r| input.body.text()[r.clone()].to_string()).collect()))
            .collect();
        found.sort();
        assert_eq!(found, [
            ("Shorter?".to_string(), "introduction".to_string()),
            ("Where?".to_string(), "went home".to_string()),
            ("Whole thing.".to_string(), String::new()),
        ], "in the body as compiled; the resolved one isn't");

        let header = crate::docx::with_probe(&input.header);
        let options = typst_docx::Options {
            targets: crate::docx::targets(&input.header.elements, &input.made),
            comments: crate::docx::comments(input.comments.clone(), header.text.len()),
            ..typst_docx::Options::default()
        };
        let made = crate::typeset::Typesetter::new(false).export_docx(Path::new("none"), &header, input.body, &options).unwrap().docx;
        assert!(!made.report.iter().any(|n| matches!(n.what, typst_docx::What::CommentNotPlaced { .. })), "{:?}", made.report);
        let mut placed = commented(&made.bytes);
        placed.sort();
        assert_eq!(placed, [
            ("No.".to_string(), "introduction".to_string()),
            ("Shorter?".to_string(), "introduction".to_string()),
            ("Where?".to_string(), "went home".to_string()),
            ("Whole thing.".to_string(), String::new()),
        ]);
        // Without being asked, or from a Milestone, none.
        assert!(v.export_input("Collected", Export::default(), 22_000).unwrap().comments.is_empty());
    }

    /// Each Comment's text, and the text of the body it lands on in an Export, sorted.
    fn comments_in_export(input: &crate::vault::ExportInput) -> Vec<(String, Vec<String>)> {
        let mut found: Vec<(String, Vec<String>)> = input.comments.iter()
            .map(|(m, ranges)| (m.body.clone(), ranges.iter().map(|r| input.body.text()[r.clone()].to_string()).collect()))
            .collect();
        found.sort();
        found
    }

    #[test]
    fn an_export_with_comments_writes_the_works_text_once() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let comment = |from: usize, to: usize| Op::Comment { from, to, sender: "author".into(), body: "Hm.".into(), sender_name: None };
        v.edit("Collected", vec![comment(3, 15)], 12_000).unwrap();
        v.open_work("Rain", 13_000).unwrap();
        v.edit("Rain", vec![comment(7, 15)], 13_100).unwrap();
        v.tick(20_000);
        let mut built = |comments: bool, now_ms: u64| {
            let before = wrtier::typst_body::built();
            let input = v.export_input("Collected", Export { comments, ..Export::default() }, now_ms).unwrap();
            (wrtier::typst_body::built() - before, input.comments.len())
        };
        built(false, 21_000); // (the first records the version of "Rain" it shows)
        let (without, _) = built(false, 22_000);
        let (with, comments) = built(true, 23_000);
        assert_eq!(comments, 2);
        assert_eq!(with, without, "Comments are placed in the body the Export typesets, not in one built for them");
    }

    #[test]
    fn a_comment_on_included_text_at_every_line_ending_lands_on_its_words_not_on_what_is_written_after_them() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = open(dir.path());
        // "Verse" is new, so its Paragraphs end at every line ending: one line ending is
        // written twice, another as a Gap.
        let verse = "The rain had stopped.\nShe went home.\n\nThe end.";
        v.create_work("Verse", 1000).unwrap();
        v.edit("Verse", vec![typing(0, verse)], 1100).unwrap();
        let comment = |text: &str, body: &str| {
            let from = verse.find(text).unwrap();
            Op::Comment { from, to: from + text.len(), sender: "author".into(), body: body.into(), sender_name: None }
        };
        v.edit("Verse", vec![comment("rain had", "Under its Footnote."), comment("stopped.\n", "Twice."), comment("home.\n", "A Gap.")], 1200).unwrap();
        v.close_work("Verse", 1300);
        // (At every line ending too: a Work at blank lines doesn't define the Gap its
        // Inclusion's text calls.)
        v.create_work("Book", 2000).unwrap();
        v.edit("Book", vec![typing(0, "Book.\n\n")], 2100).unwrap();
        v.tick(10_000);
        include(&mut v, "Book", 7, "Verse", None, 11_000);
        let from = verse.find("rain had").unwrap();
        v.annotate("Book", 7, from, from + 8, "Truant.", 12_000).unwrap();
        v.tick(20_000);

        let input = v.export_input("Book", Export { comments: true, ..Export::default() }, 21_000).unwrap();
        assert!(input.body.text().contains("The rain had#footnote[Truant.] stopped.\n\nShe went home.\n\n#wrtier-gap()"), "{}", input.body.text());
        assert_eq!(comments_in_export(&input), [
            ("A Gap.".to_string(), vec!["home.\n".to_string()]),
            ("Twice.".to_string(), vec!["stopped.\n".to_string()]),
            ("Under its Footnote.".to_string(), vec!["rain had".to_string()]),
        ]);
        let (header, options) = crate::docx::prepare(&input, "Book", false, false);
        let made = crate::typeset::Typesetter::new(false).export_docx(Path::new("none"), &header, input.body, &options).unwrap().docx;
        assert!(!made.report.iter().any(|n| matches!(n.what, typst_docx::What::CommentNotPlaced { .. })), "{:?}", made.report);
    }

    #[test]
    fn a_comment_on_included_text_around_an_inclusion_of_its_own_lands_on_its_words() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.close_work("Collected", 11_500);
        // "Story" includes Rain's second Chapter on a line of its own, and "Book" includes "Story".
        v.create_work("Story", 12_000).unwrap();
        v.set_preamble("Story", &Preamble::default(), 12_050).unwrap();
        v.edit("Story", vec![typing(0, "Before it.\n\n\nAfter it.")], 12_100).unwrap();
        v.tick(20_000);
        include(&mut v, "Story", 12, "Rain", Some(RAIN.find("= Two").unwrap()), 21_000);
        let comment = |from: usize, to: usize, body: &str| Op::Comment { from, to, sender: "author".into(), body: body.into(), sender_name: None };
        // "Before it.\n\n￼\nAfter it."
        v.edit("Story", vec![comment(0, 6, "Before."), comment(14, 19, "After."), comment(7, 16, "Across.")], 22_000).unwrap();
        v.tick(30_000);
        v.close_work("Story", 31_000);
        v.create_work("Book", 32_000).unwrap();
        v.set_preamble("Book", &Preamble::default(), 32_050).unwrap();
        v.edit("Book", vec![typing(0, "Book.\n\n")], 32_100).unwrap();
        v.tick(40_000);
        include(&mut v, "Book", 7, "Story", None, 41_000);
        v.tick(50_000);

        let input = v.export_input("Book", Export { comments: true, ..Export::default() }, 51_000).unwrap();
        assert!(input.body.text().contains("She went home."), "{}", input.body.text());
        assert_eq!(comments_in_export(&input), [
            ("Across.".to_string(), vec!["it.\n\n".to_string(), "\nAf".to_string()]),
            ("After.".to_string(), vec!["After".to_string()]),
            ("Before.".to_string(), vec!["Before".to_string()]),
        ], "{}", input.body.text());
    }

    #[test]
    fn a_docx_report_names_the_lines_of_a_work_and_its_inclusion_both_at_every_line_ending() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = open(dir.path());
        // Both new, so both end their Paragraphs at every line ending, and each has a Gap.
        v.create_work("Verse", 1000).unwrap();
        v.edit("Verse", vec![typing(0, "One.\nTwo $x$.\n\nThree $w$.")], 1100).unwrap();
        v.close_work("Verse", 1200);
        v.create_work("Book", 2000).unwrap();
        v.edit("Book", vec![typing(0, "Book.\nIt $y$.\n\n\nAfter.\n\nLast $z$.\n#line(length: 1cm)")], 2100).unwrap();
        v.tick(10_000);
        include(&mut v, "Book", 15, "Verse", None, 11_000); // line 4
        v.tick(20_000);
        let input = v.export_input("Book", Export::default(), 21_000).unwrap();
        let (header, options) = crate::docx::prepare(&input, "Book", false, false);
        let made = crate::typeset::Typesetter::new(false).export_docx(Path::new("none"), &header, input.body, &options).unwrap();
        let line = |line: usize, included: bool| Some(crate::typeset::TextLine { line, included });
        assert_eq!(made.lines, [None, line(2, false), line(4, true), line(4, true), line(7, false), line(8, false)]);
    }

    #[test]
    fn a_comment_on_included_text_stops_at_the_included_works_own_text() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        let two = RAIN.find("= Two").unwrap();
        include(&mut v, "Collected", 0, "Rain", Some(two), 12_000);
        // Only the Chapter is shown: positions are in what's shown, not in the whole story.
        let shown = &v.inclusions("Collected").unwrap()[0];
        let at = shown.text.find("went").unwrap();
        v.comment_on_inclusion("Collected", 0, at, at + 4, "author", "Here.", 13_000).unwrap();
        let (_, rain) = storage::load(&dir.path().join("Rain.db"), crate::vault::tests_support::ME).unwrap();
        assert_eq!(rain.comments()[0].quote, "went");
        // Nothing selected, or past the end: refused.
        assert!(v.comment_on_inclusion("Collected", 0, at, at, "author", "x", 13_100).is_err());
        assert!(v.comment_on_inclusion("Collected", 0, at, 999, "author", "x", 13_200).is_err());
    }

    #[test]
    fn a_chapter_split_in_its_own_work_shows_a_note_until_it_is_settled() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        include(&mut v, "Collected", 0, "Rain", Some(0), 12_000); // Chapter One
        assert_eq!(v.inclusions("Collected").unwrap()[0].split, None);
        // In "Rain", Chapter One is split: a new heading in the middle of it.
        v.open_work("Rain", 13_000).unwrap();
        let rain_at = RAIN.find("The rain").unwrap();
        v.edit("Rain", vec![typing(rain_at, "= Interlude\n\n")], 13_100).unwrap();
        v.tick(20_000);
        let view = &v.inclusions("Collected").unwrap()[0];
        assert_eq!(view.text, "= One\n\n", "only the part before the new heading is included now");
        assert_eq!(view.split, Some(SplitNote { title: "Interlude".into(), at: rain_at }));
        // The Page preview at recorded versions, the Text file and Exports never show it.
        assert!(v.shown_in("Collected", true).unwrap().iter().all(|s| s.split.is_none()));
        // Settled (included too, or dismissed): it goes, and stays gone.
        v.settle_split("Collected", 0, 21_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].split, None);
        // Joining Chapters back (deleting the new heading) brings no note either.
        v.edit("Rain", vec![Op::Delete { from: rain_at, to: rain_at + 13, origin: Origin::Input }], 22_000).unwrap();
        v.tick(30_000);
        assert_eq!(v.inclusions("Collected").unwrap()[0].split, None);
    }

    #[test]
    fn an_inclusion_gets_styles_of_its_own_recorded_in_the_including_work() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.set_inclusion_styles("Collected", 18, &["Book text".into()], 12_000).unwrap();
        assert_eq!(v.inclusions("Collected").unwrap()[0].styles, vec!["Book text".to_string()]);
        // Applied inside the Inclusion, in its block (scoped to it there).
        let (body, header) = v.typeset_input("Collected", None, 12_100).unwrap();
        let block = &body.text()[body.text().find("// ---- Included by wrtier").unwrap()..];
        assert!(block.contains("first-line-indent: 1.2em"), "{block}");
        compiles(&header, body);
        // Its content is recorded in "Collected" at once, so the Text file and Milestones have it.
        let work = &v.works["Collected"];
        assert!(work.doc.field("style/Book text", "content").is_some_and(|c| c.contains("first-line-indent")));
        v.close_work("Collected", 13_000);
        let file = std::fs::read_to_string(dir.path().join("Collected.typ")).unwrap();
        let block = &file[file.find("// ---- Included by wrtier").unwrap()..];
        assert!(block.contains("first-line-indent: 1.2em"));
        // Taken off again.
        v.open_work("Collected", 14_000).unwrap();
        v.set_inclusion_styles("Collected", 18, &[], 14_100).unwrap();
        assert!(v.inclusions("Collected").unwrap()[0].styles.is_empty());
        assert!(v.set_inclusion_styles("Collected", 0, &["Book text".into()], 14_200).is_err(), "no Inclusion there");
    }

    #[test]
    fn an_export_from_a_milestone_is_the_book_as_it_was_sent() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.make_milestone("Collected", "Sent", 12_000).unwrap();
        let sent = v.milestones("Collected", 12_100).unwrap().remove(0);
        v.open_work("Rain", 13_000).unwrap();
        v.edit("Rain", vec![typing(RAIN.len(), " Changed later.")], 13_100).unwrap();
        v.tick(20_000);
        let then = v.export_input_at("Collected", &sent.id, Export::default(), 21_000).unwrap();
        assert!(then.body.text().contains("She went home.") && !then.body.text().contains("Changed later."));
        assert_eq!(then.date_ms, sent.time_ms, "dated when the Milestone was named");
        // The same input, so the same PDF, on every Device and every day.
        let again = v.export_input_at("Collected", &sent.id, Export::default(), 99_000).unwrap();
        assert_eq!((then.body.text(), then.header.text.clone()), (again.body.text(), again.header.text));
        let mut t = crate::typeset::Typesetter::new(false);
        t.export_pdf(Path::new("none"), &then.header, then.body, then.date_ms, &then.ident).expect("it typesets");
        // An Export of now has the later text.
        assert!(v.export_input("Collected", Export::default(), 22_000).unwrap().body.text().contains("Changed later."));
    }

    /// The pages' text without spaces (lines break and justify differently from font to font).
    fn squeezed(pages: &[String]) -> Vec<String> {
        pages.iter().map(|p| p.split_whitespace().collect()).collect()
    }

    #[test]
    fn a_whole_included_work_starts_on_a_page_of_its_own_under_its_title_and_author() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = open(dir.path());
        v.create_work("Rain", 1000).unwrap();
        let p = Preamble { looks: vec!["Paperback".into()], title: "Rain at Night".into(), author: "Ana Lind".into(), ..Preamble::default() };
        v.set_preamble("Rain", &p, 1100).unwrap();
        v.edit("Rain", vec![typing(0, RAIN)], 1200).unwrap();
        v.close_work("Rain", 1300);
        v.create_work("Collected", 2000).unwrap();
        v.edit("Collected", vec![typing(0, "My introduction.\n\n")], 2100).unwrap();
        v.tick(10_000);
        include(&mut v, "Collected", 18, "Rain", None, 11_000);
        // The default Paperback Look has "Inclusion titles", last.
        let (body, header) = v.typeset_input("Collected", None, 12_000).unwrap();
        assert!(body.text().contains("<inclusion-title>") && body.text().contains("#metadata(\"Ana Lind\")<inclusion-author>"), "{}", body.text());
        let mut t = crate::typeset::Typesetter::new(false);
        let c = t.compile("c", Path::new("none"), &header, body);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let pages = squeezed(&t.page_texts("c"));
        let title = pages.iter().position(|p| p.contains("RainatNight")).expect("the title is on a page");
        assert!(pages[0].contains("Myintroduction.") && title > 0, "after a page break: {pages:?}");
        assert!(pages[title].contains("AnaLind"), "with its author's name: {pages:?}");
        assert_eq!(pages.iter().map(|p| p.matches("RainatNight").count()).sum::<usize>(), 1, "shown once, not also as a Chapter: {pages:?}");
        // By the same author as the Collection: no author line.
        let mut mine = v.preamble("Collected", 13_000).unwrap();
        mine.author = "Ana Lind".into();
        v.set_preamble("Collected", &mine, 13_100).unwrap();
        let (body, _) = v.typeset_input("Collected", None, 13_200).unwrap();
        assert!(body.text().contains("<inclusion-title>") && !body.text().contains("<inclusion-author>"), "{}", body.text());
    }

    #[test]
    fn a_collection_is_made_of_the_works_given_in_their_order() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.create_work("Sun", 12_000).unwrap();
        v.edit("Sun", vec![typing(0, "It was sunny.")], 12_100).unwrap();
        v.close_work("Sun", 12_200);
        let made = v.create_collection("Short stories/Both", &["Sun".into(), "Rain".into()], 13_000).unwrap();
        assert_eq!((made.id.as_str(), made.text.clone()), ("Short stories/Both", format!("{INCLUSION}\n\n{INCLUSION}")));
        let views = v.inclusions("Short stories/Both").unwrap();
        let shown: Vec<(&str, &str)> = views.iter().map(|v| (v.label.as_str(), v.text.as_str())).collect();
        assert_eq!(shown, vec![("Sun", "It was sunny."), ("Rain", RAIN)]);
        // One that can't be included (gone meanwhile): nothing is made, and no empty file left.
        assert!(v.create_collection("Gone", &["Rain".into(), "Nowhere".into()], 14_000).is_err());
        assert!(!dir.path().join("Gone.db").exists() && !dir.path().join("Nowhere.db").exists());
    }

    #[test]
    fn two_works_with_one_id_are_a_sync_problem_until_one_goes() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        assert!(v.list(12_000).problems.is_empty());
        // "Rain" copied by hand: both claim to be the same Work.
        std::fs::create_dir_all(dir.path().join("Old")).unwrap();
        std::fs::copy(dir.path().join("Rain.db"), dir.path().join("Old/Rain copy.db")).unwrap();
        let problems = v.list(13_000).problems;
        assert_eq!(problems.len(), 1, "{problems:?}");
        assert_eq!(problems[0].path, "Old/Rain copy");
        assert!(problems[0].reason.starts_with("Two Works claim to be Rain (Rain, Old/Rain copy)"), "{}", problems[0].reason);
        assert!(problems[0].reason.contains("trash"));
        // The Inclusion can't tell which is meant either.
        assert!(v.inclusions("Collected").unwrap()[0].missing.as_deref().is_some_and(|m| m.starts_with("Two Works claim to be")));
        // One goes to the trash: no problem, and the Inclusion shows the one left.
        v.trash_work("Old/Rain copy", 14_000).unwrap();
        assert!(v.list(14_100).problems.is_empty());
        assert!(v.inclusions("Collected").unwrap()[0].missing.is_none());
    }

    #[test]
    fn places_in_the_preview_map_around_inclusions() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.edit("Collected", vec![typing(19, "\nAfterword.")], 12_000).unwrap();
        let (body, header) = v.typeset_input("Collected", None, 12_100).unwrap();
        let mut t = crate::typeset::Typesetter::new(false);
        let c = t.compile("c", Path::new("none"), &header, body);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        // "Afterword." is after the Inclusion: its place on the pages and back gives the same spot.
        let at = "My introduction.\n\n\u{FFFC}\nAfter".encode_utf16().count();
        let spot = t.locate("c", at).expect("on the pages");
        assert_eq!(spot.page + 1, c.pages.len(), "on the last page, after the story");
    }

    #[test]
    fn a_chapter_runs_to_the_next_chapter_or_part() {
        let text = chars("Preface.\n= One\nFirst.\n== Inside\nStill one.\n= Two\nSecond.\n#part[Book II]\n= Three\nEnd.");
        let one = text.iter().collect::<String>().find("= One").unwrap();
        let (from, to) = chapter_range(&text, one).unwrap();
        assert_eq!(text[from..to].iter().collect::<String>(), "= One\nFirst.\n== Inside\nStill one.\n");
        let two = text.iter().collect::<String>().find("= Two").unwrap();
        let (from, to) = chapter_range(&text, two).unwrap();
        assert_eq!(text[from..to].iter().collect::<String>(), "= Two\nSecond.\n");
        let three = text.iter().collect::<String>().find("= Three").unwrap();
        assert_eq!(chapter_range(&text, three).unwrap().1, text.len());
        assert_eq!(chapter_range(&text, 0), None, "no heading at the start");
        assert_eq!(chapter_range(&text, one + 1), None, "not at a line's start");
    }

    #[test]
    fn an_inclusion_typed_before_another_leaves_it_where_it_is() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = collected(dir.path());
        v.create_work("Sun", 12_000).unwrap();
        v.edit("Sun", vec![typing(0, "It was sunny.")], 12_100).unwrap();
        v.close_work("Sun", 12_200);
        // An Inclusion's character typed (pasted with other text, say) before the one there:
        // only in the open burst, so it includes nothing yet.
        v.edit("Collected", vec![typing(0, &format!("{INCLUSION}\n"))], 13_000).unwrap();
        assert!(v.works["Collected"].doc.burst().is_some());
        let (body, header) = v.typeset_input("Collected", None, 13_100).unwrap();
        let (intro, block) = (body.text().find("My introduction.").unwrap(), body.text().find("// ---- Included by wrtier").unwrap());
        assert!(body.text()[..intro].trim().is_empty() && intro < block, "nothing is written for it: {}", body.text());
        let rain_at = format!("{INCLUSION}\nMy introduction.\n\n").encode_utf16().count();
        assert!(body.text()[body.to_body(rain_at)..].contains("The rain had stopped."));
        let mut t = crate::typeset::Typesetter::new(false);
        let c = t.compile("c", Path::new("none"), &header, body);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let pages = squeezed(&t.page_texts("c"));
        assert!(pages[0].starts_with("Myintroduction."), "nothing is shown before the introduction: {pages:?}");
        assert!(pages.iter().skip(1).any(|p| p.contains("Therainhadstopped.")), "the story is after it: {pages:?}");
        // The editor shows the story on its own character, and nothing on the new one.
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views.iter().map(|view| (view.at, view.label.as_str())).collect::<Vec<_>>(), vec![(rain_at, "Rain")]);
        // Once it says what it includes, it shows that, and the story is still the story.
        v.edit("Collected", vec![Op::Include { at: 0, work: "Sun".into(), chapter: None, target: None }], 14_000).unwrap();
        let views = v.inclusions("Collected").unwrap();
        assert_eq!(views.iter().map(|view| (view.at, view.label.as_str())).collect::<Vec<_>>(), vec![(0, "Sun"), (rain_at, "Rain")]);
    }
}
