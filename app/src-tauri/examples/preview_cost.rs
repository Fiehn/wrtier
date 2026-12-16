//! What the Page preview costs in time and memory under each way of keeping Typst's cache
//! (`.scratch/typesetter-lifetimes/issues/01`). It never asserts anything: it prints tables.
//!
//!     cargo run --release -p wrtier_app --example preview_cost
//!     cargo run --release -p wrtier_app --example preview_cost -- --repeats 5 --novel path\to\pg1342.txt
//!
//! It works as the app does: a Vault in a temporary folder, a generated novel (about 130,000
//! words) and a Collection of 12 short stories, typeset in their Look (Paperback) through
//! `Vault::typeset_input` and the app's own `Typesetter`, with the Device's fonts.
//!
//! Typst's cache (comemo's) is shared by the whole program, so every run starts a process of its
//! own: this program starts itself again (`--run <what> <policy> <time|heap>`) and gathers what
//! each run prints. Heap bytes are counted by a counting allocator, in runs of their own: times
//! are taken from runs that don't count (the allocator only looks at a flag there).

use std::alloc::{GlobalAlloc, Layout, System};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::{exit, Command};
use std::sync::atomic::{AtomicBool, AtomicIsize, Ordering::Relaxed};
use std::time::Instant;

use serde_json::{json, Value};
use typst::syntax::{FileId, RootedPath, Source, VirtualPath, VirtualRoot};
use typst::utils::LazyHash;
use typst::{Library, LibraryExt};
use wrtier::ids::DeviceId;
use wrtier_app_lib::typeset::{self, Cache, Typesetter};
use wrtier_app_lib::vault::{Export, Opened, Vault};
use wrtier_app_lib::work::{Op, Origin};

// ---- Counting heap bytes ----

struct Counting;
/// Counting is on (a heap run): decided before anything else happens, and never changed.
static COUNT: AtomicBool = AtomicBool::new(false);
static HEAP: AtomicIsize = AtomicIsize::new(0);
static PEAK: AtomicIsize = AtomicIsize::new(0);

fn grew(by: isize) {
    let now = HEAP.fetch_add(by, Relaxed) + by;
    PEAK.fetch_max(now, Relaxed);
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc(layout) };
        if !p.is_null() && COUNT.load(Relaxed) {
            grew(layout.size() as isize);
        }
        p
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let p = unsafe { System.alloc_zeroed(layout) };
        if !p.is_null() && COUNT.load(Relaxed) {
            grew(layout.size() as isize);
        }
        p
    }
    unsafe fn dealloc(&self, p: *mut u8, layout: Layout) {
        unsafe { System.dealloc(p, layout) };
        if COUNT.load(Relaxed) {
            HEAP.fetch_sub(layout.size() as isize, Relaxed);
        }
    }
    unsafe fn realloc(&self, p: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let q = unsafe { System.realloc(p, layout, new_size) };
        if !q.is_null() && COUNT.load(Relaxed) {
            grew(new_size as isize - layout.size() as isize);
        }
        q
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

const MB: f64 = 1024.0 * 1024.0;

fn heap() -> isize {
    HEAP.load(Relaxed)
}

/// The peak from here on starts at what's allocated now.
fn reset_peak() {
    PEAK.store(heap(), Relaxed);
}

/// The process's private bytes (committed memory, the allocator's overhead included) now and at
/// its peak, from the system; the same whether or not heap bytes are counted.
#[cfg(windows)]
fn process_memory() -> Option<(u64, u64)> {
    #[repr(C)]
    #[derive(Default)]
    struct Counters {
        cb: u32,
        page_fault_count: u32,
        peak_working_set_size: usize,
        working_set_size: usize,
        quota_peak_paged_pool_usage: usize,
        quota_paged_pool_usage: usize,
        quota_peak_non_paged_pool_usage: usize,
        quota_non_paged_pool_usage: usize,
        pagefile_usage: usize,
        peak_pagefile_usage: usize,
    }
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn GetCurrentProcess() -> isize;
        fn K32GetProcessMemoryInfo(process: isize, counters: *mut Counters, cb: u32) -> i32;
    }
    let mut c = Counters { cb: std::mem::size_of::<Counters>() as u32, ..Counters::default() };
    let ok = unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut c, c.cb) };
    (ok != 0).then_some((c.pagefile_usage as u64, c.peak_pagefile_usage as u64))
}

