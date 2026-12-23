//! Typesetting a Work with Typst, for the Page preview: its pages, its errors and warnings,
//! and the fonts it used.
//!
//! Each open Work keeps one Typst `World` alive between compiles and only swaps its text, which
//! is what makes recompiles incremental (Phase 0b). Only one compile runs at a time: the caller
//! holds the `Typesetter`'s lock for the whole compile. Compiling reads the text and never
//! writes to the History.

use std::collections::{HashMap, HashSet};
use std::num::NonZeroUsize;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use serde::Serialize;
use typst::diag::{FileError, FileResult, Severity, SourceDiagnostic};
use typst::foundations::{Bytes, Datetime, Duration};
use typst::introspection::PagedPosition;
use typst::layout::{Abs, Frame, FrameItem, Point};
use typst::syntax::{FileId, LinkedNode, RootedPath, Side, Source, Span, SyntaxKind, VirtualPath, VirtualRoot};
use typst::text::{Font, FontBook, FontInfo};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt, World, WorldExt};
use typst_kit::fonts::{FontPath, FontStore};
use crate::preamble::Header;
use wrtier::typst_body::{Inside, Place, TypstBody};
use typst_layout::PagedDocument;

/// A font found on this Device: where it is and what it is, without its data.
#[derive(Clone)]
struct DeviceFont {
    path: PathBuf,
    index: u32,
    info: FontInfo,
}

/// The Device's own fonts, found once per run: scanning them reads every font file.
fn device_fonts() -> &'static [DeviceFont] {
    static FOUND: OnceLock<Vec<DeviceFont>> = OnceLock::new();
    FOUND.get_or_init(|| {
        typst_kit::fonts::system()
            .map(|(path, info)| DeviceFont { path: path.path, index: path.index, info })
            .collect()
    })
}

/// Finds the Device's fonts in the background (about half a second), so the first Page
/// preview doesn't wait for it.
pub fn warm_up() {
    std::thread::spawn(|| {
        device_fonts();
    });
}

/// Every font a compile can use, in the order the rule gives: the Vault's `fonts/` folder, then
/// the fonts bundled in the app (the default), then the Device's own. A Device font is only
/// used for a family neither the Vault nor the app has, so the Vault and the bundled fonts
/// always look the same everywhere, and a Device font is known by its family alone.
pub struct Fonts {
    store: FontStore,
    /// The families (lowercase) that only this Device has: using one is flagged.
    device_only: HashSet<String>,
    /// What the Vault's `fonts/` folder held when these were loaded.
    vault_stamp: Vec<(String, u64)>,
}

/// The files in a fonts folder, with their sizes: if it changes, the fonts are loaded again.
fn folder_stamp(dir: &Path) -> Vec<(String, u64)> {
    let mut found = Vec::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                stack.push(path);
            } else {
                found.push((path.display().to_string(), meta.len()));
            }
        }
    }
    found.sort();
    found
}

impl Fonts {
    /// `device`: also use the Device's own fonts (tests leave them out, to be the same everywhere).
    fn load(vault_fonts: &Path, device: bool) -> Fonts {
        let mut store = FontStore::new();
        let mut known = HashSet::new();
        let mut add = |store: &mut FontStore, entries: Vec<(FontPath, FontInfo)>| {
            for (path, info) in entries {
                known.insert(info.family.to_lowercase());
                store.push((path, info));
            }
        };
        if vault_fonts.is_dir() {
            add(&mut store, typst_kit::fonts::scan(vault_fonts).collect());
        }
        for (font, info) in typst_kit::fonts::embedded() {
            known.insert(info.family.to_lowercase());
            store.push((font, info));
        }
        let mut device_only = HashSet::new();
        if device {
            for font in device_fonts() {
                let family = font.info.family.to_lowercase();
                if known.contains(&family) {
                    continue;
                }
                device_only.insert(family);
                store.push((FontPath { path: font.path.clone(), index: font.index }, font.info.clone()));
            }
        }
        Fonts { store, device_only, vault_stamp: folder_stamp(vault_fonts) }
    }

    /// Did this font come from this Device? (Vault and bundled fonts are the same everywhere.)
    fn from_device(&self, font: &Font) -> bool {
        self.device_only.contains(&font.info().family.to_lowercase())
    }
}

/// One Work, as Typst sees it: a single in-memory main file, the fonts, and its Images'
/// pictures (ADR 0021).
struct WorkWorld {
    library: LazyHash<Library>,
    fonts: Arc<Fonts>,
    main: Source,
    images: crate::images::Files,
}

impl World for WorkWorld {
    fn library(&self) -> &LazyHash<Library> {
        &self.library
    }
    fn book(&self) -> &LazyHash<FontBook> {
        self.fonts.store.book()
    }
    fn main(&self) -> FileId {
        self.main.id()
    }
    fn source(&self, id: FileId) -> FileResult<Source> {
        if id == self.main.id() { Ok(self.main.clone()) } else { Err(FileError::AccessDenied) }
    }
    /// A picture, by the path the text names it by. A picture name no Image has gets a
    /// placeholder, so the Work still typesets (and a warning says so); anything else, such as
    /// `read("notes.txt")`, is refused: a Work is its text.
    fn file(&self, id: FileId) -> FileResult<Bytes> {
        let path = id.get();
        if !matches!(path.root(), VirtualRoot::Project) {
            return Err(FileError::AccessDenied);
        }
        let name = path.vpath().get_without_slash();
        match self.images.get(name) {
            Some(file) => Ok(file.bytes.clone()),
            None if crate::images::Kind::of_name(name).is_some() => Ok(crate::images::placeholder(name)),
            None => Err(FileError::AccessDenied),
        }
    }
    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.store.font(index)
    }
    fn today(&self, _offset: Option<Duration>) -> Option<Datetime> {
        None // a Work renders the same whatever day it is
    }
}

impl typst_ide::IdeWorld for WorkWorld {
    fn upcast(&self) -> &dyn World {
        self
    }

    /// The Work's own Images, so `image("` completes their names.
    fn files(&self) -> Vec<FileId> {
        self.images.own()
            .filter_map(|f| VirtualPath::new(&f.name).ok())
            .map(|path| FileId::new(RootedPath::new(VirtualRoot::Project, path)))
            .collect()
    }
}

/// A `.docx` Export's file and report, and where in the Work's text each of the report's notes
/// is, when it says and that's in the text (not in the Preamble).
pub struct Converted {
    pub docx: typst_docx::Docx,
    pub lines: Vec<Option<TextLine>>,
}

/// A line of a Work's text (from 1); in included text, the Inclusion's line.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct TextLine {
    pub line: usize,
    pub included: bool,
}

/// One open Work's preview: its World, and the last pages that compiled.
struct Preview {
    world: WorkWorld,
    last_good: Option<PagedDocument>,
    /// The Preamble put before the Work's text: the body starts at its length.
    header: Header,
    /// The Work's text as compiled, after the header: every place is mapped through it.
    body: TypstBody,
}

impl Preview {
    /// Where the text names a picture no Image has, or one whose picture was deleted and is
    /// stood in for (ADR 0021): warnings, never errors, as the Work still typesets.
    fn image_problems(&self, header: &Header) -> Vec<Problem> {
        let source = self.world.main.text();
        let start = header.text.len();
        let mut found = Vec::new();
        for range in wrtier::images::named_in(&source[start..]) {
            let name = &source[start..][range.clone()];
            let (byte, end) = (start + range.start, start + range.end);
            let (shown, whose) = match name.strip_prefix(crate::images::INCLUDED) {
                Some(rest) => (rest.split_once('/').map_or(rest, |(_, n)| n), "the included Work"),
                None => (name, "this Work"),
            };
            let file = self.world.images.get(name);
            let absent = self.world.images.absent(name).map(|absent| {
                let why = match &absent.too_large {
                    Some(reason) => format!("The picture \"{shown}\" is too large to sync ({reason}). It's on {}.", absent.device),
                    None => format!("The picture \"{shown}\" hasn't arrived from {} yet.", absent.device),
                };
                format!("{why} {} stands in for it.", if file.is_some() { "The one on hand" } else { "A grey box" })
            });
            let message = match file {
                _ if absent.is_some() => absent.unwrap_or_default(),
                None if crate::images::Kind::of_name(name).is_none() => format!(
                    "\"{shown}\" isn't an Image's name: an Image's name ends in .png, .jpg, .gif, .webp, .svg or .pdf."),
                None => format!("No Image called \"{shown}\" in {whose}: a grey box stands in for it."),
                Some(file) if file.stand_in => format!(
                    "The picture \"{shown}\" had here was deleted from its Past pictures: it shows the one on hand instead."),
                Some(_) => continue,
            };
            found.push(self.problem(message, Vec::new(), byte, end));
        }
        found
    }

