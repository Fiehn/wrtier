//! Which files Device sync carries whole, and what it takes in (ADR 0029): one closed list of
//! kinds, each only in its own folder. Both ends use it: the sender to leave a file out and say
//! why, the receiver because the sender may be lying.

use crate::images::Kind;

/// The newest version of this list. Each kind has the version it was added in; a file of a kind
/// from a newer one is kept as it came and passed on.
pub const LIST_FORMAT: u64 = 1;

/// The folders of files the app knows, at the top of the Vault.
pub const FOLDERS: [&str; 4] = ["styles", "themes", "fonts", "dictionaries"];

/// The files a Dictionary's folder holds.
const DICTIONARY_FILES: [&str; 6] = ["index.aff", "index.dic", "license", "common-words.txt", "common-words-license", "source.json"];

/// A kind of file Device sync carries.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Carried {
    /// A Style, a Story element or a Look.
    Style,
    Theme,
    Font,
    Dictionary,
    /// A Past picture of a Work, named `past/<Work ID>/<file>` wherever the Work is.
    PastPicture,
}

/// How a Past picture's name in Device sync starts. (No folder: a Work's Past pictures are
/// beside it, and it may be in another place on another Device.)
pub const PAST: &str = "past";

impl Carried {
    /// The largest a file of this kind may be, in MiB.
    fn limit_mib(self) -> u64 {
        match self {
            Carried::Style | Carried::Theme => 1,
            Carried::Font | Carried::Dictionary | Carried::PastPicture => LARGEST_MIB,
        }
    }
}

/// The largest any kind may be, in MiB: also the most taken in of a kind this app doesn't know.
const LARGEST_MIB: u64 = 64;

/// Is the file at `path` in the Vault (`/` between its parts), holding `bytes`, one Device sync
/// carries? If not, why, as the Author reads it.
pub fn check(path: &str, bytes: &[u8]) -> Result<(), String> {
    let kind = check_name(path)?;
    check_size(path, bytes.len() as u64)?;
    match kind {
        Carried::Style | Carried::Theme if std::str::from_utf8(bytes).is_err() => Err("not text".into()),
        Carried::Font if !is_font(bytes) => Err("not a font".into()),
        Carried::PastPicture => check_picture(path, bytes),
        // A Dictionary's files may be in an older encoding than UTF-8, so there's nothing to tell.
        _ => Ok(()),
    }
}

/// The most pixels a picture may have, in millions: opened, it takes 4 bytes for each, and a
/// phone has to open it.
const LARGEST_MEGAPIXELS: u64 = 50;

/// Why a picture with too many pixels isn't sent.
pub fn too_many_pixels() -> String {
    format!("larger than {LARGEST_MEGAPIXELS} megapixels")
}

/// Is `bytes` a picture of the kind `name` says, that every Device can open? If not, why.
pub fn check_picture(name: &str, bytes: &[u8]) -> Result<(), String> {
    check_picture_size(bytes.len() as u64)?;
    let kind = Kind::of_bytes(bytes).filter(|kind| Kind::of_name(name) == Some(*kind)).ok_or("not the kind of picture its name says")?;
    if matches!(kind, Kind::Svg | Kind::Pdf) {
        return Ok(()); // drawn at whatever size it's shown
    }
    let size = imagesize::blob_size(bytes).map_err(|_| "a picture that can't be read")?;
    if (size.width as u64).saturating_mul(size.height as u64) > LARGEST_MEGAPIXELS * 1_000_000 {
        return Err(too_many_pixels());
    }
    Ok(())
}

/// `check_picture`, for its size in bytes alone.
pub fn check_picture_size(size: u64) -> Result<(), String> {
    if size > LARGEST_MIB * 1024 * 1024 { Err(format!("larger than {LARGEST_MIB} MiB")) } else { Ok(()) }
}

/// `check`, for the size alone: before anything of the file is read or asked for.
pub fn check_size(path: &str, size: u64) -> Result<(), String> {
    let limit = check_name(path).map_or(LARGEST_MIB, Carried::limit_mib);
    if size > limit * 1024 * 1024 { Err(format!("larger than {limit} MiB")) } else { Ok(()) }
}

/// The kind of the file at `path`, by its place and name; or why Device sync doesn't carry it.
/// A name it allows stays inside the Vault and works on every Device, whatever it runs on.
pub fn check_name(path: &str) -> Result<Carried, String> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.iter().any(|part| !is_safe(part)) {
        return Err("a name that doesn't work on every Device".into());
    }
    let extension = path.rsplit_once('.').map(|(_, e)| e.to_lowercase()).unwrap_or_default();
    match parts.as_slice() {
        ["styles", .., _] if extension == "typ" || extension == "look" => Ok(Carried::Style),
        ["themes", _] if extension == "css" => Ok(Carried::Theme),
        ["fonts", .., _] if ["ttf", "otf", "ttc", "otc"].contains(&extension.as_str()) => Ok(Carried::Font),
        ["dictionaries", code, name] if is_code(code) && DICTIONARY_FILES.contains(name) => Ok(Carried::Dictionary),
        [PAST, _, name] if Kind::of_name(name).is_some() => Ok(Carried::PastPicture),
        _ => Err("not a kind of file Device sync carries".into()),
    }
}

/// May this be the name of a file or folder on every Device? Windows is the strictest.
fn is_safe(part: &str) -> bool {
    use unicode_normalization::UnicodeNormalization;
    const RESERVED: [&str; 4] = ["con", "prn", "aux", "nul"];
    let stem = part.split('.').next().unwrap_or_default().trim_end().to_lowercase();
    let numbered = |of: &str| stem.strip_prefix(of).is_some_and(|n| matches!(n, "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"));
    !part.is_empty()
        && !part.starts_with('.') // hidden; `.` and `..` too
        && !part.ends_with(['.', ' '])
        && !part.contains(['\\', '/', ':', '*', '?', '"', '<', '>', '|'])
        && !part.contains(char::is_control)
        && !RESERVED.contains(&stem.as_str()) && !numbered("com") && !numbered("lpt")
        && part.len() <= 255
        && part.nfc().eq(part.chars())
}

/// A Dictionary's folder is named by its language and region: `da`, `pt-BR`.
fn is_code(code: &str) -> bool {
    code.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

/// More faces than any real collection has: reading a crafted one mustn't take forever.
const MOST_FACES: u32 = 256;

/// A font file (or a collection) whose every face can be read.
fn is_font(bytes: &[u8]) -> bool {
    let faces = ttf_parser::fonts_in_collection(bytes).unwrap_or(1);
    (1..=MOST_FACES).contains(&faces) && (0..faces).all(|i| ttf_parser::Face::parse(bytes, i).is_ok())
}