/// On Linux: the resident set now and at its peak.
#[cfg(not(windows))]
fn process_memory() -> Option<(u64, u64)> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let kb = |key: &str| status.lines().find(|l| l.starts_with(key))?.split_whitespace().nth(1)?.parse::<u64>().ok();
    Some((kb("VmRSS:")? * 1024, kb("VmHWM:")? * 1024))
}

// ---- The Works ----

/// About 130,000 words: 40 Chapters of 36 Paragraphs of about 90 words, each Paragraph on a line
/// of its own (as a new Work's Paragraphs end), with a Gap halfway through each Chapter.
fn generated_novel() -> String {
    novelish(40, 36, 90, 7, "Chapter")
}

/// A short story of about 4,000 words.
fn story(k: usize) -> String {
    novelish(1, 45, 90, 100 + k, &format!("Story {k}"))
}

fn novelish(chapters: usize, paragraphs: usize, words_each: usize, seed: usize, heading: &str) -> String {
    let words = ["the", "rain", "had", "stopped", "and", "she", "walked", "down", "to", "harbour", "where", "boats",
        "lay", "quiet", "under", "a", "grey", "sky", "nobody", "spoke", "of", "it", "afterwards", "although",
        "everyone", "remembered", "lighthouse", "keeper's", "daughter", "carried", "lantern", "across",
        "breakwater", "whispering", "unremarkable", "conversations", "with", "her", "brother", "in", "evening",
        "fishermen", "mended", "their", "nets", "slowly", "while", "gulls", "circled", "overhead", "was",
        "not", "certain", "what", "he", "meant", "by", "that", "extraordinarily", "patient"];
    let mut text = String::new();
    let mut n = seed;
    for chapter in 1..=chapters {
        if chapters == 1 {
            text.push_str(&format!("= {heading}\n"));
        } else {
            text.push_str(&format!("= {heading} {chapter}\n"));
        }
        for paragraph in 0..paragraphs {
            if paragraph == paragraphs / 2 {
                text.push('\n'); // a Gap
            }
            let mut capital = true;
            for w in 0..words_each {
                n = (n * 31 + 17) % 9973;
                let word = words[n % words.len()];
                if capital {
                    let mut c = word.chars();
                    let first = c.next().unwrap().to_ascii_uppercase();
                    text.push(first);
                    text.push_str(c.as_str());
                } else {
                    text.push_str(word);
                }
                capital = n % 13 == 0 || w + 1 == words_each;
                text.push_str(if w + 1 == words_each { "." } else if capital { ". " } else if n % 11 == 0 { ", " } else { " " });
            }
            text.push('\n');
        }
    }
    text
}

/// A Project Gutenberg text (Pride and Prejudice) as a Work's text: the licence stripped, each
/// Paragraph on a line of its own, its chapters as Chapters, and Typst's markup escaped.
fn gutenberg(path: &Path) -> String {
    let raw = std::fs::read_to_string(path).unwrap_or_else(|e| {
        eprintln!("Couldn't read {}: {e}", path.display());
        exit(1);
    });
    let raw = raw.replace("\r\n", "\n");
    let start = raw.find("*** START OF").and_then(|i| raw[i..].find('\n').map(|j| i + j + 1)).unwrap_or(0);
    let end = raw.find("*** END OF").unwrap_or(raw.len());
    let mut text = String::new();
    for block in raw[start..end].split("\n\n") {
        let line = block.split_whitespace().collect::<Vec<_>>().join(" ");
        if line.is_empty() {
            continue;
        }
        let mut escaped = String::with_capacity(line.len());
        for c in line.chars() {
            if "\\#$*_<>@[]`~/=-+".contains(c) {
                escaped.push('\\');
            }
            escaped.push(c);
        }
        if line.to_lowercase().starts_with("chapter ") && line.len() < 20 {
            text.push_str("= ");
        }
        text.push_str(&escaped);
        text.push('\n');
    }
    text
}

/// UTF-16 length, as the editor counts.
fn utf16(s: &str) -> usize {
    s.encode_utf16().count()
}

/// A Vault in a temporary folder with the Works open, and a clock that moves on.
struct Bench {
    _dir: tempfile::TempDir,
    vault: Vault,
    fonts_dir: PathBuf,
    now: u64,
    milestone: String,
    novel_words: usize,
}

const NOVEL: &str = "Novel";
const COLLECTION: &str = "Collection";

