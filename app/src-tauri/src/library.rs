//! The Style library: the Vault's `styles/` folder of plain files, so it can be edited in any
//! text editor.
//!
//! - A Style is `styles/<name>.typ`: only `set` and `show` rules.
//! - A Look is `styles/<name>.look`: the names of its Styles, one per line, in stack order.
//! - A Story element is `styles/elements/<name>.typ`: a Typst function named like the file,
//!   with a header comment saying how it's written, how the Formatted view shows it and,
//!   optionally, its role in a `.docx` Export.
//!
//! The files have no History. A Conflict copy of one is never merged: the Author picks which
//! version to keep. The defaults the app ships with are written into the Vault once and then
//! belong to it (ADR 0012).

use serde::Serialize;
use std::path::{Component, Path, PathBuf};
use wrtier::conflicts;
use crate::docx::ROLES;

/// The library's folder, at the top of the Vault.
pub const FOLDER: &str = "styles";

/// Where Story elements live, inside it.
const ELEMENTS: &str = "elements";

/// How a Story element looks in the Formatted view.
pub const SHOWN_AS: &[&str] = &["chip", "block"];

/// The defaults: each one's path inside `styles/`, its version and its contents. A Vault's
/// `vault.db` records the version of each it was last given; a later app with a higher version
/// of one offers it (never applies it), and adds the ones a Vault has never had (ADR 0012).
/// Whoever changes a default raises its version (`a_changed_default_has_a_new_version` checks).
/// Version 1 was every default up to the `.docx` translations, all recorded as one.
pub const DEFAULTS: &[(&str, u32, &str)] = &[
    ("Paperback page.typ", 2, include_str!("../defaults/styles/Paperback page.typ")),
    ("A4 page.typ", 2, include_str!("../defaults/styles/A4 page.typ")),
    ("Book text.typ", 4, include_str!("../defaults/styles/Book text.typ")),
    ("Chapter openings.typ", 2, include_str!("../defaults/styles/Chapter openings.typ")),
    ("Page numbers.typ", 2, include_str!("../defaults/styles/Page numbers.typ")),
    ("Manuscript.typ", 3, include_str!("../defaults/styles/Manuscript.typ")),
    ("Inclusion titles.typ", 2, include_str!("../defaults/styles/Inclusion titles.typ")),
    ("Paperback.look", 2, include_str!("../defaults/styles/Paperback.look")),
    ("Manuscript.look", 2, include_str!("../defaults/styles/Manuscript.look")),
    ("A4 draft.look", 2, include_str!("../defaults/styles/A4 draft.look")),
    ("elements/part.typ", 2, include_str!("../defaults/styles/elements/part.typ")),
    ("elements/scene-break.typ", 2, include_str!("../defaults/styles/elements/scene-break.typ")),
    ("elements/epigraph.typ", 2, include_str!("../defaults/styles/elements/epigraph.typ")),
    ("elements/block-text.typ", 2, include_str!("../defaults/styles/elements/block-text.typ")),
    ("elements/dedication.typ", 2, include_str!("../defaults/styles/elements/dedication.typ")),
];

#[derive(Serialize, serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Style,
    Look,
    StoryElement,
}

/// One file in the library, as read from it.
#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "LibraryItem")]
pub struct Item {
    pub kind: Kind,
    /// What the Work refers to it by: the file's name without its extension (for a Story
    /// element, also the name of its function).
    pub name: String,
    /// Its name as the header gives it ("Scene break"), or `name`.
    pub title: String,
    /// Inside the Vault: `styles/Book text.typ`.
    pub path: String,
    /// The header's other lines.
    pub description: String,
    /// What's wrong with it, if anything (it's still listed).
    pub problems: Vec<String>,
    /// A Story element's "Written as", "Shown as" and ".docx" lines (no ".docx" line: its text
    /// is paragraphs in a style of its own).
    pub written_as: Option<String>,
    pub shown_as: Option<String>,
    pub docx: Option<String>,
    /// A Look's Styles, in stack order.
    pub styles: Vec<String>,
}

/// A Conflict copy of a library file: kept until the Author picks a version.
#[derive(Serialize, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Conflict {
    pub path: String,
    pub copy: String,
}

#[derive(Serialize, Debug, Default, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Library {
    pub items: Vec<Item>,
    pub conflicts: Vec<Conflict>,
    /// The built-in Story elements' names: every Work has them.
    pub built_in: Vec<String>,
}

use crate::err;

/// A path inside the Vault as the Author sees it: `styles/elements/part.typ`.
fn relative(root: &Path, path: &Path) -> String {
    let relative = path.strip_prefix(root).unwrap_or(path);
    relative.components().map(|c| c.as_os_str().to_string_lossy()).collect::<Vec<_>>().join("/")
}

/// Every file under `styles/`.
fn files(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut stack = vec![root.join(FOLDER)];
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            match entry.file_type() {
                Ok(t) if t.is_dir() => stack.push(path),
                Ok(t) if t.is_file() => found.push(path),
                _ => {}
            }
        }
    }
    found.sort();
    found
}

/// What the library's files are now, cheaply: if it changes, something in it changed.
pub fn stamp(root: &Path) -> Vec<(PathBuf, Option<crate::stamps::Stamp>)> {
    crate::stamps::file_stamps(files(root))
}