    /// A problem from `byte` to `end` in the compiled source, with where that is in the Work's
    /// text (in an Inclusion's block, its character, and that it's in included text).
    fn problem(&self, message: String, hints: Vec<String>, byte: usize, end: usize) -> Problem {
        let place = self.locate_text(byte);
        Problem {
            message, hints,
            from: place.as_ref().map(|p| p.at),
            to: self.to_text(end),
            line: place.as_ref().map(|p| p.line),
            included: place.is_some_and(|p| p.inside.is_some()),
        }
    }

    /// A place in the Work's text (UTF-16), as a byte offset in the compiled source.
    fn to_source(&self, at: usize) -> Option<usize> {
        Some(self.header.text.len() + self.body.to_body(at))
    }

    /// A byte offset in the compiled source, as a place in the Work's text; None if it's in the
    /// Preamble.
    fn locate_text(&self, byte: usize) -> Option<Place> {
        Some(self.body.to_text(byte.checked_sub(self.header.text.len())?))
    }

    /// A byte offset in the compiled source, as a place in the Work's text (UTF-16); None if
    /// it's in the Preamble. A place inside an Inclusion is its character.
    fn to_text(&self, byte: usize) -> Option<usize> {
        self.locate_text(byte).map(|p| p.at)
    }
}

/// A page's size in points, so the preview can lay it out before its picture arrives.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct PageSize {
    pub width: f64,
    pub height: f64,
}

/// One page's picture, if it changed since the one the preview has.
#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct PagePicture {
    /// Changes whenever anything on the page does.
    pub hash: String,
    /// The page as SVG; None if it's the same as the one the preview already has.
    pub svg: Option<String>,
}

/// An error or warning, with where it is in the Work's text (UTF-16, as the editor counts).
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub message: String,
    pub hints: Vec<String>,
    pub from: Option<usize>,
    pub to: Option<usize>,
    /// 1-based, for "Line 812: …".
    pub line: Option<usize>,
    /// It's in an Inclusion's block: `from`, `to` and `line` are its character's.
    pub included: bool,
}

/// A spot on the pages: the page (from 0), and points from its top left.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, ts_rs::TS)]
pub struct Spot {
    pub page: usize,
    pub x: f64,
    pub y: f64,
}

/// Where a click on the pages leads.
#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum JumpTo {
    /// A place in the Work's text (UTF-16, as the editor counts); in included text, the
    /// Inclusion's character, and where it is in the included Work.
    Text { at: usize, included: Option<IncludedPlace> },
    /// Another spot on the pages, such as where a link inside the Work points.
    Pages { spot: Spot },
}

/// Where a place in included text is in the included Work's own text: UTF-16, and its line there
/// (from 1); `included` when that's in one of its own Inclusions in turn.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct IncludedPlace {
    pub at: usize,
    pub line: usize,
    pub included: Option<Box<IncludedPlace>>,
}

impl IncludedPlace {
    /// Where a byte inside an Inclusion is in its text; None outside one, or in its title,
    /// markers or note.
    fn of(inside: Option<Inside>) -> Option<IncludedPlace> {
        let place = *inside?.place?;
        Some(IncludedPlace { at: place.at, line: place.line, included: IncludedPlace::of(place.inside).map(Box::new) })
    }
}

/// What can go at the cursor (after a `#`), from Typst's own autocompleter.
#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Completions {
    /// Where the text the completions replace starts (UTF-16): just after the `#`.
    pub from: usize,
    pub items: Vec<CompletionItem>,
}

#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct CompletionItem {
    pub label: String,
    /// What picking it types, as a snippet: `${}` marks where the cursor goes.
    pub apply: String,
    pub detail: Option<String>,
    /// "function", "type", "constant", "parameter", "syntax" or "other".
    pub kind: &'static str,
    /// The Work's own (its Story elements, and anything else it defines) or Typst's.
    pub story_element: bool,
}

/// A PDF Export.
#[derive(Debug)]
pub struct ExportedPdf {
    pub bytes: Vec<u8>,
    /// Families that came from this Device, not the Vault: another Device's PDF would differ.
    pub device_fonts: Vec<String>,
    pub pages: usize,
}

/// A time (ms since 1970) as a date and time in UTC, for the PDF's metadata.
fn datetime_utc(ms: u64) -> Datetime {
    let (year, month, day, hour, minute, second) = utc_parts(ms);
    Datetime::from_ymd_hms(year, month, day, hour, minute, second)
        .unwrap_or_else(|| Datetime::from_ymd(1970, 1, 1).expect("a valid date"))
}

/// A time (ms since 1970) as year, month, day, hour, minute and second in UTC.
pub fn utc_parts(ms: u64) -> (i32, u8, u8, u8, u8, u8) {
    let secs = (ms / 1000) as i64;
    let (days, rest) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    // Days since 1970-01-01 to a calendar date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u8;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u8;
    let year = (yoe + era * 400 + i64::from(month <= 2)) as i32;
    (year, month, day, (rest / 3600) as u8, (rest % 3600 / 60) as u8, (rest % 60) as u8)
}

/// What a compile gives the Page preview.
#[derive(Serialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Compiled {
    /// The pages to show: this compile's, or the last ones that compiled if it failed. Their
    /// pictures are asked for one by one, for the pages in view only: hashing every page of a
    /// novel on each compile would cost more than the compile itself.
    pub pages: Vec<PageSize>,
    /// The pages are the last ones that compiled, not this text's.
    pub stale: bool,
    pub errors: Vec<Problem>,
    pub warnings: Vec<Problem>,
    /// Families that came from this Device, not the Vault: other Devices may render differently.
    pub device_fonts: Vec<String>,
    pub ms: u64,
}

/// How much of Typst's cache (comemo's, shared by the whole program) is kept around a compile.
/// `comemo::evict(age)` drops what no compile used in the last `age` evictions: with one after
/// every compile, `Evict(1)` keeps only what the last compile used. The app uses the default,
/// `EvictBeforeSwitch`, which also empties the cache before compiling a different preview; the
/// others are there to be measured (examples/preview_cost.rs).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cache {
    /// `evict(age)` after every compile.
    Evict(usize),
    /// `evict(0)` before a compile of a preview key other than the one compiled last, then
    /// `evict(1)` after every compile.
    EvictBeforeSwitch,
    /// `evict(1)` after every compile but an Export's, so an Export doesn't push the Page
    /// preview's work out.
    EvictNotAfterExport,
    /// Never evicted: the cache only grows.
    Keep,
}

impl Default for Cache {
    fn default() -> Self {
        Cache::EvictBeforeSwitch
    }
}

/// An Export's preview ID: apart from every Work's, and forgotten once the Export is made.
const EXPORT: &str = "\u{0}export";

/// Every open Work's preview, and the fonts they share.
pub struct Typesetter {
    previews: HashMap<String, Preview>,
    cache: Cache,
    /// The preview key compiled last: a compile of another key is a switch.
    last_compiled: Option<String>,
    /// The preview whose laid-out pages are kept: the last one compiled other than an Export's.
    last_preview: Option<String>,
    fonts: Option<Arc<Fonts>>,
    /// The Vault's `fonts/` folder the fonts were loaded from.
    fonts_dir: PathBuf,
    /// Also use the Device's own fonts.
    device_fonts: bool,
}

impl Default for Typesetter {
    fn default() -> Self {
        Typesetter::new(true)
    }
}

/// The preview ID of a Work as it was at a Milestone: `<id>@<milestone>`, apart from the Work's own.
pub fn milestone_key(id: &str, milestone: &str) -> String {
    format!("{id}@{milestone}")
}

/// Is `key` the preview of the Work `id` at one of its Milestones? A Work's name may hold an `@`
/// (`Rain@home` is a Work of its own), but a Milestone's ID is a Change's (`0000002a:17`), and
/// its `:` is in no Work's ID: so `Rain@home`, and `Rain@home`'s Milestones, aren't `Rain`'s.
fn is_milestone_of(key: &str, id: &str) -> bool {
    key.strip_prefix(id).and_then(|rest| rest.strip_prefix('@'))
        .is_some_and(|milestone| milestone.parse::<wrtier::ids::ChangeId>().is_ok())
}

/// Is `key` a Milestone preview's key: `<id>@<milestone>`, whose milestone is a Change's ID?
fn is_milestone(key: &str) -> bool {
    key.rsplit_once('@').is_some_and(|(_, milestone)| milestone.parse::<wrtier::ids::ChangeId>().is_ok())
}

fn main_id() -> FileId {
    FileId::unique(RootedPath::new(VirtualRoot::Project, VirtualPath::new("main.typ").expect("a valid path")))
}

impl Typesetter {
    pub fn new(device_fonts: bool) -> Self {
        Typesetter {
            previews: HashMap::new(), cache: Cache::default(), last_compiled: None, last_preview: None,
            fonts: None, fonts_dir: PathBuf::new(), device_fonts,
        }
    }