impl Bench {
    fn new(novel: &str) -> Bench {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let Ok(Opened::Vault(vault)) = Vault::open(dir.path(), DeviceId(1), true, &dir.path().join(".recovery")) else {
            panic!("couldn't make a Vault");
        };
        let fonts_dir = dir.path().join("fonts");
        let mut b = Bench { _dir: dir, vault, fonts_dir, now: 1_800_000_000_000, milestone: String::new(), novel_words: 0 };
        b.novel_words = novel.split_whitespace().count();
        b.write("Warm-up", "= Warm-up\nA line of justified, hyphenated text in the Look every Work here is in.\n");
        b.write(NOVEL, novel);
        let now = b.tick();
        b.vault.make_milestone(NOVEL, "First draft", now).expect("a Milestone");
        let now = b.tick();
        b.milestone = b.vault.milestones(NOVEL, now).expect("Milestones")[0].id.clone();
        // The Work has moved on since its Milestone.
        b.edit(NOVEL, "A sentence written after the Milestone. ");
        let stories: Vec<String> = (1..=12).map(|k| format!("Stories/Story {k}")).collect();
        for (k, id) in stories.iter().enumerate() {
            b.write(id, &story(k + 1));
            let now = b.tick();
            b.vault.close_work(id, now);
        }
        let now = b.tick();
        b.vault.create_collection(COLLECTION, &stories, now).expect("a Collection");
        let intro = format!("= Introduction\n{}\n", novelish(1, 4, 90, 3, "x").lines().skip(1).collect::<Vec<_>>().join("\n"));
        let now = b.tick();
        b.vault.edit(COLLECTION, vec![Op::Paste { from: 0, to: 0, text: intro }], now).expect("an introduction");
        b
    }

    fn tick(&mut self) -> u64 {
        self.now += 5_000;
        self.vault.tick(self.now);
        self.now
    }

    fn write(&mut self, id: &str, text: &str) {
        let now = self.tick();
        self.vault.create_work(id, now).expect("a new Work");
        let now = self.tick();
        self.vault.edit(id, vec![Op::Paste { from: 0, to: 0, text: text.to_string() }], now).expect("its text");
    }

    /// Types `text` in the Work: in the Novel, early in its 20th Chapter's first Paragraph; in
    /// the Collection, in its introduction.
    fn edit(&mut self, id: &str, typed: &str) {
        let now = self.tick();
        let (text, _) = self.vault.work_text(id, now).expect("its text");
        let near = if id == NOVEL { text.find("= Chapter 20").or_else(|| text.find("= CHAPTER XX.")).unwrap_or(0) }
            else { text.find("= Introduction").unwrap_or(0) };
        let line = near + text[near..].find('\n').map_or(0, |i| i + 1);
        let at = line + text[line..].find(' ').map_or(0, |i| i + 1);
        let at = utf16(&text[..at]);
        self.vault.edit(id, vec![Op::Type { from: at, to: at, text: typed.to_string(), origin: Origin::Input }], now).expect("typing");
    }

    /// Compiles a Work's Page preview as `compile_preview` does (its Milestone's, with `milestone`):
    /// the compile's ms, and its pages.
    fn preview(&mut self, t: &mut Typesetter, id: &str, milestone: bool) -> (f64, usize) {
        let now = self.tick();
        let (body, header) = if milestone {
            self.vault.typeset_input_at(id, &self.milestone, None, now)
        } else {
            self.vault.typeset_input(id, None, now)
        }.expect("its input");
        let key = if milestone { typeset::milestone_key(id, &self.milestone) } else { id.to_string() };
        let start = Instant::now();
        let compiled = t.compile(&key, &self.fonts_dir, &header, body);
        let ms = start.elapsed().as_secs_f64() * 1000.0;
        assert!(compiled.errors.is_empty(), "{key} doesn't typeset: {:?}", compiled.errors);
        (ms, compiled.pages.len())
    }

    /// A PDF Export, as `export_pdf` makes it: the ms it took.
    fn export(&mut self, t: &mut Typesetter, id: &str) -> f64 {
        let now = self.tick();
        let input = self.vault.export_input(id, Export::default(), now).expect("its input");
        let start = Instant::now();
        let pdf = t.export_pdf(&self.fonts_dir, &input.header, input.body, input.date_ms, &input.ident).expect("a PDF");
        assert!(pdf.pages > 0);
        start.elapsed().as_secs_f64() * 1000.0
    }