/// The header: the comment lines at the top of a file, without their `//`.
fn header(text: &str) -> Vec<&str> {
    text.lines()
        .map(str::trim)
        .take_while(|line| line.starts_with("//"))
        .map(|line| line.trim_start_matches('/').trim())
        .collect()
}

/// The header line that gives a file's title: "Style: Book text".
fn label(kind: Kind) -> &'static str {
    match kind {
        Kind::Style => "Style:",
        Kind::Look => "Look:",
        Kind::StoryElement => "Story element:",
    }
}

fn what(kind: Kind) -> &'static str {
    match kind {
        Kind::Style => "Style",
        Kind::Look => "Look",
        Kind::StoryElement => "Story element",
    }
}

/// A Story element's name is its function's: letters, digits and `-`, starting with a letter.
pub fn is_element_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_lowercase())
        && chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !name.ends_with('-')
}

/// Reads one library file. `None` if it isn't one (some other file in `styles/`).
fn read_item(root: &Path, path: &Path, text: &str) -> Option<Item> {
    let ext = path.extension()?.to_str()?;
    let name = path.file_stem()?.to_str()?.to_string();
    let in_elements = path.parent().is_some_and(|p| p == root.join(FOLDER).join(ELEMENTS));
    let in_top = path.parent().is_some_and(|p| p == root.join(FOLDER));
    let kind = match (ext, in_top, in_elements) {
        ("typ", true, _) => Kind::Style,
        ("look", true, _) => Kind::Look,
        ("typ", _, true) => Kind::StoryElement,
        _ => return None,
    };
    let lines = header(text);
    let label = label(kind);
    let mut item = Item {
        kind, title: name.clone(), name, path: relative(root, path),
        description: String::new(), problems: Vec::new(),
        written_as: None, shown_as: None, docx: None, styles: Vec::new(),
    };
    let mut description = Vec::new();
    for line in lines {
        let field = |key: &str| line.strip_prefix(key).map(|v| v.trim().to_string());
        if let Some(title) = field(label) {
            item.title = title;
        } else if let (Kind::StoryElement, Some(v)) = (kind, field("Written as:")) {
            item.written_as = Some(v);
        } else if let (Kind::StoryElement, Some(v)) = (kind, field("Shown as:")) {
            item.shown_as = Some(v);
        } else if let (Kind::StoryElement, Some(v)) = (kind, field(".docx:")) {
            item.docx = Some(v);
        } else if !line.is_empty() && !line.starts_with("One Style per line") {
            description.push(line);
        }
    }
    item.description = description.join(" ");
    match kind {
        Kind::Look => {
            item.styles = look_styles(text);
            if item.styles.is_empty() {
                item.problems.push("lists no Styles".into());
            }
        }
        Kind::StoryElement => {
            if !is_element_name(&item.name) {
                item.problems.push("its file name must be the function's name: small letters, digits and -, starting with a letter".into());
            } else if !defines(text, &item.name) {
                item.problems.push(format!("doesn't define #{}", item.name));
            }
            match item.shown_as.as_deref() {
                Some(v) if SHOWN_AS.contains(&v) => {}
                Some(v) => item.problems.push(format!("\"Shown as: {v}\" should be chip or block")),
                None => item.problems.push("has no \"Shown as:\" line (chip or block)".into()),
            }
            if let Some(v) = item.docx.as_deref().filter(|v| !ROLES.contains(v)) {
                item.problems.push(format!("\".docx: {v}\" should be one of: {} (or no such line, for paragraphs in a style of its own)", ROLES.join(", ")));
            }
        }
        Kind::Style => {}
    }
    // Its `/* .docx */` translations, for a Style or a Story element (ADR 0016).
    if kind != Kind::Look {
        item.problems.extend(typst_docx::translate::problems(text).into_iter().map(|p| format!("its .docx translations, {p}")));
    }
    Some(item)
}

/// A Look's Styles, in stack order: its lines that aren't comments.
pub fn look_styles(text: &str) -> Vec<String> {
    text.lines().map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with("//"))
        .map(str::to_string)
        .collect()
}

/// The built-in Story elements: the ones the app ships, which every Work has.
pub fn built_in_elements() -> impl Iterator<Item = (&'static str, &'static str)> {
    DEFAULTS.iter().filter_map(|(path, _, text)| Some((path.strip_prefix("elements/")?.strip_suffix(".typ")?, *text)))
}

/// Does the file define a function (or value) called `name`?
fn defines(text: &str, name: &str) -> bool {
    text.lines().map(str::trim).any(|line| {
        line.strip_prefix("#let ").map(str::trim_start)
            .and_then(|rest| rest.strip_prefix(name))
            .is_some_and(|rest| rest.starts_with('(') || rest.trim_start().starts_with('='))
    })
}