    /// Keeps more or less of Typst's cache after each compile than the app does (for measuring).
    pub fn set_cache(&mut self, cache: Cache) {
        self.cache = cache;
    }

    /// The fonts for the Vault whose `fonts/` folder this is, loaded again if the folder changed.
    fn fonts(&mut self, fonts_dir: &Path) -> Arc<Fonts> {
        let current = self.fonts.as_ref()
            .filter(|f| self.fonts_dir == fonts_dir && f.vault_stamp == folder_stamp(fonts_dir));
        if let Some(fonts) = current {
            return fonts.clone();
        }
        let fonts = Arc::new(Fonts::load(fonts_dir, self.device_fonts));
        self.fonts = Some(fonts.clone());
        self.fonts_dir = fonts_dir.to_path_buf();
        for preview in self.previews.values_mut() {
            preview.world.fonts = fonts.clone();
        }
        fonts
    }

    /// A Work's preview, made if it has none yet, with its Preamble and its text as they are now.
    fn preview(&mut self, id: &str, fonts_dir: &Path, header: &Header, body: TypstBody) -> &mut Preview {
        let fonts = self.fonts(fonts_dir);
        let preview = self.previews.entry(id.to_string()).or_insert_with(|| Preview {
            world: WorkWorld {
                library: LazyHash::new(Library::default()),
                fonts,
                main: Source::new(main_id(), String::new()),
                images: crate::images::Files::default(),
            },
            last_good: None,
            header: Header::default(),
            body: TypstBody::plain(""),
        });
        preview.world.main.replace(&format!("{}{}", header.text, body.text()));
        preview.world.images = header.images.clone();
        preview.body = body;
        if preview.header != *header {
            preview.header = header.clone();
        }
        preview
    }

    /// What can go at `at` (UTF-16) in a Work's text as it is now: after a `#`, every Story
    /// element and Typst function in scope there. `explicit`: asked for (Ctrl+Space), not just
    /// typed, so it may also offer completions where nothing was started yet.
    pub fn complete(&mut self, id: &str, fonts_dir: &Path, header: &Header, body: TypstBody, at: usize, explicit: bool) -> Option<Completions> {
        let preview = self.preview(id, fonts_dir, header, body);
        let cursor = preview.to_source(at)?;
        let source = &preview.world.main;
        let found = catch_unwind(AssertUnwindSafe(|| {
            typst_ide::autocomplete(&preview.world, preview.last_good.as_ref(), source, cursor, explicit)
        }));
        let (from, completions) = found.ok()??;
        let typst = preview.world.library.global.scope();
        // The Looks' wrappers and the Gap's function are the app's own, not something to write.
        let completions = completions.into_iter().filter(|c| !c.label.starts_with("wrtier-"));
        let elements = &preview.header.elements;
        // A bracket already after the cursor: picking a function shouldn't type another.
        let bracketed = source.text()[cursor..].starts_with(['(', '[']);
        let items = completions.map(|c| {
            let mut kind = match c.kind {
                typst_ide::CompletionKind::Func => "function",
                typst_ide::CompletionKind::Type => "type",
                typst_ide::CompletionKind::Constant => "constant",
                typst_ide::CompletionKind::Param => "parameter",
                typst_ide::CompletionKind::Syntax => "syntax",
                _ => "other",
            };
            let mut apply = c.apply.map(|a| a.to_string()).unwrap_or_else(|| c.label.to_string());
            let mut detail = c.detail.map(|d| d.to_string());
            // Typst only adds brackets for its own functions; the Story elements are defined in
            // the Preamble, so their template comes from how each is written.
            let form = elements.iter().find(|e| e.name == c.label.as_str());
            if let Some(form) = form {
                kind = "function";
                if !bracketed {
                    apply = if form.body { format!("{}[${{}}]", form.name) } else { format!("{}()", form.name) };
                }
                detail = form.detail.clone().or(detail);
            }
            // The Work's Story elements, and anything else it defines that isn't part of Typst.
            let story_element = form.is_some() || matches!(kind, "function" | "constant") && typst.get(&c.label).is_none();
            CompletionItem { apply, label: c.label.to_string(), detail, kind, story_element }
        }).collect();
        Some(Completions { from: preview.to_text(from)?, items })
    }

    /// Compiles a Work's text as it is now, after its Preamble (for Typst's plain defaults, an
    /// empty one). `fonts_dir`: its Vault's `fonts/` folder.
    pub fn compile(&mut self, id: &str, fonts_dir: &Path, header: &Header, body: TypstBody) -> Compiled {
        let start = Instant::now();
        let fonts = self.fonts(fonts_dir);
        let cache = self.cache;
        let switching = self.last_compiled.as_deref().is_some_and(|last| last != id);
        if switching && cache == Cache::EvictBeforeSwitch {
            comemo::evict(0);
        }
        self.last_compiled = Some(id.to_string());
        let preview = self.preview(id, fonts_dir, header, body);
        let outcome = catch_unwind(AssertUnwindSafe(|| typst::compile::<PagedDocument>(&preview.world)));
        // Forget cached work this compile didn't use, or memory grows with every edit (Phase 0b).
        match cache {
            Cache::Evict(age) => comemo::evict(age),
            Cache::EvictBeforeSwitch => comemo::evict(1),
            Cache::EvictNotAfterExport if id != EXPORT => comemo::evict(1),
            Cache::EvictNotAfterExport | Cache::Keep => {}
        }
        let mut compiled = match outcome {
            Ok(warned) => {
                let mut warnings = problems(preview, &warned.warnings);
                // What the Preamble names but nothing provides (a Look naming a missing Style…).
                warnings.extend(header.missing.iter().map(|m| Problem {
                    message: format!("In the Preamble: {m}"), hints: Vec::new(), from: None, to: None, line: None, included: false,
                }));
                warnings.extend(preview.image_problems(header));
                match warned.output {
                    Ok(document) => {
                        let device_fonts = fonts_from_device(&fonts, &document);
                        preview.last_good = Some(document);
                        Compiled { pages: Vec::new(), stale: false, errors: Vec::new(), warnings, device_fonts, ms: 0 }
                    }
                    Err(errors) => Compiled {
                        pages: Vec::new(), stale: true, errors: problems(preview, &errors),
                        warnings, device_fonts: Vec::new(), ms: 0,
                    },
                }
            }
            Err(panic) => {
                // Typst itself failed: start this Work's preview afresh next time.
                let message = crate::vault::panic_message(panic.as_ref());
                self.previews.remove(id);
                let problem = Problem { message: format!("Typst stopped unexpectedly: {message}"), hints: Vec::new(), from: None, to: None, line: None, included: false };
                self.after_compile(id);
                return Compiled { pages: Vec::new(), stale: true, errors: vec![problem], warnings: Vec::new(), device_fonts: Vec::new(), ms: start.elapsed().as_millis() as u64 };
            }
        };
        if let Some(document) = &self.previews[id].last_good {
            compiled.pages = document.pages().iter().map(|page| {
                let size = page.frame.size();
                PageSize { width: size.x.to_pt(), height: size.y.to_pt() }
            }).collect();
        }
        self.after_compile(id);
        compiled.ms = start.elapsed().as_millis() as u64;
        compiled
    }

    /// Another preview compiled: the last one's laid-out pages go (its world and source stay),
    /// and no Milestone preview lives on once it isn't the one shown. It is done after the new
    /// compile so Typst's allocator isn't emptied under it; an Export's preview is removed by
    /// `export_*` itself and leaves the last preview as it was.
    fn after_compile(&mut self, id: &str) {
        if id == EXPORT || self.last_preview.as_deref() == Some(id) {
            return;
        }
        for (key, preview) in self.previews.iter_mut() {
            if key != id {
                preview.last_good = None;
            }
        }
        self.previews.retain(|key, _| key == id || !is_milestone(key));
        self.last_preview = Some(id.to_string());
    }

    /// One page of the last pages that compiled. `known`: the hash of the picture the preview
    /// already has, so an unchanged page isn't sent again.
    pub fn page(&self, id: &str, page: usize, known: Option<&str>) -> Result<PagePicture, String> {
        let document = self.previews.get(id).and_then(|p| p.last_good.as_ref())
            .ok_or_else(|| format!("{id} has no pages yet."))?;
        let page = document.pages().get(page).ok_or_else(|| format!("{id} has no page {}.", page + 1))?;
        let hash = format!("{:032x}", typst::utils::hash128(page));
        let svg = (known != Some(hash.as_str()))
            .then(|| typst_svg::svg(page, &typst_svg::SvgOptions { render_bleed: false, pretty: false }));
        Ok(PagePicture { hash, svg })
    }