    /// The fonts loaded and the Look's Styles used once, then Typst's cache emptied: what's
    /// allocated after this is the baseline.
    fn warm_up(&mut self, t: &mut Typesetter) -> isize {
        self.preview(t, "Warm-up", false);
        t.forget("Warm-up");
        comemo::evict(0);
        heap()
    }
}

// ---- One run, in a process of its own ----

/// What a run prints: a line of JSON for each step.
fn emit(step: &str, ms: f64, base: isize, before: isize, extra: Value) {
    let process = process_memory();
    let mut line = json!({
        "step": step, "ms": ms,
        "heap": (heap() - base) as f64 / MB,
        "peak": (PEAK.load(Relaxed) - base) as f64 / MB,
        "grew": (heap() - before) as f64 / MB,
        "private": process.map(|p| p.0 as f64 / MB),
        "peak_private": process.map(|p| p.1 as f64 / MB),
    });
    if let (Value::Object(line), Value::Object(extra)) = (&mut line, extra) {
        line.extend(extra);
    }
    println!("{line}");
}

fn policy(name: &str) -> Cache {
    match name {
        "evict1" => Cache::Evict(1),
        "before-switch" => Cache::EvictBeforeSwitch,
        "evict2" => Cache::Evict(2),
        "evict3" => Cache::Evict(3),
        "not-after-export" => Cache::EvictNotAfterExport,
        "keep" => Cache::Keep,
        _ => panic!("no policy {name}"),
    }
}

/// The scenarios of the issue, in one process: each step's compile time, and the heap after it.
fn scenarios(novel: &str, cache: Cache) {
    let mut b = Bench::new(novel);
    let mut t = Typesetter::default();
    t.set_cache(cache);
    let base = b.warm_up(&mut t);
    let step = |name: &str, f: &mut dyn FnMut() -> f64| {
        let before = heap();
        reset_peak();
        let ms = f();
        emit(name, ms, base, before, json!({}));
    };
    step("cold", &mut || b.preview(&mut t, NOVEL, false).0);
    for _ in 0..5 {
        b.edit(NOVEL, "and ");
        step("warm", &mut || b.preview(&mut t, NOVEL, false).0);
    }
    for round in 0..3 {
        let name = if round == 0 { "Collection, first" } else { "Collection, after the Novel" };
        b.edit(COLLECTION, "and ");
        step(name, &mut || b.preview(&mut t, COLLECTION, false).0);
        b.edit(NOVEL, "and ");
        step("after another Work", &mut || b.preview(&mut t, NOVEL, false).0);
    }
    for _ in 0..2 {
        step("Export (PDF)", &mut || b.export(&mut t, NOVEL));
        b.edit(NOVEL, "and ");
        step("after an Export", &mut || b.preview(&mut t, NOVEL, false).0);
    }
    step("Milestone preview", &mut || b.preview(&mut t, NOVEL, true).0);
    b.edit(NOVEL, "and ");
    step("after a Milestone preview", &mut || b.preview(&mut t, NOVEL, false).0);
}

/// The Author's session: both Works open, 50 rounds of a small edit and a recompile of the Work
/// in front, switching every 4 rounds; an Export of the Novel after round 25, and its Milestone
/// shown in round 27 (instead of an edit).
fn session(novel: &str, cache: Cache) {
    let mut b = Bench::new(novel);
    let mut t = Typesetter::default();
    t.set_cache(cache);
    let base = b.warm_up(&mut t);
    for round in 1..=50usize {
        let front = if (round - 1) / 4 % 2 == 0 { NOVEL } else { COLLECTION };
        let before = heap();
        reset_peak();
        let (kind, ms) = if round == 27 {
            ("milestone", b.preview(&mut t, NOVEL, true).0)
        } else {
            b.edit(front, "and ");
            let kind = match round {
                1 => "first",
                26 => "after export",
                28 => "after milestone",
                _ if (round - 1) % 4 == 0 => "switch",
                _ => "edit",
            };
            (kind, b.preview(&mut t, front, false).0)
        };
        let export = if round == 25 { Some(b.export(&mut t, front)) } else { None };
        emit("round", ms, base, before, json!({ "round": round, "work": front, "kind": kind, "export_ms": export }));
    }
}