/// Everything in the library, and the Conflict copies waiting for the Author.
pub fn list(root: &Path) -> Library {
    let mut library = Library { built_in: built_in_elements().map(|(name, _)| name.to_string()).collect(), ..Library::default() };
    for path in files(root) {
        if let Some(main) = conflicts::main_of(&path) {
            library.conflicts.push(Conflict { path: relative(root, &main), copy: relative(root, &path) });
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        if let Some(item) = read_item(root, &path, &text) {
            library.items.push(item);
        }
    }
    // A Look naming a Style the library doesn't have.
    let styles: Vec<String> = library.items.iter().filter(|i| i.kind == Kind::Style).map(|i| i.name.clone()).collect();
    for look in library.items.iter_mut().filter(|i| i.kind == Kind::Look) {
        for missing in look.styles.iter().filter(|s| !styles.contains(s)) {
            look.problems.push(format!("names a Style the library doesn't have: {missing}"));
        }
    }
    library.items.sort_by_key(|i| (i.kind as u8, i.title.to_lowercase()));
    library.conflicts.sort_by(|a, b| a.copy.cmp(&b.copy));
    library
}

/// A library file's place on disk, from its path inside the Vault. The path comes from the
/// interface, so it must stay inside `styles/` and name a library file.
pub fn file(root: &Path, path: &str) -> Result<PathBuf, String> {
    let relative = Path::new(path);
    let inside = relative.components().all(|c| matches!(c, Component::Normal(_)))
        && relative.components().next().is_some_and(|c| c.as_os_str() == FOLDER);
    let ext_ok = relative.extension().is_some_and(|e| e == "typ" || e == "look");
    if !inside || !ext_ok {
        return Err(format!("{path} isn't a file in the Style library."));
    }
    Ok(root.join(relative))
}

pub fn read(root: &Path, path: &str) -> Result<String, String> {
    std::fs::read_to_string(file(root, path)?).map_err(err)
}

pub fn write(root: &Path, path: &str, text: &str) -> Result<(), String> {
    let file = file(root, path)?;
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    std::fs::write(file, text).map_err(err)
}

/// A new Story element's details, from the form.
#[derive(serde::Deserialize, Debug, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct NewElement {
    pub title: String,
    pub shown_as: String,
    /// Its role in a `.docx` (`docx::ROLES`), or empty for paragraphs in a style of its own.
    pub docx: String,
    pub description: String,
}

/// Makes a new Style, Look or Story element with a correct header and a starting point, and
/// returns its path. Never overwrites a file.
pub fn create(root: &Path, kind: Kind, name: &str, element: Option<NewElement>) -> Result<String, String> {
    let name = name.trim();
    let (path, text) = match kind {
        Kind::Style | Kind::Look => {
            if name.is_empty() || name.chars().count() > 100 || name.starts_with('.')
                || name.contains(['/', '\\', ':', '*', '?', '"', '<', '>', '|']) {
                return Err("A name needs 1 to 100 characters, without / \\ : * ? \" < > |.".into());
            }
            if kind == Kind::Style {
                (format!("{FOLDER}/{name}.typ"), format!("// Style: {name}\n// What this Style does, in a line.\n\n"))
            } else {
                (format!("{FOLDER}/{name}.look"), format!(
                    "// Look: {name}\n// What this Look is for, in a line.\n// One Style per line. When two Styles set the same thing, the one further down wins.\n\n"))
            }
        }
        Kind::StoryElement => {
            let Some(e) = element else { return Err("A Story element needs its details.".into()) };
            if !is_element_name(name) {
                return Err("A Story element's name is how it's written after #: small letters, digits and -, starting with a letter (e.g. dream or radio-message).".into());
            }
            if !SHOWN_AS.contains(&e.shown_as.as_str()) || !(e.docx.is_empty() || ROLES.contains(&e.docx.as_str())) {
                return Err("Pick how it's shown and what a .docx does with it.".into());
            }
            let title = if e.title.trim().is_empty() { name.to_string() } else { e.title.trim().to_string() };
            let description = e.description.trim().replace('\n', " ");
            // A block stands on its own lines; a chip sits inside a line. Either way it labels
            // what it makes, so a Style can restyle it with `show <name>: …`.
            let body = if e.shown_as == "block" {
                format!("#let {name}(body) = [#block(width: 100%, above: 1.4em, below: 1.4em, body) <{name}>]\n")
            } else {
                format!("#let {name}(body) = [#box(body) <{name}>]\n")
            };
            let role = if e.docx.is_empty() { String::new() } else { format!("// .docx: {}\n", e.docx) };
            (format!("{FOLDER}/{ELEMENTS}/{name}.typ"), format!(
                "// Story element: {title}\n// Written as: #{name}[…]\n// Shown as: {}\n{role}// {}\n\n{body}",
                e.shown_as, if description.is_empty() { "What it's for, in a line." } else { &description }))
        }
    };
    let file = file(root, &path)?;
    if file.exists() {
        return Err(format!("{path} already exists."));
    }
    write(root, &path, &text)?;
    Ok(path)
}