    /// Where a click on a page leads. `x` and `y` are points from the page's top left.
    pub fn jump(&self, id: &str, page: usize, x: f64, y: f64) -> Option<JumpTo> {
        let preview = self.previews.get(id)?;
        let document = preview.last_good.as_ref()?;
        let position = PagedPosition { page: NonZeroUsize::new(page + 1)?, point: Point::new(Abs::pt(x), Abs::pt(y)) };
        match typst_ide::jump_from_click(&preview.world, document, &position)? {
            // (A click on something the Preamble made, such as a Look's page number, leads nowhere.)
            typst_ide::Jump::File(file, at) if file == preview.world.main.id() => {
                let place = preview.locate_text(at)?;
                Some(JumpTo::Text { at: place.at, included: IncludedPlace::of(place.inside) })
            }
            typst_ide::Jump::Position(p) => Some(JumpTo::Pages {
                spot: Spot { page: p.page.get() - 1, x: p.point.x.to_pt(), y: p.point.y.to_pt() },
            }),
            _ => None, // links out of the Work aren't followed from the preview
        }
    }

    /// Where a place in the Work's text (UTF-16) is on the pages, for keeping it in view.
    pub fn locate(&self, id: &str, at: usize) -> Option<Spot> {
        let preview = self.previews.get(id)?;
        locate(preview.last_good.as_ref()?, &preview.world.main, preview.to_source(at)?)
    }

    /// A PDF of a Work's text after its Preamble, refused if it doesn't compile. The same
    /// version gives the same bytes on every Device: the date is `date_ms` (the newest Change in
    /// it, never today's), the document's ID comes from `ident` (the Work's own ID), and fonts
    /// come from the Vault or the app (a Device font is flagged in what's returned).
    pub fn export_pdf(&mut self, fonts_dir: &Path, header: &Header, body: TypstBody, date_ms: u64, ident: &str) -> Result<ExportedPdf, String> {
        let compiled = self.compile(EXPORT, fonts_dir, header, body);
        let result = (|| {
            if let Some(error) = compiled.errors.first() {
                let line = error.line.map(|l| format!("line {l}: ")).unwrap_or_default();
                return Err(format!("It doesn't typeset: {line}{}. Nothing was exported.", error.message));
            }
            let document = self.previews.get(EXPORT).and_then(|p| p.last_good.as_ref()).ok_or("Nothing to export.")?;
            let options = typst_pdf::PdfOptions {
                ident: typst::foundations::Smart::Custom(ident.to_string()),
                creator: typst::foundations::Smart::Custom(Some("wrtier".to_string())),
                timestamp: Some(typst_pdf::Timestamp::new_utc(datetime_utc(date_ms))),
                ..typst_pdf::PdfOptions::default()
            };
            let bytes = typst_pdf::pdf(document, &options)
                .map_err(|errors| format!("The PDF couldn't be made: {}", errors.first().map(|e| e.message.as_str()).unwrap_or("unknown")))?;
            Ok(ExportedPdf { bytes, device_fonts: compiled.device_fonts.clone(), pages: compiled.pages.len() })
        })();
        self.previews.remove(EXPORT);
        result
    }

    /// A `.docx` of a Work's text after its Preamble (which must hold `typst_docx`'s probe),
    /// refused if it doesn't compile, as the PDF Export is.
    pub fn export_docx(&mut self, fonts_dir: &Path, header: &Header, body: TypstBody, options: &typst_docx::Options) -> Result<Converted, String> {
        let compiled = self.compile(EXPORT, fonts_dir, header, body);
        let result = (|| {
            if let Some(error) = compiled.errors.first() {
                let line = error.line.map(|l| format!("line {l}: ")).unwrap_or_default();
                return Err(format!("It doesn't typeset: {line}{}. Nothing was exported.", error.message));
            }
            let preview = self.previews.get(EXPORT).ok_or("Nothing to export.")?;
            let document = preview.last_good.as_ref().ok_or("Nothing to export.")?;
            let docx = typst_docx::convert(document, &preview.world.main, options).map_err(|e| format!("The .docx couldn't be made: {e}"))?;
            let lines = docx.report.iter().map(|note| match note.what {
                typst_docx::What::NotCarried { at: Some(at), .. } => {
                    preview.locate_text(at).map(|p| TextLine { line: p.line, included: p.inside.is_some() })
                }
                _ => None,
            }).collect();
            Ok(Converted { docx, lines })
        })();
        self.previews.remove(EXPORT);
        result
    }

    /// The Work's tab closed (or it was renamed): its preview isn't needed, nor any of its
    /// Milestones' previews, whichever were shown.
    pub fn forget(&mut self, id: &str) {
        self.previews.retain(|key, _| key != id && !is_milestone_of(key, id));
    }

    /// The text on each of the last pages that compiled, in the order it was laid out (for tests).
    #[cfg(test)]
    pub fn page_texts(&self, id: &str) -> Vec<String> {
        fn walk(frame: &Frame, out: &mut String) {
            for (_, item) in frame.items() {
                match item {
                    FrameItem::Group(group) => walk(&group.frame, out),
                    FrameItem::Text(text) => {
                        out.push_str(&text.text);
                        out.push(' ');
                    }
                    _ => {}
                }
            }
        }
        let Some(document) = self.previews.get(id).and_then(|p| p.last_good.as_ref()) else { return Vec::new() };
        document.pages().iter().map(|page| {
            let mut out = String::new();
            walk(&page.frame, &mut out);
            out
        }).collect()
    }
}

/// Where the text at `cursor` (a byte offset) ended up on the pages: the glyph written from
/// the cursor's stretch of text that comes last at or before the cursor, so it lands on the
/// cursor's line, not at the start of its paragraph. A cursor in markup (on the `=` of a
/// heading, inside `#scene-break()`) uses the nearest text after it, or else before it.
fn locate(document: &PagedDocument, source: &Source, cursor: usize) -> Option<Spot> {
    let is_text = |n: &LinkedNode| matches!(n.kind(), SyntaxKind::Text | SyntaxKind::MathText);
    let root = LinkedNode::new(source.root());
    let at_cursor = root.leaf_at(cursor, Side::Before).filter(is_text)
        .or_else(|| root.leaf_at(cursor, Side::After).filter(is_text));
    let (node, within) = match at_cursor {
        Some(node) => {
            let within = cursor.saturating_sub(node.offset()).min(node.len());
            (node, within)
        }
        None => {
            let start = root.leaf_at(cursor, Side::After).or_else(|| root.leaf_at(cursor, Side::Before))?;
            let after = std::iter::successors(Some(start.clone()), |n| n.next_leaf()).take(200).find(is_text).map(|n| (n, 0));
            after.or_else(|| {
                std::iter::successors(Some(start), |n| n.prev_leaf()).take(200).find(is_text).map(|n| {
                    let len = n.len();
                    (n, len)
                })
            })?
        }
    };
    let within = u16::try_from(within).unwrap_or(u16::MAX);
    let mut best: Option<(u16, Spot)> = None;
    for (index, page) in document.pages().iter().enumerate() {
        if let Some((offset, point)) = find_glyph(&page.frame, node.span(), within) {
            if best.is_none_or(|(b, _)| offset > b) {
                best = Some((offset, Spot { page: index, x: point.x.to_pt(), y: point.y.to_pt() }));
            }
        }
    }
    best.map(|(_, spot)| spot)
}

/// In a frame: the glyph from `span` with the largest offset not past `within`, and where it is
/// (on its baseline).
fn find_glyph(frame: &Frame, span: Span, within: u16) -> Option<(u16, Point)> {
    let mut best: Option<(u16, Point)> = None;
    let mut consider = |offset: u16, point: Point| {
        if best.is_none_or(|(b, _)| offset > b) {
            best = Some((offset, point));
        }
    };
    for &(pos, ref item) in frame.items() {
        match item {
            FrameItem::Group(group) => {
                if let Some((offset, point)) = find_glyph(&group.frame, span, within) {
                    consider(offset, pos + point.transform(group.transform));
                }
            }
            FrameItem::Text(text) => {
                let mut x = pos.x;
                for glyph in &text.glyphs {
                    if glyph.span.0 == span && glyph.span.1 <= within {
                        consider(glyph.span.1, Point::new(x, pos.y));
                    }
                    x += glyph.x_advance.at(text.size);
                }
            }
            _ => {}
        }
    }
    best
}

/// Typst's diagnostics, with their place in the Work's text. One in the Preamble says which
/// file of the Style library it's in (and its line there), since it can't be shown in the text.
fn problems(preview: &Preview, diagnostics: &[SourceDiagnostic]) -> Vec<Problem> {
    let world = &preview.world;
    let header_bytes = preview.header.text.len();
    diagnostics.iter().map(|d| {
        let range = (d.span.id() == Some(world.main.id())).then(|| world.range(d.span)).flatten();
        let mut message = d.message.to_string();
        if d.severity == Severity::Warning && message.is_empty() {
            message = "warning".into();
        }
        let hints = d.hints.iter().map(|h| h.v.to_string()).collect();
        match range {
            Some(r) if r.start >= header_bytes => preview.problem(message, hints, r.start, r.end),
            Some(r) => {
                let place = match preview.header.segments.iter().find(|s| (s.start..s.end).contains(&r.start)) {
                    Some(s) => {
                        let line = preview.header.text[s.start..r.start].matches('\n').count() + 1;
                        format!("{}, line {line}", s.label)
                    }
                    None => "the Preamble".to_string(),
                };
                let message = format!("{place}: {message} (in the Style library, not in your text)");
                Problem { message, hints, from: None, to: None, line: None, included: false }
            }
            None => Problem { message, hints, from: None, to: None, line: None, included: false },
        }
    }).collect()
}