/// What one preview keeps, and the page pictures.
fn parts(novel: &str) {
    let mut b = Bench::new(novel);
    let mut t = Typesetter::default();
    let base = b.warm_up(&mut t);
    let mut out = serde_json::Map::new();
    let mut put = |key: &str, value: Value| {
        out.insert(key.to_string(), value);
    };
    put("novel_words", json!(b.novel_words));

    // A `LazyHash<Library>`, as each preview's World makes its own.
    let h = heap();
    let start = Instant::now();
    let library = LazyHash::new(Library::default());
    put("library_ms", json!(start.elapsed().as_secs_f64() * 1000.0));
    put("library", json!((heap() - h) as f64 / MB));
    drop(library);

    // The Novel's source and body, as a compile is given them.
    let start = Instant::now();
    let (body, header) = b.vault.typeset_input(NOVEL, None, b.now).expect("its input");
    put("input_ms", json!(start.elapsed().as_secs_f64() * 1000.0));
    put("header_text", json!(header.text.len() as f64 / MB));
    let h = heap();
    let source = Source::new(
        FileId::unique(RootedPath::new(VirtualRoot::Project, VirtualPath::new("main.typ").unwrap())),
        format!("{}{}", header.text, body.text()),
    );
    put("source", json!((heap() - h) as f64 / MB));
    put("source_text", json!(source.text().len() as f64 / MB));
    drop(source);
    let h = heap();
    drop(body);
    put("body", json!((h - heap()) as f64 / MB));

    // A whole preview, and the cache one compile leaves (with `evict(1)` after it).
    for (name, id, milestone) in [("novel", NOVEL, false), ("collection", COLLECTION, false), ("milestone", NOVEL, true)] {
        let key = if milestone { typeset::milestone_key(id, &b.milestone) } else { id.to_string() };
        let h0 = heap();
        let (ms, pages) = b.preview(&mut t, id, milestone);
        let compiled = heap();
        t.forget(&key);
        let forgotten = heap();
        comemo::evict(0);
        let emptied = heap();
        put(&format!("{name}_pages"), json!(pages));
        put(&format!("{name}_ms"), json!(ms));
        put(&format!("{name}_compiled"), json!((compiled - h0) as f64 / MB));
        put(&format!("{name}_forget_frees"), json!((compiled - forgotten) as f64 / MB));
        put(&format!("{name}_cache"), json!((forgotten - emptied) as f64 / MB));
        // The preview alone, with nothing in the cache sharing its pages.
        b.preview(&mut t, id, milestone);
        comemo::evict(0);
        let alone = heap();
        t.forget(&key);
        put(&format!("{name}_preview"), json!((alone - heap()) as f64 / MB));
    }

    // The page pictures, as `preview_page` sends them.
    b.preview(&mut t, NOVEL, false);
    let mut sizes = Vec::new();
    let mut page_ms = Vec::new();
    for page in 0.. {
        let start = Instant::now();
        let Ok(picture) = t.page(NOVEL, page, None) else { break };
        page_ms.push(start.elapsed().as_secs_f64() * 1000.0);
        sizes.push(picture.svg.expect("a picture").len());
    }
    put("svg_sizes", json!(sizes));
    put("svg_ms", json!(page_ms));

    // Two Works open, after switching: the heap after the Novel compiles, after the Collection
    // compiles over it, and after the Novel compiles again.
    t.forget(NOVEL);
    t.forget(COLLECTION);
    comemo::evict(0);
    put("two_open_reset", json!((heap() - base) as f64 / MB));
    b.preview(&mut t, NOVEL, false);
    put("two_open_novel", json!((heap() - base) as f64 / MB));
    b.preview(&mut t, COLLECTION, false);
    put("two_open_collection", json!((heap() - base) as f64 / MB));
    b.preview(&mut t, NOVEL, false);
    put("two_open_back", json!((heap() - base) as f64 / MB));

    put("baseline", json!(base as f64 / MB));
    println!("{}", Value::Object(out));
}

// ---- Gathering the runs into tables ----

const POLICIES: [(&str, &str); 6] = [
    ("evict1", "evict(1) (before)"),
    ("before-switch", "empty before a switch (now)"),
    ("evict2", "evict(2)"),
    ("evict3", "evict(3)"),
    ("not-after-export", "evict(1), not after an Export"),
    ("keep", "no evict"),
];

fn run(args: &[&str]) -> Vec<Value> {
    let exe = std::env::current_exe().expect("this program");
    let output = Command::new(exe).args(args).output().expect("a run");
    if !output.status.success() {
        eprintln!("The run {args:?} failed:\n{}", String::from_utf8_lossy(&output.stderr));
        exit(1);
    }
    String::from_utf8_lossy(&output.stdout).lines()
        .filter(|l| l.starts_with('{'))
        .map(|l| serde_json::from_str(l).expect("a line of JSON"))
        .collect()
}