/// Gives a library file a new title: the name the app shows for it. The file keeps its name,
/// which is what Works and Looks find it by, so nothing that uses it loses it, and a Story
/// element is still written as before (`#scene-break()`).
pub fn retitle(root: &Path, path: &str, title: &str) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 100 || title.contains(['\n', '\r']) {
        return Err("A name needs 1 to 100 characters, on one line.".into());
    }
    let file = file(root, path)?;
    let text = std::fs::read_to_string(&file).map_err(err)?;
    let item = read_item(root, &file, &text).ok_or_else(|| format!("{path} isn't a file in the Style library."))?;
    let taken = list(root).items.iter()
        .any(|i| i.kind == item.kind && i.path != item.path && i.title.to_lowercase() == title.to_lowercase());
    if taken {
        return Err(format!("There's already a {} called {title}.", what(item.kind)));
    }
    // The header's title line becomes the new one; a file without one gets it as its first line.
    let label = label(item.kind);
    let mut out = String::with_capacity(text.len() + title.len());
    let mut in_header = true;
    let mut done = false;
    for line in text.split_inclusive('\n') {
        let bare = line.trim();
        in_header &= bare.starts_with("//");
        if in_header && !done && bare.trim_start_matches('/').trim().starts_with(label) {
            let ending = &line[line.trim_end_matches(['\r', '\n']).len()..];
            out.push_str(&format!("// {label} {title}{ending}"));
            done = true;
        } else {
            out.push_str(line);
        }
    }
    if !done {
        out = format!("// {label} {title}\n{out}");
    }
    std::fs::write(file, out).map_err(err)
}

/// Moves a library file into the Vault's trash folder (`trash`), at the same place inside it
/// (`.trash/styles/…`), so it's never lost outright; as "Book text (2).typ" if that's taken.
/// Works that recorded it keep their own copy. The built-in Story elements stay: every Work
/// has them.
pub fn trash(root: &Path, trash: &Path, path: &str) -> Result<(), String> {
    let file = file(root, path)?;
    if !file.exists() {
        return Err(format!("{path} isn't in the Style library any more."));
    }
    let element = path.strip_prefix(&format!("{FOLDER}/{ELEMENTS}/")).and_then(|n| n.strip_suffix(".typ"));
    if let Some(name) = element.filter(|name| built_in_elements().any(|(n, _)| n == *name)) {
        return Err(format!("#{name} is built in: every Work has it, so it can't be removed. It can be changed, though."));
    }
    to_trash(trash, &file, path)
}

/// Moves `file` (at `path` in the Vault) into the trash folder, under the same folders, with a
/// number added if the trash already has one by that name.
fn to_trash(trash: &Path, file: &Path, path: &str) -> Result<(), String> {
    let relative = Path::new(path);
    let stem = relative.file_stem().and_then(|s| s.to_str()).unwrap_or("file");
    let ext = relative.extension().and_then(|s| s.to_str()).unwrap_or("typ");
    let dir = trash.join(relative.parent().unwrap_or(Path::new(FOLDER)));
    let mut target = dir.join(format!("{stem}.{ext}"));
    let mut n = 2;
    while target.exists() {
        target = dir.join(format!("{stem} ({n}).{ext}"));
        n += 1;
    }
    std::fs::create_dir_all(&dir).map_err(err)?;
    std::fs::rename(file, &target).map_err(err)
}

/// Which version to keep when a library file has a Conflict copy.
#[derive(serde::Deserialize, Debug, Clone, Copy, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum Keep {
    /// The file as it is: the copy is deleted.
    Main,
    /// The copy: it replaces the file.
    Copy,
}

pub fn resolve(root: &Path, copy: &str, keep: Keep) -> Result<(), String> {
    let copy_file = file(root, copy)?;
    let main = conflicts::main_of(&copy_file).ok_or_else(|| format!("{copy} isn't a Conflict copy."))?;
    match keep {
        Keep::Main => std::fs::remove_file(&copy_file).map_err(err),
        Keep::Copy => std::fs::rename(&copy_file, &main).map_err(err),
    }
}

/// Writes the defaults the Vault has never had. `had(path)` says whether `vault.db` records
/// one as written already; the paths returned are the ones to record now (including any whose
/// file the Author had already made, which is left as it is).
pub fn write_defaults(root: &Path, had: impl Fn(&str) -> bool) -> Result<Vec<&'static str>, String> {
    let mut written = Vec::new();
    for &(path, _, text) in DEFAULTS {
        if had(path) {
            continue;
        }
        let file = root.join(FOLDER).join(path);
        if !file.exists() {
            if let Some(dir) = file.parent() {
                std::fs::create_dir_all(dir).map_err(err)?;
            }
            std::fs::write(&file, lf(text)).map_err(err)?;
        }
        written.push(path);
    }
    Ok(written)
}

/// The same text, whatever its line endings (a checkout or an editor on Windows).
fn same_text(a: &str, b: &str) -> bool {
    lf(a) == lf(b)
}

/// `text` with LF line endings. A default is written into the Vault like this, so every Device
/// writes the same bytes whatever line endings its build was checked out with.
fn lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// Puts one default (`path` in `styles/`) back as this app version ships it: the file there, if
/// it differs, goes to the trash folder first. Whether anything was written.
fn put_back(root: &Path, trash: &Path, path: &str, text: &str) -> Result<bool, String> {
    let file = root.join(FOLDER).join(path);
    match std::fs::read_to_string(&file) {
        Ok(now) if same_text(&now, text) => return Ok(false),
        Ok(_) => to_trash(trash, &file, &format!("{FOLDER}/{path}"))?,
        Err(_) if file.exists() => return Err(format!("{FOLDER}/{path} can't be read, so it's left as it is.")),
        Err(_) => {}
    }
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(err)?;
    }
    std::fs::write(&file, lf(text)).map_err(err)?;
    Ok(true)
}