/// The families on the pages that came from this Device rather than the Vault or the app.
fn fonts_from_device(fonts: &Fonts, document: &PagedDocument) -> Vec<String> {
    fn walk(frame: &Frame, fonts: &Fonts, found: &mut Vec<String>) {
        for (_, item) in frame.items() {
            match item {
                FrameItem::Group(group) => walk(&group.frame, fonts, found),
                FrameItem::Text(text) => {
                    let font = text.font.font();
                    if fonts.from_device(font) && !found.contains(&font.info().family) {
                        found.push(font.info().family.clone());
                    }
                }
                _ => {}
            }
        }
    }
    let mut found = Vec::new();
    if fonts.device_only.is_empty() {
        return found;
    }
    for page in document.pages() {
        walk(&page.frame, fonts, &mut found);
    }
    found.sort();
    found
}

#[cfg(test)]
mod tests {
    use super::*;
    use wrtier::typst_body::Inclusions;

    fn compile(t: &mut Typesetter, text: &str) -> Compiled {
        t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text))
    }

    #[test]
    fn compiles_pages() {
        let mut t = Typesetter::new(false);
        let c = compile(&mut t, "= Rain\n\nThe rain had stopped.\n\n#pagebreak()\n\nEnd.");
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        assert!(!c.stale);
        assert_eq!(c.pages.len(), 2);
        assert!(c.pages[0].width > 0.0 && c.pages[0].height > c.pages[0].width);
        let picture = t.page("Rain", 0, None).unwrap();
        assert!(picture.svg.unwrap().starts_with("<svg"));
        assert!(t.page("Rain", 0, Some(&picture.hash)).unwrap().svg.is_none(), "an unchanged page isn't sent again");
        assert!(t.page("Rain", 2, None).is_err());
    }

    #[test]
    fn switching_between_works_and_back_gives_each_its_own_pages() {
        let mut t = Typesetter::new(false);
        let rain = "= Rain\n\nThe rain had stopped.\n\n#pagebreak()\n\nEnd of Rain.";
        let snow = "= Snow\n\nSnow lay quiet.\n\n#pagebreak()\n\nMore snow.\n\n#pagebreak()\n\nEnd of Snow.";
        let compile_work = |t: &mut Typesetter, key: &str, text: &str| {
            let compiled = t.compile(key, Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text));
            assert!(compiled.errors.is_empty(), "{key}: {:?}", compiled.errors);
            compiled
        };
        let pages = |t: &Typesetter, key: &str| t.page_texts(key).join(" ").split_whitespace().collect::<Vec<_>>().join(" ");

        assert_eq!(compile_work(&mut t, "Rain", rain).pages.len(), 2);
        let rain_pages = pages(&t, "Rain");
        assert!(rain_pages.contains("The rain had stopped.") && rain_pages.contains("End of Rain."), "{rain_pages}");
        assert_eq!(compile_work(&mut t, "Snow", snow).pages.len(), 3);
        let snow_pages = pages(&t, "Snow");
        assert!(snow_pages.contains("Snow lay quiet.") && snow_pages.contains("End of Snow."), "{snow_pages}");
        assert!(!snow_pages.contains("Rain"), "{snow_pages}");
        assert_eq!(compile_work(&mut t, "Rain", rain).pages.len(), 2);
        assert_eq!(pages(&t, "Rain"), rain_pages, "Rain has its own pages again");
        assert_eq!(compile_work(&mut t, "Snow", snow).pages.len(), 3);
        assert_eq!(pages(&t, "Snow"), snow_pages, "Snow is unchanged since its last compile");
    }

    #[test]
    fn only_the_preview_compiled_last_keeps_its_pages() {
        let mut t = Typesetter::new(false);
        let rain = "= Rain\n\nThe rain had stopped.\n\n#pagebreak()\n\nEnd of Rain.";
        let snow = "= Snow\n\nSnow lay quiet.\n\nEnd of Snow.";
        let compile_work = |t: &mut Typesetter, key: &str, text: &str| {
            let compiled = t.compile(key, Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text));
            assert!(compiled.errors.is_empty(), "{key}: {:?}", compiled.errors);
            compiled
        };
        let first = compile_work(&mut t, "Rain", rain);
        let rain_pages = t.page_texts("Rain");
        let rain_hashes: Vec<String> = (0..first.pages.len()).map(|i| t.page("Rain", i, None).unwrap().hash).collect();
        let spot = t.locate("Rain", at(rain, "rain")).unwrap();
        let jump = t.jump("Rain", spot.page, spot.x + 1.0, spot.y - 3.0);
        assert!(matches!(jump, Some(JumpTo::Text { .. })), "{jump:?}");

        // Another preview compiles: Rain's laid-out pages are dropped, but its world and source stay.
        compile_work(&mut t, "Snow", snow);
        assert!(t.page("Rain", 0, None).unwrap_err().contains("no pages yet"));
        assert_eq!(t.locate("Rain", at(rain, "rain")), None);
        assert_eq!(t.jump("Rain", spot.page, spot.x + 1.0, spot.y - 3.0), None);
        assert!(t.page_texts("Rain").is_empty());
        assert!(t.previews.contains_key("Rain"), "Rain's world and source stay");
        assert!(t.previews["Rain"].last_good.is_none());
        // Completion still works from the source alone.
        let with_hash = "She slept. #";
        let completions = t.complete("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(with_hash), with_hash.len(), false)
            .expect("completions without pages");
        assert!(!completions.items.is_empty());

        // Compiling Rain again gives back the same pages it had.
        let again = compile_work(&mut t, "Rain", rain);
        assert_eq!(again.pages, first.pages);
        assert_eq!(t.page_texts("Rain"), rain_pages);
        assert_eq!((0..first.pages.len()).map(|i| t.page("Rain", i, None).unwrap().hash).collect::<Vec<_>>(), rain_hashes);
        assert_eq!(t.locate("Rain", at(rain, "rain")), Some(spot));
        assert_eq!(t.jump("Rain", spot.page, spot.x + 1.0, spot.y - 3.0), jump);

        // An error in the preview in front keeps the last pages it had.
        let bad = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain("= Rain\n\nThe rain had stopped. #nothing-like-this"));
        assert!(bad.stale);
        assert!(!bad.errors.is_empty());
        assert_eq!(bad.pages, first.pages);
        assert_eq!(t.page_texts("Rain"), rain_pages);
        assert_eq!(t.page("Rain", 0, None).unwrap().hash, rain_hashes[0]);
    }

    #[test]
    fn a_milestone_preview_is_forgotten_once_another_preview_compiles() {
        let mut t = Typesetter::new(false);
        let milestone = milestone_key("Snow", "0000002a:17");
        let compile_at = |t: &mut Typesetter, key: &str, text: &str| {
            let compiled = t.compile(key, Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text));
            assert!(compiled.errors.is_empty(), "{key}: {:?}", compiled.errors);
        };
        compile_at(&mut t, "Rain", "Rain, now.");
        compile_at(&mut t, "Snow", "Snow, now.");
        compile_at(&mut t, &milestone, "At the Milestone.");
        assert!(t.page(&milestone, 0, None).is_ok());
        // Compiling the same Milestone again keeps it.
        compile_at(&mut t, &milestone, "At the Milestone, again.");
        assert!(t.page(&milestone, 0, None).is_ok());
        // Another preview compiles: the Milestone preview is gone entirely.
        compile_at(&mut t, "Rain", "Now.");
        assert!(!t.previews.contains_key(&milestone), "the Milestone preview is forgotten");
        assert!(t.page(&milestone, 0, None).is_err());
        assert!(t.previews.contains_key("Snow"), "the Work's own preview stays");
        // It can be built again.
        compile_at(&mut t, &milestone, "At the Milestone, once more.");
        assert!(t.page(&milestone, 0, None).is_ok());
    }

    #[test]
    fn an_export_does_not_drop_the_last_previews_pages() {
        let mut t = Typesetter::new(false);
        let text = "= Rain\n\nThe rain had stopped.\n\nEnd of Rain.";
        let compiled = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text));
        assert!(compiled.errors.is_empty(), "{:?}", compiled.errors);
        let pages = t.page_texts("Rain");
        let hashes: Vec<String> = (0..compiled.pages.len()).map(|i| t.page("Rain", i, None).unwrap().hash).collect();
        let exported = t.export_pdf(Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text), 0, "Rain")
            .expect("a PDF");
        assert!(exported.pages > 0);
        // The Export's own preview is removed, and the last preview still has its pages.
        assert!(!t.previews.contains_key(EXPORT));
        assert_eq!(t.page_texts("Rain"), pages);
        assert_eq!((0..compiled.pages.len()).map(|i| t.page("Rain", i, None).unwrap().hash).collect::<Vec<_>>(), hashes);
        // Compiling Rain again is not a switch: its pages are still there afterwards.
        let again = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(text));
        assert!(again.errors.is_empty());
        assert_eq!(t.page_texts("Rain"), pages);
    }

    #[test]
    fn an_error_keeps_the_last_pages_and_says_where() {
        let mut t = Typesetter::new(false);
        let good = compile(&mut t, "Hello.\n\n#pagebreak()\n\nWorld.");
        // "é" is one UTF-16 unit but two bytes: positions must be in UTF-16.
        let bad = compile(&mut t, "Hello é.\n\n#nothing-like-this\n\nWorld.");
        assert!(bad.stale);
        assert_eq!(bad.pages, good.pages);
        let error = &bad.errors[0];
        assert_eq!(error.line, Some(3));
        assert_eq!(error.from, Some("Hello é.\n\n#".len() - 1)); // the span starts after the `#`
        assert!(error.to > error.from);
        let fixed = compile(&mut t, "Hello é.\n\nWorld.");
        assert!(!fixed.stale && fixed.errors.is_empty());
        assert_eq!(fixed.pages.len(), 1);
    }

    #[test]
    fn only_changed_pages_change_their_hash() {
        let mut t = Typesetter::new(false);
        compile(&mut t, "One.\n#pagebreak()\nTwo.");
        let before: Vec<String> = (0..2).map(|i| t.page("Rain", i, None).unwrap().hash).collect();
        compile(&mut t, "One.\n#pagebreak()\nTwo, edited.");
        assert!(t.page("Rain", 0, Some(&before[0])).unwrap().svg.is_none());
        assert!(t.page("Rain", 1, Some(&before[1])).unwrap().svg.is_some());
    }

    /// About 300 pages (as in Phase 0b): 40 Chapters of 30 paragraphs.
    fn novel(edit: &str) -> String {
        let words = ["the", "rain", "had", "stopped", "and", "she", "walked", "down", "to", "harbour",
            "where", "boats", "lay", "quiet", "under", "a", "grey", "sky", "nobody", "spoke"];
        let mut text = String::from("#set page(width: 13cm, height: 20cm)\n#set par(justify: true)\n\n");
        let mut n: usize = 7;
        for chapter in 1..=40 {
            text.push_str(&format!("= Chapter {chapter}\n\n"));
            for paragraph in 0..30 {
                for _ in 0..90 {
                    n = (n * 31 + 17) % 9973;
                    text.push_str(words[n % words.len()]);
                    text.push(' ');
                }
                if chapter == 20 && paragraph == 0 {
                    text.push_str(edit);
                }
                text.push_str("\n\n");
            }
        }
        text
    }

    #[test]
    fn a_novel_recompiles_quickly_after_a_small_edit() {
        let mut t = Typesetter::new(false);
        let first = compile(&mut t, &novel(""));
        assert!(first.pages.len() > 250, "{} pages", first.pages.len());
        // The pages in view, about where the edit is (Chapter 20 starts near page 150).
        let in_view = 145..160;
        let before: Vec<String> = in_view.clone().map(|i| t.page("Rain", i, None).unwrap().hash).collect();
        let edited = compile(&mut t, &novel("edited "));
        let start = Instant::now();
        let redrawn = in_view.zip(&before).filter(|(i, hash)| t.page("Rain", *i, Some(hash)).unwrap().svg.is_some()).count();
        let drawn_ms = start.elapsed().as_millis();
        eprintln!("{} pages: first compile {} ms, recompile {} ms, {redrawn} of 15 pages in view redrawn, checked in {drawn_ms} ms",
            first.pages.len(), first.ms, edited.ms);
        assert!(redrawn >= 1 && redrawn < 15);
        // Following the cursor looks through every page on each move.
        let text = novel("edited ");
        let start = Instant::now();
        let spot = t.locate("Rain", text.find("edited").unwrap()).unwrap();
        eprintln!("found the cursor on page {} in {} ms", spot.page + 1, start.elapsed().as_millis());
        assert!((140..170).contains(&spot.page));
    }

    /// The timing behind Phase 3's "previews smoothly": run on its own
    /// (`cargo test -p wrtier_app novel_timing -- --ignored --nocapture`). Typst's cache is
    /// shared by the whole program and every compile clears what it didn't use, so tests
    /// compiling at the same time would make this recompile start from scratch. (The app
    /// compiles one Work at a time.)
    #[test]
    #[ignore]
    fn novel_timing() {
        let mut t = Typesetter::new(false);
        let first = compile(&mut t, &novel(""));
        let edited = compile(&mut t, &novel("edited "));
        eprintln!("{} pages: first compile {} ms, recompile {} ms", first.pages.len(), first.ms, edited.ms);
        // Generous, for slow machines: well under the 300 ms pause on desktop.
        assert!(edited.ms < 300, "recompile took {} ms", edited.ms);
    }

    #[test]
    fn forgetting_a_work_forgets_its_milestones_and_no_other_works() {
        let mut t = Typesetter::new(false);
        let compile_at = |t: &mut Typesetter, key: &str| {
            let c = t.compile(key, Path::new("no-fonts-here"), &Header::default(), TypstBody::plain("The rain."));
            assert!(c.errors.is_empty(), "{key}: {:?}", c.errors);
        };
        // Works whose names start the same way, and one with an @ in its name.
        for key in ["Rain", "Rain Later", "Rain@home"] {
            compile_at(&mut t, key);
        }
        let rain_milestone = milestone_key("Rain", "0000002a:17");
        compile_at(&mut t, &rain_milestone);
        t.forget("Rain");
        let mut left: Vec<&String> = t.previews.keys().collect();
        left.sort();
        assert_eq!(left, ["Rain Later", "Rain@home"]);
        // Its Milestone preview goes with Rain@home, and Rain Later's stays.
        let home_milestone = milestone_key("Rain@home", "0000002a:5");
        compile_at(&mut t, &home_milestone);
        t.forget("Rain@home");
        assert_eq!(t.previews.keys().collect::<Vec<_>>(), ["Rain Later"]);
        assert!(!t.previews.contains_key(&home_milestone));
        compile_at(&mut t, "Rain Later");
        assert!(t.page("Rain Later", 0, None).is_ok());
    }

    /// UTF-16 position of `needle` in `text` (the texts here are ASCII, so bytes will do).
    fn at(text: &str, needle: &str) -> usize {
        text.find(needle).unwrap()
    }

    /// Clicking just above the baseline where `locate` put a place leads back to about there.
    fn round_trip(t: &Typesetter, text: &str, needle: &str) -> (Spot, usize) {
        let cursor = at(text, needle) + 2;
        let spot = t.locate("Rain", cursor).unwrap_or_else(|| panic!("{needle:?} isn't on the pages"));
        let Some(JumpTo::Text { at: landed, .. }) = t.jump("Rain", spot.page, spot.x + 1.0, spot.y - 3.0) else {
            panic!("a click on {needle:?} didn't lead to the text");
        };
        assert!(landed.abs_diff(cursor) <= 3, "{needle:?}: cursor {cursor}, click landed at {landed}");
        (spot, landed)
    }

    #[test]
    fn clicks_and_the_cursor_meet_in_the_same_place() {
        let mut t = Typesetter::new(false);
        let long = "word ".repeat(400);
        let text = format!("= The Long Night\n\nShe walked {long}down to the harbour.\n\n#pagebreak()\n\nThe boats lay quiet.");
        compile(&mut t, &text);
        round_trip(&t, &text, "Long Night");
        let (start, _) = round_trip(&t, &text, "walked");
        // The end of a long paragraph is lines below its start, not at it.
        let (end, _) = round_trip(&t, &text, "harbour");
        assert!(end.page > start.page || end.y > start.y + 50.0, "{start:?} → {end:?}");
        let (later, _) = round_trip(&t, &text, "boats");
        assert!(later.page > start.page);
        // A cursor in markup finds the nearest text: on the `=`, the heading.
        let heading = t.locate("Rain", 0).unwrap();
        assert_eq!(heading.page, 0);
        assert!(heading.y < start.y);
    }

    /// A Work holding `text`, its Paragraphs ending at every line ending or only at blank lines.
    fn work(text: &str, at_every_line: bool) -> wrtier::doc::Doc {
        let mut doc = wrtier::doc::Doc::new(wrtier::ids::DeviceId(1));
        doc.insert_local(0, text, 1_000);
        let setting = if at_every_line { wrtier::paragraphs::AT_LINE } else { wrtier::paragraphs::AT_BLANK };
        doc.set_field_local(wrtier::change::PREAMBLE_RECORD, wrtier::paragraphs::FIELD, setting, 1_000);
        doc
    }

    /// "Before.\n￼\nAfter." with its Inclusion showing `included`, a Work whose Paragraphs end at
    /// every line ending; and the Inclusion's character.
    fn including(included: &str) -> (TypstBody, wrtier::ids::CharId) {
        use wrtier::typst_body::{Included, Inclusion};
        let outer = work(&format!("Before.\n{}\nAfter.", wrtier::change::INCLUSION), false);
        let id = outer.inclusions()[0].0;
        let included = Included {
            body: TypstBody::of(&work(included, true), &Inclusions::new()), key: "rain".into(),
            language: String::new(), heading: None, styles: Vec::new(), scope_name: "Rain".into(),
        };
        (TypstBody::of(&outer, &Inclusions::from([(id, Inclusion { label: "Rain".into(), shown: Ok(included) })])), id)
    }

    #[test]
    fn an_error_in_included_text_says_so_on_its_inclusions_line() {
        let mut t = Typesetter::new(false);
        let (body, _) = including("The rain.\nIt fell #nowhere.");
        let c = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), body);
        assert_eq!(c.errors.len(), 1, "{:?}", c.errors);
        let error = &c.errors[0];
        assert!(error.included, "{error:?}");
        assert_eq!((error.from, error.line), (Some("Before.\n".len()), Some(2)), "on the Inclusion's character");
        // One in the Work's own text isn't.
        let c = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain("Before.\n#nowhere"));
        assert_eq!((c.errors[0].included, c.errors[0].line), (false, Some(2)));
    }

    #[test]
    fn a_click_on_included_text_gives_its_place_in_the_included_work() {
        let mut t = Typesetter::new(false);
        let (body, id) = including("The rain.\nIt fell.");
        let fell = "The rain.\nIt fe".len();
        let byte = body.included(id).expect("shown").to_body(fell);
        let c = t.compile("Rain", Path::new("no-fonts-here"), &Header::default(), body);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let preview = &t.previews["Rain"];
        let spot = locate(preview.last_good.as_ref().unwrap(), &preview.world.main, preview.header.text.len() + byte).expect("on the pages");
        let Some(JumpTo::Text { at, included: Some(place) }) = t.jump("Rain", spot.page, spot.x + 1.0, spot.y - 3.0) else {
            panic!("a click on included text didn't lead into it");
        };
        assert_eq!(at, "Before.\n".len(), "the Inclusion's character");
        assert!(place.at.abs_diff(fell) <= 3 && place.line == 2 && place.included.is_none(), "{place:?}");
        // A click on the Work's own text leads to it alone.
        let after = t.locate("Rain", "Before.\n\u{FFFC}\nAft".len()).expect("on the pages");
        assert!(matches!(t.jump("Rain", after.page, after.x + 1.0, after.y - 3.0), Some(JumpTo::Text { included: None, .. })));
    }

    /// Compiles `text` as a Work whose Paragraphs end at every line ending (ADR 0024).
    fn compile_at_every_line(t: &mut Typesetter, text: &str) -> Compiled {
        compile_at_every_line_with(t, text, "")
    }

    /// The same, with `style` in the header after the Gap's default (as a Look's Style would be).
    fn compile_at_every_line_with(t: &mut Typesetter, text: &str, style: &str) -> Compiled {
        let doc = work(text, true);
        let header = Header { text: format!("{}{style}", crate::preamble::GAP_DEFAULT), ..Header::default() };
        t.compile("Rain", Path::new("no-fonts-here"), &header, TypstBody::of(&doc, &Inclusions::new()))
    }

    /// Where each line of text on the first page starts (left, in points), top to bottom.
    fn line_starts(t: &Typesetter) -> Vec<f64> {
        fn walk(frame: &Frame, at: Point, out: &mut Vec<(f64, f64)>) {
            for (point, item) in frame.items() {
                let here = at + *point;
                match item {
                    FrameItem::Group(g) => walk(&g.frame, here, out),
                    FrameItem::Text(_) => out.push((here.y.to_pt(), here.x.to_pt())),
                    _ => {}
                }
            }
        }
        let document = t.previews["Rain"].last_good.as_ref().unwrap();
        let mut found = Vec::new();
        walk(&document.pages()[0].frame, Point::zero(), &mut found);
        let mut lines: Vec<(f64, f64)> = Vec::new();
        for (y, x) in found {
            match lines.last_mut() {
                Some((ly, lx)) if (y - *ly).abs() <= 0.5 => *lx = lx.min(x),
                _ => lines.push((y, x)),
            }
        }
        lines.into_iter().map(|(_, x)| x).collect()
    }

    #[test]
    fn after_a_gap_book_text_drops_the_indent_and_the_default_keeps_it() {
        let mut t = Typesetter::new(false);
        let text = "One.\nTwo.\n\nThree.";
        compile_at_every_line_with(&mut t, text, "#set par(first-line-indent: 2em)\n");
        let starts = line_starts(&t);
        assert!(starts[1] > starts[0] && (starts[2] - starts[1]).abs() < 0.5, "indented after a Gap: {starts:?}");
        let c = compile_at_every_line_with(&mut t, text, include_str!("../defaults/styles/Book text.typ"));
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let (starts, tops) = (line_starts(&t), line_tops(&t));
        assert!(starts[1] > starts[0] && (starts[2] - starts[0]).abs() < 0.5, "not indented after a Gap: {starts:?}");
        assert!(tops[2] - tops[1] > (tops[1] - tops[0]) * 1.5, "with a line of space: {tops:?}");
    }

    /// The tops of the lines of text on the first page, in points.
    fn line_tops(t: &Typesetter) -> Vec<f64> {
        fn walk(frame: &Frame, at: Point, out: &mut Vec<(f64, f64)>) {
            for (point, item) in frame.items() {
                let here = at + *point;
                match item {
                    FrameItem::Group(g) => walk(&g.frame, here, out),
                    FrameItem::Text(_) => out.push((here.y.to_pt(), here.x.to_pt())),
                    _ => {}
                }
            }
        }
        let document = t.previews["Rain"].last_good.as_ref().unwrap();
        let mut found = Vec::new();
        walk(&document.pages()[0].frame, Point::zero(), &mut found);
        let mut tops: Vec<f64> = Vec::new();
        for (y, _) in found {
            if tops.last().is_none_or(|l| (y - l).abs() > 0.5) {
                tops.push(y);
            }
        }
        tops
    }

    #[test]
    fn a_gap_prints_as_space_unless_a_style_shows_it_otherwise() {
        let mut t = Typesetter::new(false);
        let c = compile_at_every_line(&mut t, "One.\nTwo.\n\nThree.");
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let tops = line_tops(&t);
        assert_eq!(tops.len(), 3);
        let (step, gap) = (tops[1] - tops[0], tops[2] - tops[1]);
        assert!(gap > step + 5.0, "a Gap leaves space: {tops:?}");
        // A Style can show it as nothing at all.
        compile_at_every_line_with(&mut t, "One.\nTwo.\n\nThree.", "#show <gap>: none\n");
        let tops = line_tops(&t);
        assert!((tops[2] - tops[1] - (tops[1] - tops[0])).abs() < 0.5, "no space: {tops:?}");
        // A blank line after a heading is no Gap.
        let c = compile_at_every_line(&mut t, "= Rain\n\nIt fell.");
        assert!(c.errors.is_empty(), "{:?}", c.errors);
    }

    #[test]
    fn at_every_line_ending_each_line_is_a_paragraph() {
        let mut t = Typesetter::new(false);
        let text = "One.\nTwo.\nRoses are red,\\\nviolets are blue.";
        let c = compile_at_every_line(&mut t, text);
        assert!(c.errors.is_empty(), "{:?}", c.errors);
        let paragraphs = |t: &Typesetter| {
            let document = t.previews["Rain"].last_good.as_ref().unwrap();
            let mut found = 0;
            fn walk(frame: &Frame, found: &mut usize, last_y: &mut Option<f64>) {
                for (point, item) in frame.items() {
                    match item {
                        FrameItem::Group(g) => walk(&g.frame, found, last_y),
                        FrameItem::Text(_) => {
                            let y = point.y.to_pt();
                            if last_y.is_none_or(|l| (y - l).abs() > 0.5) {
                                *found += 1;
                                *last_y = Some(y);
                            }
                        }
                        _ => {}
                    }
                }
            }
            walk(&document.pages()[0].frame, &mut found, &mut None);
            found
        };
        assert_eq!(paragraphs(&t), 4, "four lines of text on the page");
        // An error names the Work's own line and place, not the source's.
        let bad = "One.\nTwo.\n#nothing-like-this\nThree.";
        let c = compile_at_every_line(&mut t, bad);
        let error = &c.errors[0];
        assert_eq!(error.line, Some(3));
        assert_eq!(error.from, Some(at(bad, "nothing")));
        // Clicks and the cursor meet after many doubled line endings.
        let long: String = (0..60).map(|i| format!("Line {i} of the story.\n")).collect();
        let text = format!("{long}The boats lay quiet.");
        compile_at_every_line(&mut t, &text);
        round_trip(&t, &text, "Line 5 ");
        round_trip(&t, &text, "boats");
    }

    #[test]
    fn inside_a_story_element() {
        // Story elements are functions that wrap their body (step 3 adds the real ones).
        let mut t = Typesetter::new(false);
        let text = "#let dream(body) = block(inset: 2em, emph(body))\n\nAwake.\n\n#dream[I was falling through the floor]\n\nAwake again.";
        compile(&mut t, text);
        let (spot, _) = round_trip(&t, text, "falling");
        let (before, _) = round_trip(&t, text, "Awake.");
        assert!(spot.x > before.x, "the inset moves it right: {before:?} → {spot:?}");
        // On `#dream[`: the text inside it.
        assert!(t.locate("Rain", at(text, "#dream[")).is_some());
    }

    fn complete(t: &mut Typesetter, text: &str) -> Completions {
        let at = text.find('|').unwrap();
        let text = text.replace('|', "");
        t.complete("Rain", Path::new("no-fonts-here"), &Header::default(), TypstBody::plain(&text), at, false).expect("completions")
    }

    #[test]
    fn a_hash_lists_story_elements_and_typst() {
        let mut t = Typesetter::new(false);
        let c = complete(&mut t, "#let dream(body) = emph(body)\n\nShe slept. #|");
        assert_eq!(c.from, "#let dream(body) = emph(body)\n\nShe slept. #".len());
        let dream = c.items.iter().find(|i| i.label == "dream").expect("the Work's own element is offered");
        assert!(dream.story_element);
        assert!(dream.apply.starts_with("dream"), "{:?}", dream.apply);
        let text = c.items.iter().find(|i| i.label == "text").expect("Typst's own functions too");
        assert!(!text.story_element);
        assert!(c.items.len() > 50, "everything Typst has: {}", c.items.len());
    }

    #[test]
    fn what_is_typed_after_the_hash_is_what_gets_replaced() {
        let mut t = Typesetter::new(false);
        let c = complete(&mut t, "#let dream(body) = emph(body)\n\n#dr|");
        assert_eq!(c.from, "#let dream(body) = emph(body)\n\n#".len());
        assert!(c.items.iter().any(|i| i.label == "dream"));
        // Plain prose offers nothing.
        let mut t = Typesetter::new(false);
        assert!(t.complete("Rain", Path::new("x"), &Header::default(), TypstBody::plain("The rain had"), 12, false).is_none_or(|c| c.items.is_empty()));
    }

    /// A header like a Work's Preamble makes: a Story element, a Style that can go wrong.
    fn header_with(style: &str) -> Header {
        let mut h = Header::default();
        h.text.push_str(crate::preamble::HEADER_START);
        let element = "// Story element: Dream\n// A dream.\n#let dream(body) = [#block(inset: 2em, emph(body)) <dream>]\n";
        h.text.push_str(element);
        h.elements.push(crate::preamble::ElementForm::of("dream", element));
        let pause = "#let pause() = [#v(2em) <pause>]\n";
        h.text.push_str(pause);
        h.elements.push(crate::preamble::ElementForm::of("pause", pause));
        let start = h.text.len();
        h.text.push_str(style);
        h.segments.push(crate::preamble::Segment { start, end: h.text.len(), label: "styles/Odd.typ".into() });
        h.text.push_str(crate::preamble::HEADER_END);
        h
    }

    #[test]
    fn positions_stay_in_the_works_text_after_a_preamble() {
        let mut t = Typesetter::new(false);
        let h = header_with("// Style: Odd\n#set text(size: 12pt)\n");
        let text = "Awake.\n\n#dream[I was falling]\n\n#nothing";
        let c = t.compile("Rain", Path::new("x"), &h, TypstBody::plain(text));
        let error = &c.errors[0];
        assert_eq!(error.line, Some(5), "lines count from the Work's text");
        assert_eq!(error.from, Some(at(text, "#nothing") + 1));
        // Clicks and the cursor land in the Work's text, not in the Preamble.
        let good = "Awake.\n\n#dream[I was falling]";
        t.compile("Rain", Path::new("x"), &h, TypstBody::plain(good));
        round_trip(&t, good, "falling");
        // The Preamble's Story elements come first among the completions.
        let c = t.complete("Rain", Path::new("x"), &h, TypstBody::plain("Awake. #dr"), 10, false).unwrap();
        assert_eq!(c.from, 8);
        assert!(!c.items.iter().any(|i| i.label.starts_with("wrtier-look")));
        // Picking one types it with its brackets, the cursor inside a body.
        let dream = c.items.iter().find(|i| i.label == "dream").expect("offered");
        assert!(dream.story_element);
        assert_eq!(dream.apply, "dream[${}]");
        assert_eq!(dream.detail.as_deref(), Some("Dream: A dream."));
        let c = t.complete("Rain", Path::new("x"), &h, TypstBody::plain("Awake. #pa"), 10, false).unwrap();
        assert_eq!(c.items.iter().find(|i| i.label == "pause").unwrap().apply, "pause()");
        // With a bracket already there, none is added.
        let c = t.complete("Rain", Path::new("x"), &h, TypstBody::plain("Awake. #dr[falling]"), 10, false).unwrap();
        assert_eq!(c.items.iter().find(|i| i.label == "dream").unwrap().apply, "dream");
    }

    #[test]
    fn an_error_in_the_style_library_names_its_file() {
        let mut t = Typesetter::new(false);
        let h = header_with("// Style: Odd\n// A line.\n#set text(size: twelve)\n");
        let c = t.compile("Rain", Path::new("x"), &h, TypstBody::plain("Hello."));
        let error = &c.errors[0];
        assert!(error.message.starts_with("styles/Odd.typ, line 3: "), "{}", error.message);
        assert_eq!((error.from, error.line), (None, None));
    }

    #[test]
    fn nothing_to_find_before_a_compile() {
        let t = Typesetter::new(false);
        assert_eq!(t.locate("Rain", 0), None);
        assert_eq!(t.jump("Rain", 0, 10.0, 10.0), None);
    }

    #[test]
    fn a_pdfs_date_is_the_right_day() {
        assert_eq!(datetime_utc(0), Datetime::from_ymd_hms(1970, 1, 1, 0, 0, 0).unwrap());
        assert_eq!(datetime_utc(1_700_000_000_000), Datetime::from_ymd_hms(2023, 11, 14, 22, 13, 20).unwrap());
        assert_eq!(datetime_utc(1_709_164_800_000), Datetime::from_ymd_hms(2024, 2, 29, 0, 0, 0).unwrap()); // a leap day
        assert_eq!(datetime_utc(1_794_268_799_000), Datetime::from_ymd_hms(2026, 11, 9, 23, 59, 59).unwrap());
    }

    #[test]
    fn the_date_never_depends_on_today() {
        let mut t = Typesetter::new(false);
        let c = compile(&mut t, "#datetime.today().display()");
        assert!(!c.errors.is_empty(), "today() must not be available: {:?}", c.pages);
    }

    #[test]
    fn device_fonts_only_fill_in_families_the_app_lacks() {
        let start = Instant::now();
        let fonts = Fonts::load(Path::new("no-fonts-here"), true);
        eprintln!("{} Device-only families, scanned in {} ms", fonts.device_only.len(), start.elapsed().as_millis());
        assert!(!fonts.device_only.contains("libertinus serif"));
        let mut t = Typesetter::new(true);
        let c = compile(&mut t, "Hello, with the default font.");
        assert!(c.device_fonts.is_empty(), "{:?}", c.device_fonts);
        // A family only this Device has, if it has one, is flagged when used.
        if let Some(family) = fonts.device_only.iter().find(|f| f.chars().all(|c| c.is_ascii_alphanumeric() || c == ' ')) {
            let c = compile(&mut t, &format!("#set text(font: \"{family}\")\nHello."));
            assert_eq!(c.device_fonts.iter().map(|f| f.to_lowercase()).collect::<Vec<_>>(), vec![family.clone()]);
        }
    }

    #[test]
    fn a_missing_font_is_a_warning_and_the_default_is_used() {
        let mut t = Typesetter::new(false);
        let c = compile(&mut t, "#set text(font: \"No Such Font\")\nHello.");
        assert!(c.errors.is_empty());
        assert_eq!(c.pages.len(), 1);
        assert!(c.warnings.iter().any(|w| w.message.contains("No Such Font") || w.message.to_lowercase().contains("font")), "{:?}", c.warnings);
    }
}