fn median(values: &mut [f64]) -> f64 {
    values.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = values.len();
    if n == 0 { f64::NAN } else if n % 2 == 1 { values[n / 2] } else { (values[n / 2 - 1] + values[n / 2]) / 2.0 }
}

/// "median [min–max]".
fn spread(values: &[f64], digits: usize) -> String {
    let mut v = values.to_vec();
    if v.is_empty() {
        return "–".into();
    }
    let m = median(&mut v);
    format!("{m:.digits$} [{:.digits$}–{:.digits$}]", v[0], v[v.len() - 1])
}

fn num(v: &Value, key: &str) -> f64 {
    v[key].as_f64().unwrap_or(f64::NAN)
}

/// "+12.3 MB (+45%)" against today's.
fn versus(value: f64, today: f64) -> String {
    if (value - today).abs() < 0.05 {
        return "same".into();
    }
    format!("{:+.1} MB ({:+.0}%)", value - today, (value - today) / today * 100.0)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let novel_path = args.iter().position(|a| a == "--novel").and_then(|i| args.get(i + 1)).map(PathBuf::from);
    let novel = || match &novel_path {
        Some(path) => gutenberg(path),
        None => generated_novel(),
    };
    if let Some(i) = args.iter().position(|a| a == "--run") {
        let what = args[i + 1].as_str();
        let mode = args.get(i + 3).map(String::as_str);
        COUNT.store(mode == Some("heap"), Relaxed);
        let text = novel();
        match what {
            "scenarios" => scenarios(&text, policy(&args[i + 2])),
            "session" => session(&text, policy(&args[i + 2])),
            "parts" => parts(&text),
            _ => panic!("no run {what}"),
        }
        return;
    }
    let repeats: usize = args.iter().position(|a| a == "--repeats").and_then(|i| args.get(i + 1)).and_then(|r| r.parse().ok()).unwrap_or(3);
    let mut pass: Vec<String> = Vec::new();
    if let Some(path) = &novel_path {
        pass.extend(["--novel".to_string(), path.display().to_string()]);
    }
    let with = |base: &[&str]| -> Vec<Value> {
        let mut all: Vec<&str> = base.to_vec();
        all.extend(pass.iter().map(String::as_str));
        run(&all)
    };
    let started = Instant::now();

    eprintln!("What one preview keeps, and the page pictures…");
    let parts = with(&["--run", "parts", "evict1", "heap"]).remove(0);

    // Scenario and session runs: `repeats` timing runs and one heap run for each policy. The
    // policies take turns in every repeat, so whatever else the machine does then slows them alike.
    let mut timed: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    let mut counted: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    let mut session_timed: BTreeMap<&str, Vec<Vec<Value>>> = BTreeMap::new();
    let mut session_counted: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    for r in 0..repeats {
        for (policy, label) in POLICIES {
            eprintln!("Timing run {} of {repeats}: {label}…", r + 1);
            timed.entry(policy).or_default().extend(with(&["--run", "scenarios", policy, "time"]));
            session_timed.entry(policy).or_default().push(with(&["--run", "session", policy, "time"]));
        }
    }
    for (policy, label) in POLICIES {
        eprintln!("{label}: scenarios and session, counting heap bytes…");
        counted.insert(policy, with(&["--run", "scenarios", policy, "heap"]));
        session_counted.insert(policy, with(&["--run", "session", policy, "heap"]));
    }

    // ---- The tables ----
    let words = parts["novel_words"].as_u64().unwrap_or(0);
    println!("# What the Page preview costs\n");
    println!("Novel: {} ({words} words, {} pages). Collection: 12 stories of about 4,000 words, included whole ({} pages).",
        if novel_path.is_some() { "the text given" } else { "generated" }, parts["novel_pages"], parts["collection_pages"]);
    println!("{repeats} timing runs per policy (a fresh process each, the policies taking turns), and one run counting heap bytes. Times in ms, median [min–max] of every sample; heap in MB above the baseline (Vault open, fonts loaded, Typst's cache empty: {:.1} MB).\n",
        num(&parts, "baseline"));

    let steps = ["cold", "warm", "Collection, first", "Collection, after the Novel", "after another Work", "Export (PDF)", "after an Export", "Milestone preview", "after a Milestone preview"];
    println!("## Scenarios: compile time (ms)\n");
    println!("| Scenario | {} |", POLICIES.map(|p| p.1).join(" | "));
    println!("|---|{}", "---|".repeat(POLICIES.len()));
    for step in steps {
        let cells: Vec<String> = POLICIES.iter().map(|(p, _)| {
            let ms: Vec<f64> = timed[p].iter().filter(|v| v["step"] == step).map(|v| num(v, "ms")).collect();
            spread(&ms, 0)
        }).collect();
        println!("| {step} | {} |", cells.join(" | "));
    }
    println!("\n## Scenarios: heap after the step / peak during it (MB above the baseline)\n");
    println!("| Scenario | {} |", POLICIES.map(|p| p.1).join(" | "));
    println!("|---|{}", "---|".repeat(POLICIES.len()));
    for step in steps {
        let cells: Vec<String> = POLICIES.iter().map(|(p, _)| {
            let rows: Vec<&Value> = counted[p].iter().filter(|v| v["step"] == step).collect();
            let last = rows.last().copied();
            last.map_or("–".into(), |v| format!("{:.0} / {:.0}", num(v, "heap"), rows.iter().map(|v| num(v, "peak")).fold(f64::MIN, f64::max)))
        }).collect();
        println!("| {step} | {} |", cells.join(" | "));
    }
    println!("\n(For a step taken several times, the heap after its last time, and the highest peak.)");

    println!("\n## The session: 50 rounds, two Works, one Export, one Milestone preview\n");
    let today = &session_counted["evict1"];
    let steady = |rows: &[Value]| {
        let mut v: Vec<f64> = rows.iter().filter(|r| r["round"].as_u64().unwrap_or(0) > 30).map(|r| num(r, "heap")).collect();
        median(&mut v)
    };
    let peak = |rows: &[Value]| rows.iter().map(|r| num(r, "peak")).fold(f64::MIN, f64::max);
    let peak_private = |rows: &[Value]| rows.iter().map(|r| num(r, "peak_private")).fold(f64::MIN, f64::max);
    let (today_steady, today_peak) = (steady(today), peak(today));
    let total = |runs: &[Vec<Value>]| -> Vec<f64> { runs.iter().map(|rows| rows.iter().map(|r| num(r, "ms")).sum::<f64>() / 1000.0).collect() };
    let today_total = { let mut v = total(&session_timed["evict1"]); median(&mut v) };
    println!("| Policy | Steady heap (rounds 31–50) | vs today | Peak heap | vs today | Peak private bytes (process) | Compile time, 50 rounds (s) | vs today |");
    println!("|---|---|---|---|---|---|---|---|");
    for (p, label) in POLICIES {
        let rows = &session_counted[p];
        let mut totals = total(&session_timed[p]);
        let m = median(&mut totals);
        println!("| {label} | {:.0} MB | {} | {:.0} MB | {} | {:.0} MB | {} | {:+.1} s ({:+.0}%) |",
            steady(rows), versus(steady(rows), today_steady), peak(rows), versus(peak(rows), today_peak),
            peak_private(rows), spread(&totals, 1), m - today_total, (m - today_total) / today_total * 100.0);
    }
    println!("\nPer-round compile time (ms), median [min–max] over the timing runs:\n");
    println!("| Rounds | {} |", POLICIES.map(|p| p.1).join(" | "));
    println!("|---|{}", "---|".repeat(POLICIES.len()));
    let kinds = [
        ("Round 1 (the Novel, first compile)", NOVEL, "first"),
        ("Novel, first after a switch", NOVEL, "switch"),
        ("Novel, other rounds", NOVEL, "edit"),
        ("Collection, first after a switch", COLLECTION, "switch"),
        ("Collection, other rounds", COLLECTION, "edit"),
        ("Round 26 (the Novel, after the Export)", NOVEL, "after export"),
        ("Round 27 (the Novel's Milestone)", NOVEL, "milestone"),
        ("Round 28 (the Novel, after its Milestone)", NOVEL, "after milestone"),
    ];
    for (name, work, kind) in kinds {
        let cells: Vec<String> = POLICIES.iter().map(|(p, _)| {
            let ms: Vec<f64> = session_timed[p].iter().flatten().filter(|r| r["work"] == work && r["kind"] == kind).map(|r| num(r, "ms")).collect();
            spread(&ms, 0)
        }).collect();
        println!("| {name} | {} |", cells.join(" | "));
    }
    let cells: Vec<String> = POLICIES.iter().map(|(p, _)| {
        let ms: Vec<f64> = session_timed[p].iter().flatten().filter_map(|r| r["export_ms"].as_f64()).collect();
        spread(&ms, 0)
    }).collect();
    println!("| The Export after round 25 (not in the totals) | {} |", cells.join(" | "));
    println!("\nHeap after each round (MB above the baseline), from the counting run:\n");
    println!("| Round | {} |", POLICIES.map(|p| p.1).join(" | "));
    println!("|---|{}", "---|".repeat(POLICIES.len()));
    for round in [1, 4, 5, 8, 9, 16, 24, 25, 26, 27, 28, 33, 40, 50] {
        let cells: Vec<String> = POLICIES.iter().map(|(p, _)| {
            session_counted[p].iter().find(|r| r["round"] == round).map_or("–".into(), |r| format!("{:.0}", num(r, "heap")))
        }).collect();
        let what = session_counted["evict1"].iter().find(|r| r["round"] == round).map(|r| format!("{} ({})", r["work"].as_str().unwrap_or(""), r["kind"].as_str().unwrap_or(""))).unwrap_or_default();
        println!("| {round}: {what} | {} |", cells.join(" | "));
    }
    let counting_slowdown: Vec<String> = POLICIES.iter().map(|(p, label)| {
        let counted_total: f64 = session_counted[p].iter().map(|r| num(r, "ms")).sum::<f64>() / 1000.0;
        let mut t = total(&session_timed[p]);
        format!("{label}: {:.1} s counting, {:.1} s not", counted_total, median(&mut t))
    }).collect();
    println!("\nThe session's compile time with heap bytes counted, against without: {}.", counting_slowdown.join("; "));

    println!("\n## What one preview keeps (MB)\n");
    println!("| | Novel | Collection | Novel at its Milestone |");
    println!("|---|---|---|---|");
    let row = |name: &str, key: &str| {
        println!("| {name} | {:.1} | {:.1} | {:.1} |", num(&parts, &format!("novel_{key}")), num(&parts, &format!("collection_{key}")), num(&parts, &format!("milestone_{key}")));
    };
    row("Pages", "pages");
    row("Heap the compile added (preview + cache, evict(1) after it)", "compiled");
    row("…freed by forgetting the preview, the cache left as it was", "forget_frees");
    row("…then freed by emptying the cache", "cache");
    row("The preview alone (cache emptied first)", "preview");
    println!("\nThe Novel's parts: its own `LazyHash<Library>` {:.2} MB (made in {:.1} ms); the `Source` {:.1} MB (its text {:.1} MB, the rest its syntax tree and line index); the `TypstBody` {:.1} MB; the header's text {:.2} MB. The laid-out pages (`last_good`) are the rest of the preview: about {:.1} MB. (Reading the input took {:.0} ms.)",
        num(&parts, "library"), num(&parts, "library_ms"), num(&parts, "source"), num(&parts, "source_text"), num(&parts, "body"),
        num(&parts, "header_text"),
        num(&parts, "novel_preview") - num(&parts, "library") - num(&parts, "source") - num(&parts, "body") - num(&parts, "header_text"),
        num(&parts, "input_ms"));

    println!("\n## Two Works open, after switching (MB heap above the baseline)\n");
    println!("| After | Heap |");
    println!("|---|---|");
    println!("| the Novel compiles | {:.1} |", num(&parts, "two_open_novel"));
    println!("| the Collection compiles (a switch) | {:.1} |", num(&parts, "two_open_collection"));
    println!("| the Novel compiles again (a switch) | {:.1} |", num(&parts, "two_open_back"));
    println!("\n(Both Works open; the cache emptied and both previews forgotten before the first compile: heap {:.1} MB above the baseline.)", num(&parts, "two_open_reset"));

    println!("\n## Page pictures (the Novel)\n");
    let sizes: Vec<f64> = parts["svg_sizes"].as_array().map(|a| a.iter().filter_map(Value::as_f64).collect()).unwrap_or_default();
    let ms: Vec<f64> = parts["svg_ms"].as_array().map(|a| a.iter().filter_map(Value::as_f64).collect()).unwrap_or_default();
    let kb: Vec<f64> = sizes.iter().map(|s| s / 1024.0).collect();
    println!("{} pages: one page's SVG {} KB (median [min–max]); every page together {:.1} MB; making one {} ms.",
        sizes.len(), spread(&kb, 0), sizes.iter().sum::<f64>() / MB, spread(&ms, 1));
    eprintln!("Done in {:.0} s.", started.elapsed().as_secs_f64());
}