/// Puts every default back as this app version ships it, when the Author asks: one that's
/// missing is written again, and one that differs is first moved to the trash folder, so
/// nothing is lost. The Author's own files are left alone. Returns the paths (as in `styles/`)
/// it wrote; a default that's already the same isn't among them.
pub fn restore_defaults(root: &Path, trash: &Path) -> Result<Vec<&'static str>, String> {
    let mut restored = Vec::new();
    for &(path, _, text) in DEFAULTS {
        if put_back(root, trash, path, text)? {
            restored.push(path);
        }
    }
    Ok(restored)
}

/// A newer version of a default than the Vault was given, offered to the Author (ADR 0012).
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    /// Its file, as library items give theirs (`styles/Manuscript.typ`).
    pub path: String,
    pub kind: Kind,
    /// The name the Vault's copy goes by.
    pub title: String,
}

/// A default by its path in the Vault (`styles/…`): its path in `styles/`, version and text.
fn default_at(path: &str) -> Option<(&'static str, u32, &'static str)> {
    let inside = path.strip_prefix(&format!("{FOLDER}/"))?;
    DEFAULTS.iter().copied().find(|(p, _, _)| *p == inside)
}

/// The defaults with a newer version than `recorded(path)` (what `vault.db` says the Vault was
/// last given), to offer; and those it can simply record as given, being the same already.
/// One the Vault never had is `write_defaults`'s, and one the Author deleted stays deleted.
pub fn newer_defaults(root: &Path, recorded: impl Fn(&str) -> Option<u32>) -> (Vec<Offer>, Vec<(&'static str, u32)>) {
    let (mut offers, mut same) = (Vec::new(), Vec::new());
    let items = list(root).items;
    for &(path, version, text) in DEFAULTS {
        if recorded(path).is_none_or(|r| r >= version) {
            continue;
        }
        let Ok(now) = std::fs::read_to_string(root.join(FOLDER).join(path)) else { continue };
        if same_text(&now, text) {
            same.push((path, version));
            continue;
        }
        let at = format!("{FOLDER}/{path}");
        if let Some(item) = items.iter().find(|i| i.path == at) {
            offers.push(Offer { path: at, kind: item.kind, title: item.title.clone() });
        }
    }
    (offers, same)
}

/// A line of a comparison between the Vault's copy of a default and the newer one.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "CompareLine")]
pub struct Line {
    pub kind: LineKind,
    pub text: String,
}

/// Which of the two versions a compared line is in.
#[derive(Serialize, Clone, Copy, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub enum LineKind {
    /// Both.
    Same,
    /// Only the Vault's copy.
    Mine,
    /// Only the newer one.
    Newer,
}

/// The Vault's copy of the default at `path` (`styles/…`) against the one this app ships, line
/// by line.
pub fn compare_default(root: &Path, path: &str) -> Result<Vec<Line>, String> {
    let (_, _, text) = default_at(path).ok_or_else(|| format!("{path} isn't one of the app's defaults."))?;
    let mine = lf(&std::fs::read_to_string(file(root, path)?).map_err(err)?);
    let newer = lf(text);
    let diff = similar::TextDiff::from_lines(&mine, &newer);
    Ok(diff.iter_all_changes().map(|c| Line {
        kind: match c.tag() {
            similar::ChangeTag::Equal => LineKind::Same,
            similar::ChangeTag::Delete => LineKind::Mine,
            similar::ChangeTag::Insert => LineKind::Newer,
        },
        text: c.value().trim_end_matches('\n').to_string(),
    }).collect())
}

/// Uses the newer version of the default at `path` (`styles/…`): the Vault's copy goes to the
/// trash folder. Returns its path in `styles/` and version, to record.
pub fn use_newer(root: &Path, trash: &Path, path: &str) -> Result<(&'static str, u32), String> {
    let (inside, version, text) = default_at(path).ok_or_else(|| format!("{path} isn't one of the app's defaults."))?;
    put_back(root, trash, inside, text)?;
    Ok((inside, version))
}

/// The default at `path` (`styles/…`) as this app ships it: its path in `styles/` and version,
/// to record when the Author keeps their own.
pub fn shipped(path: &str) -> Result<(&'static str, u32), String> {
    default_at(path).map(|(p, v, _)| (p, v)).ok_or_else(|| format!("{path} isn't one of the app's defaults."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::typeset::Typesetter;

    fn library(dir: &Path) -> Library {
        write_defaults(dir, |_| false).unwrap();
        list(dir)
    }

    #[test]
    fn the_defaults_are_listed_without_problems() {
        let dir = tempfile::tempdir().unwrap();
        let lib = library(dir.path());
        assert_eq!(lib.items.len(), DEFAULTS.len());
        for item in &lib.items {
            assert!(item.problems.is_empty(), "{}: {:?}", item.path, item.problems);
            assert!(!item.description.is_empty(), "{} has no description", item.path);
        }
        let paperback = lib.items.iter().find(|i| i.name == "Paperback").unwrap();
        assert_eq!(paperback.kind, Kind::Look);
        assert_eq!(paperback.styles, ["Paperback page", "Book text", "Chapter openings", "Page numbers", "Inclusion titles"]);
        let scene = lib.items.iter().find(|i| i.name == "scene-break").unwrap();
        assert_eq!((scene.kind, scene.title.as_str()), (Kind::StoryElement, "Scene break"));
        assert_eq!((scene.shown_as.as_deref(), scene.docx.as_deref()), (Some("chip"), None));
        let part = lib.items.iter().find(|i| i.name == "part").unwrap();
        assert_eq!(part.docx.as_deref(), Some("heading above chapters"));
        assert_eq!(scene.path, "styles/elements/scene-break.typ");
    }

    /// Every default Look, with every default Story element, compiles, and a Style can restyle
    /// a Story element by its label.
    #[test]
    fn the_defaults_compile() {
        let dir = tempfile::tempdir().unwrap();
        let lib = library(dir.path());
        let read = |item: &Item| std::fs::read_to_string(dir.path().join(&item.path)).unwrap();
        let elements: String = lib.items.iter().filter(|i| i.kind == Kind::StoryElement).map(read).collect();
        let text = "#dedication[For M.]\n\n#part[Book One]\n\n= The Long Night\n\n#epigraph[The night is long. \\ — Someone]\n\n\
            The rain had _stopped_.\n\n#scene-break()\n\n#block-text[Dear Anna,\n\nCome home.]\n\nShe went.";
        for look in lib.items.iter().filter(|i| i.kind == Kind::Look) {
            let styles: String = look.styles.iter()
                .map(|s| read(lib.items.iter().find(|i| i.kind == Kind::Style && &i.name == s).unwrap()))
                .collect();
            let source = format!("{elements}\n{styles}\n#show <epigraph>: set text(fill: red)\n{text}");
            let mut t = Typesetter::new(false);
            let compiled = t.compile("Rain", Path::new("no-fonts"), &Default::default(), wrtier::typst_body::TypstBody::plain(&source));
            assert!(compiled.errors.is_empty(), "{}: {:?}", look.name, compiled.errors);
            assert!(compiled.warnings.is_empty(), "{}: {:?}", look.name, compiled.warnings);
            // The dedication's page, the Part's, and the Chapter's.
            assert_eq!(compiled.pages.len(), 3, "{}", look.name);
        }
    }

    #[test]
    fn defaults_are_written_with_lf_line_endings() {
        let dir = tempfile::tempdir().unwrap();
        write_defaults(dir.path(), |_| false).unwrap();
        for (path, _, _) in DEFAULTS {
            let bytes = std::fs::read(dir.path().join(FOLDER).join(path)).unwrap();
            assert!(!bytes.contains(&b'\r'), "{path} was written with CR");
        }
    }

    #[test]
    fn defaults_are_written_once_and_never_over_the_authors_files() {
        let dir = tempfile::tempdir().unwrap();
        let mine = dir.path().join("styles/Book text.typ");
        std::fs::create_dir_all(mine.parent().unwrap()).unwrap();
        std::fs::write(&mine, "// Style: Book text\n// Mine.\n").unwrap();
        let written = write_defaults(dir.path(), |_| false).unwrap();
        assert_eq!(written.len(), DEFAULTS.len(), "every default is recorded, mine included");
        assert_eq!(std::fs::read_to_string(&mine).unwrap(), "// Style: Book text\n// Mine.\n");
        // Deleted after being written once: it doesn't come back.
        std::fs::remove_file(dir.path().join("styles/A4 page.typ")).unwrap();
        assert!(write_defaults(dir.path(), |p| written.contains(&p)).unwrap().is_empty());
        assert!(!dir.path().join("styles/A4 page.typ").exists());
    }

    #[test]
    fn restoring_puts_the_defaults_back_and_the_changed_ones_in_the_trash() {
        let dir = tempfile::tempdir().unwrap();
        let trash = dir.path().join(".trash");
        write_defaults(dir.path(), |_| false).unwrap();
        let styles = dir.path().join(FOLDER);
        std::fs::write(styles.join("Book text.typ"), "// Style: Book text\n// Mine.\n").unwrap();
        std::fs::remove_file(styles.join("elements/epigraph.typ")).unwrap();
        std::fs::write(styles.join("Mine.typ"), "// Style: Mine\n").unwrap();
        // Only line endings differ: the same.
        let crlf = lf(DEFAULTS.iter().find(|(p, _, _)| *p == "A4 page.typ").unwrap().2).replace('\n', "\r\n");
        std::fs::write(styles.join("A4 page.typ"), &crlf).unwrap();

        let restored = restore_defaults(dir.path(), &trash).unwrap();
        assert_eq!(restored, ["Book text.typ", "elements/epigraph.typ"]);
        for (path, _, text) in DEFAULTS.iter().filter(|(p, _, _)| *p != "A4 page.typ") {
            assert_eq!(std::fs::read_to_string(styles.join(path)).unwrap(), lf(text), "{path}");
        }
        assert_eq!(std::fs::read_to_string(trash.join("styles/Book text.typ")).unwrap(), "// Style: Book text\n// Mine.\n");
        assert!(!trash.join("styles/elements/epigraph.typ").exists(), "nothing to keep of a missing one");
        assert_eq!(std::fs::read_to_string(styles.join("Mine.typ")).unwrap(), "// Style: Mine\n", "the Author's own stay");
        assert_eq!(std::fs::read_to_string(styles.join("A4 page.typ")).unwrap(), crlf, "left as it was");
        assert!(restore_defaults(dir.path(), &trash).unwrap().is_empty(), "nothing more to do");
    }

    /// Each default as it was at its version, by a fingerprint of its text (FNV-1a, `\n` line
    /// endings). Changing a default means raising its version and pinning its new fingerprint
    /// here, or Vaults with the old one would never be offered the new.
    const PINNED: &[(&str, u32, u64)] = &[
        ("Paperback page.typ", 2, 0x4020b0b18b3971e9),
        ("A4 page.typ", 2, 0x61193b0b45b1f5a2),
        ("Book text.typ", 4, 0x404dd0443159d470),
        ("Chapter openings.typ", 2, 0x8d578bd6c0b9eade),
        ("Page numbers.typ", 2, 0x8229b16f4a5a8464),
        ("Manuscript.typ", 3, 0x838c79974e9e08a5),
        ("Inclusion titles.typ", 2, 0x0faf0b2b87be25e2),
        ("Paperback.look", 2, 0x7afdbf321c56dc75),
        ("Manuscript.look", 2, 0xd39154534bcfefe8),
        ("A4 draft.look", 2, 0xfab82f5f2f68c6a9),
        ("elements/part.typ", 2, 0x19bc81f4c5b6fa31),
        ("elements/scene-break.typ", 2, 0xb038af37ed27db1d),
        ("elements/epigraph.typ", 2, 0xcd37cd1ea6c460ba),
        ("elements/block-text.typ", 2, 0xced392474f494742),
        ("elements/dedication.typ", 2, 0xd956417df4a3647f),
    ];

    #[test]
    fn a_changed_default_has_a_new_version() {
        let fingerprint = |text: &str| text.replace("\r\n", "\n").bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
        assert_eq!(PINNED.len(), DEFAULTS.len(), "every default is pinned");
        for &(path, version, text) in DEFAULTS {
            let &(_, pinned_version, pinned) = PINNED.iter().find(|(p, _, _)| *p == path).unwrap_or_else(|| panic!("{path} isn't pinned"));
            let now = fingerprint(text);
            assert!(version >= pinned_version, "{path}: a version only goes up");
            assert!(now == pinned || version > pinned_version,
                "{path} changed: raise its version to {} in DEFAULTS and pin ({path:?}, {}, {now:#018x}) here", pinned_version + 1, pinned_version + 1);
            assert!(now == pinned, "{path}: pin its new version here: ({path:?}, {version}, {now:#018x})");
        }
    }

    #[test]
    fn problems_are_reported_not_hidden() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "styles/Odd.look", "// Look: Odd\nBook text\nNo such style\n").unwrap();
        write(dir.path(), "styles/elements/dream.typ", "// Story element: Dream\n// Shown as: bubble\n// .docx: centred #\n#let sleep(body) = body\n").unwrap();
        write(dir.path(), "styles/Book text.typ", "#set text(size: 11pt)\n").unwrap();
        let lib = list(dir.path());
        let odd = lib.items.iter().find(|i| i.name == "Odd").unwrap();
        assert_eq!(odd.problems, ["names a Style the library doesn't have: No such style"]);
        let dream = lib.items.iter().find(|i| i.name == "dream").unwrap();
        assert!(dream.problems.iter().any(|p| p.contains("doesn't define #dream")));
        assert!(dream.problems.iter().any(|p| p.contains("bubble")));
        assert!(dream.problems.iter().any(|p| p.contains("\".docx: centred #\" should be one of")), "v1's values are gone");
        // A Style's hand-written .docx translations are checked too.
        write(dir.path(), "styles/Wordy.typ", "// Style: Wordy
// Mine.
#set text(size: 12pt)
/* .docx
Normal: <w:sz w:val=\"24\"/>
Epigraph: <w:wobble/>
*/
").unwrap();
        let wordy = list(dir.path()).items.into_iter().find(|i| i.name == "Wordy").unwrap();
        assert_eq!(wordy.problems, ["its .docx translations, line 6: <w:wobble> isn't a paragraph or text property Word knows"]);
    }

    #[test]
    fn new_story_elements_are_correct_from_the_start() {
        let dir = tempfile::tempdir().unwrap();
        let path = create(dir.path(), Kind::StoryElement, "dream", Some(NewElement {
            title: "Dream".into(), shown_as: "block".into(), docx: String::new(), description: "A dream.".into(),
        })).unwrap();
        assert_eq!(path, "styles/elements/dream.typ");
        let lib = list(dir.path());
        let dream = &lib.items[0];
        assert!(dream.problems.is_empty(), "{:?}", dream.problems);
        assert_eq!(dream.written_as.as_deref(), Some("#dream[…]"));
        assert_eq!(dream.docx, None, "no role: paragraphs in a style of its own");
        // It compiles, and a Style can restyle it by its label.
        let source = format!("{}\n#show <dream>: set text(style: \"italic\")\n#dream[I was falling.]", read(dir.path(), &path).unwrap());
        assert!(Typesetter::new(false).compile("Rain", Path::new("x"), &Default::default(), wrtier::typst_body::TypstBody::plain(&source)).errors.is_empty());
        // Never over an existing file, and only sensible names.
        assert!(create(dir.path(), Kind::StoryElement, "dream", Some(NewElement {
            title: String::new(), shown_as: "chip".into(), docx: "left out".into(), description: String::new(),
        })).is_err());
        assert!(create(dir.path(), Kind::StoryElement, "Dream Sequence", None).is_err());
        assert!(create(dir.path(), Kind::Style, "../escape", None).is_err());
        assert_eq!(create(dir.path(), Kind::Look, "Large print", None).unwrap(), "styles/Large print.look");
    }

    #[test]
    fn conflict_copies_wait_for_the_author() {
        let dir = tempfile::tempdir().unwrap();
        write(dir.path(), "styles/A4 page.typ", "// Style: A4 page\n// Mine.\n").unwrap();
        let copy = "styles/A4 page.sync-conflict-20261107-101500-ABCDEFG.typ";
        write(dir.path(), copy, "// Style: A4 page\n// Theirs.\n").unwrap();
        let lib = list(dir.path());
        assert_eq!(lib.items.len(), 1, "the copy isn't listed as a Style of its own");
        assert_eq!(lib.conflicts, [Conflict { path: "styles/A4 page.typ".into(), copy: copy.into() }]);
        resolve(dir.path(), copy, Keep::Copy).unwrap();
        assert!(read(dir.path(), "styles/A4 page.typ").unwrap().contains("Theirs"));
        assert!(list(dir.path()).conflicts.is_empty());
    }

    #[test]
    fn only_library_files_can_be_read_or_written() {
        let dir = tempfile::tempdir().unwrap();
        assert!(file(dir.path(), "styles/Book text.typ").is_ok());
        assert!(file(dir.path(), "styles/../vault.db").is_err());
        assert!(file(dir.path(), "Rain.typ").is_err());
        assert!(file(dir.path(), "styles/notes.txt").is_err());
    }

    #[test]
    fn a_new_title_keeps_the_file_name_so_nothing_loses_it() {
        let dir = tempfile::tempdir().unwrap();
        library(dir.path());
        retitle(dir.path(), "styles/Book text.typ", "Body text").unwrap();
        let lib = list(dir.path());
        let item = lib.items.iter().find(|i| i.path == "styles/Book text.typ").unwrap();
        assert_eq!((item.name.as_str(), item.title.as_str()), ("Book text", "Body text"));
        // The Looks still find it, and the rest of the file is as it was.
        assert!(lib.items.iter().all(|i| i.problems.is_empty()), "{:?}", lib.items);
        let text = read(dir.path(), "styles/Book text.typ").unwrap();
        assert!(text.starts_with("// Style: Body text\n// Book typography"), "{text}");
        // A Story element keeps how it's written.
        retitle(dir.path(), "styles/elements/scene-break.typ", "Section break").unwrap();
        let lib = list(dir.path());
        let element = lib.items.iter().find(|i| i.name == "scene-break").unwrap();
        assert_eq!((element.title.as_str(), element.written_as.as_deref()), ("Section break", Some("#scene-break()")));
        // A file without a title line gets one; titles stay apart within a kind.
        write(dir.path(), "styles/Plain.typ", "#set par(justify: false)\n").unwrap();
        retitle(dir.path(), "styles/Plain.typ", "Ragged right").unwrap();
        assert_eq!(read(dir.path(), "styles/Plain.typ").unwrap(), "// Style: Ragged right\n#set par(justify: false)\n");
        assert!(retitle(dir.path(), "styles/Plain.typ", "body TEXT").is_err());
        assert!(retitle(dir.path(), "styles/Plain.typ", " ").is_err());
        assert!(retitle(dir.path(), "styles/Plain.typ", "Two\nlines").is_err());
    }

    #[test]
    fn removing_puts_the_file_in_the_trash_and_built_in_elements_stay() {
        let dir = tempfile::tempdir().unwrap();
        library(dir.path());
        let bin = dir.path().join(".trash");
        trash(dir.path(), &bin, "styles/Page numbers.typ").unwrap();
        assert!(!dir.path().join("styles/Page numbers.typ").exists());
        assert!(bin.join("styles/Page numbers.typ").exists());
        // The Looks that named it say so.
        let lib = list(dir.path());
        assert!(lib.items.iter().any(|i| i.kind == Kind::Look && i.problems.iter().any(|p| p.contains("Page numbers"))));
        // A second one of the same name doesn't replace the first in the trash.
        write(dir.path(), "styles/Page numbers.typ", "// Style: Page numbers\n").unwrap();
        trash(dir.path(), &bin, "styles/Page numbers.typ").unwrap();
        assert!(bin.join("styles/Page numbers (2).typ").exists());
        write(dir.path(), "styles/elements/dream.typ", "// Story element: Dream\n").unwrap();
        trash(dir.path(), &bin, "styles/elements/dream.typ").unwrap();
        assert!(bin.join("styles/elements/dream.typ").exists());
        assert!(trash(dir.path(), &bin, "styles/elements/part.typ").is_err());
        assert!(dir.path().join("styles/elements/part.typ").exists());
        assert!(trash(dir.path(), &bin, "styles/Nothing.typ").is_err());
        assert!(trash(dir.path(), &bin, "../outside.typ").is_err());
    }
}
