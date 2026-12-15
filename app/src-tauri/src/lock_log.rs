//! A record of the app's locks (the app's state, the Page previews, the Dictionaries) being
//! waited for or held long enough to make typing wait (.scratch/app-lock/issues/01). For
//! measuring only: the Author switches it on, uses the app, and reads `summary` of what it wrote.
//!
//! Off unless `WRTIER_LOCK_LOG` names a file; the records are added to its end. Then every wait
//! for a lock or hold of one longer than `WRTIER_LOCK_LOG_MS` milliseconds (16 if unset, one
//! frame) adds a line. The settings are read once; while it's off, taking a lock reads no clock.
//!
//! A line is tab-separated: when (ms since 1970), the lock (`app`, `typesetter` or `spelling`),
//! where it was taken (`file:line`, the command in lib.rs), the thread (`main`, or `other:` and
//! its name), the wait and the hold in milliseconds. A wait on the main thread is a freeze: the
//! window can't repaint or take input meanwhile.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::panic::Location;
use std::path::Path;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// Which of the app's locks.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Lock {
    /// The app's state: the Device state, the open Vault and its open Works.
    App,
    /// The Page previews.
    Typesetter,
    /// The Dictionaries read so far.
    Spelling,
}

impl Lock {
    fn name(self) -> &'static str {
        match self {
            Lock::App => "app",
            Lock::Typesetter => "typesetter",
            Lock::Spelling => "spelling",
        }
    }
}

/// Where the records go, and how long a wait or hold must be to get one.
pub struct Log {
    file: Mutex<File>,
    threshold: Duration,
}

static LOG: OnceLock<Option<Log>> = OnceLock::new();

/// The log if it's on. The settings are read the first time only.
pub fn on() -> Option<&'static Log> {
    LOG.get_or_init(start).as_ref()
}

#[cfg(not(test))]
fn start() -> Option<Log> {
    from_vars(|name| std::env::var(name).ok())
}

/// In tests every hold is recorded, to a file of the test run's own, so a test can see where a
/// lock was taken from.
#[cfg(test)]
fn start() -> Option<Log> {
    let path = test_log_path();
    let _ = std::fs::remove_file(&path);
    Log::open(&path, Duration::ZERO)
}

#[cfg(test)]
fn test_log_path() -> std::path::PathBuf {
    std::env::temp_dir().join(format!("wrtier-lock-log-test-{}.log", std::process::id()))
}

/// What the tests' log has recorded so far.
#[cfg(test)]
pub(crate) fn written() -> String {
    on();
    std::fs::read_to_string(test_log_path()).unwrap_or_default()
}

/// The log the variables ask for, if any: `WRTIER_LOCK_LOG` names the file, `WRTIER_LOCK_LOG_MS`
/// the threshold. A file that can't be opened leaves it off.
fn from_vars(var: impl Fn(&str) -> Option<String>) -> Option<Log> {
    let path = var("WRTIER_LOCK_LOG").filter(|path| !path.trim().is_empty())?;
    Log::open(Path::new(path.trim()), threshold(var("WRTIER_LOCK_LOG_MS").as_deref()))
}

/// The threshold `WRTIER_LOCK_LOG_MS` sets: 16 ms if it's unset or not a number of ms.
fn threshold(ms: Option<&str>) -> Duration {
    ms.and_then(|ms| ms.trim().parse::<f64>().ok())
        .filter(|ms| ms.is_finite() && *ms >= 0.0)
        .map(|ms| Duration::from_secs_f64(ms / 1000.0))
        .unwrap_or(Duration::from_millis(16))
}

/// Whether a wait or hold is long enough to record.
fn worth_recording(threshold: Duration, waited: Duration, held: Duration) -> bool {
    waited > threshold || held > threshold
}

/// The current thread as a line shows it. Rust names the thread that runs `main` "main", and the
/// app's window and its commands without `async` run there (`run` is called from `main`).
fn this_thread() -> String {
    thread_as_shown(std::thread::current().name())
}

fn thread_as_shown(name: Option<&str>) -> String {
    match name {
        Some("main") => "main".to_string(),
        Some(name) => format!("other:{name}"),
        None => "other:unnamed".to_string(),
    }
}

fn ms(d: Duration) -> f64 {
    d.as_secs_f64() * 1000.0
}

/// One record, with its line ending. The file's path is written with `/` on every system.
fn line(when_ms: u64, lock: Lock, at: &Location<'_>, thread: &str, waited: Duration, held: Duration) -> String {
    let file = at.file().replace('\\', "/");
    format!("{when_ms}\t{}\t{file}:{}\t{thread}\t{:.3}\t{:.3}\n", lock.name(), at.line(), ms(waited), ms(held))
}

impl Log {
    fn open(path: &Path, threshold: Duration) -> Option<Log> {
        let file = OpenOptions::new().create(true).append(true).open(path).ok()?;
        Some(Log { file: Mutex::new(file), threshold })
    }

    /// Records a wait for `lock` and its hold, taken at `at`, if either was long enough.
    pub fn record(&self, lock: Lock, at: &Location<'_>, waited: Duration, held: Duration) {
        if !worth_recording(self.threshold, waited, held) {
            return;
        }
        let when = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
        let line = line(when, lock, at, &this_thread(), waited, held);
        // A record that can't be written is lost; the app goes on as if the log were off.
        let mut file = self.file.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let _ = file.write_all(line.as_bytes());
    }
}

// ---- The summary (examples/lock_summary.rs) ----

/// One line of the log, read back.
struct Record<'a> {
    lock: &'a str,
    site: &'a str,
    main: bool,
    wait: f64,
    hold: f64,
}

fn read(line: &str) -> Option<Record<'_>> {
    let fields: Vec<&str> = line.trim_end_matches('\r').split('\t').collect();
    let [_, lock, site, thread, wait, hold] = fields[..] else { return None };
    Some(Record { lock, site, main: thread == "main", wait: wait.parse().ok()?, hold: hold.parse().ok()? })
}

/// The name of the function in `source` (lib.rs) that line `line` (from 1) is in: the nearest
/// `fn` at or above it.
fn function_at(source: &str, line: usize) -> Option<&str> {
    let above: Vec<&str> = source.lines().take(line).collect();
    above.into_iter().rev().find_map(function_named)
}

/// The name a line declares a function with (`fn name(`, `async fn name<`), if it does.
fn function_named(line: &str) -> Option<&str> {
    let code = line.trim_start();
    if code.starts_with("//") {
        return None;
    }
    code.match_indices("fn ").find_map(|(i, _)| {
        if i > 0 && !code[..i].ends_with(' ') {
            return None;
        }
        let rest = &code[i + 3..];
        let end = rest.find(|c: char| !(c.is_alphanumeric() || c == '_'))?;
        (end > 0 && matches!(rest[end..].chars().next(), Some('(' | '<'))).then(|| &rest[..end])
    })
}

/// Where a call site is, as the summary shows it: the function it's in, for lib.rs, and the
/// file's name and line.
fn place(site: &str, lib_rs: &str) -> (String, String) {
    let Some((file, line)) = site.rsplit_once(':') else { return ("?".into(), site.into()) };
    let name = file.rsplit(['/', '\\']).next().unwrap_or(file);
    let short = format!("{name}:{line}");
    let function = match line.parse::<usize>() {
        Ok(line) if name == "lib.rs" => function_at(lib_rs, line).unwrap_or("?").to_string(),
        _ => "?".to_string(),
    };
    (function, short)
}

/// The value `p` of the way through `sorted` (nearest rank): 0.5 is the median.
fn percentile(sorted: &[f64], p: f64) -> f64 {
    if sorted.is_empty() {
        return 0.0;
    }
    let rank = (p * sorted.len() as f64).ceil() as usize;
    sorted[rank.clamp(1, sorted.len()) - 1]
}

/// Count, median, 95th percentile and maximum.
struct Stats {
    count: usize,
    median: f64,
    p95: f64,
    max: f64,
}

fn stats(mut values: Vec<f64>) -> Stats {
    values.sort_by(f64::total_cmp);
    Stats {
        count: values.len(),
        median: percentile(&values, 0.5),
        p95: percentile(&values, 0.95),
        max: values.last().copied().unwrap_or(0.0),
    }
}

fn three(s: &Stats) -> String {
    if s.count == 0 { "-".into() } else { format!("{:.1} / {:.1} / {:.1}", s.median, s.p95, s.max) }
}

/// One call site's records for one lock.
struct Row {
    function: String,
    site: String,
    lock: String,
    wait: Stats,
    hold: Stats,
    main_wait: Stats,
}

/// A table of `log` per call site and lock, with the call sites in lib.rs (`lib_rs`, as built)
/// named by their command. Times are in ms. The waits on the main thread (the freezes) are shown
/// apart, in a second table.
pub fn summary(log: &str, lib_rs: &str) -> String {
    let mut groups: Vec<((&str, &str), Vec<Record>)> = Vec::new();
    let mut unread = 0;
    for text in log.lines().filter(|l| !l.trim().is_empty()) {
        let Some(record) = read(text) else {
            unread += 1;
            continue;
        };
        let key = (record.site, record.lock);
        match groups.iter_mut().find(|(k, _)| *k == key) {
            Some((_, records)) => records.push(record),
            None => groups.push((key, vec![record])),
        }
    }
    let mut rows: Vec<Row> = groups
        .into_iter()
        .map(|((site, lock), records)| {
            let (function, site) = place(site, lib_rs);
            Row {
                function,
                site,
                lock: lock.to_string(),
                wait: stats(records.iter().map(|r| r.wait).collect()),
                hold: stats(records.iter().map(|r| r.hold).collect()),
                main_wait: stats(records.iter().filter(|r| r.main).map(|r| r.wait).collect()),
            }
        })
        .collect();
    rows.sort_by(|a, b| b.wait.max.max(b.hold.max).total_cmp(&a.wait.max.max(a.hold.max)));

    let mut out = String::from("Every call site (ms: median / 95th percentile / max), the longest first\n\n");
    let header = ["command", "site", "lock", "count", "wait", "hold"].map(String::from).to_vec();
    out += &table(header, rows.iter().map(|r| {
        vec![r.function.clone(), r.site.clone(), r.lock.clone(), r.wait.count.to_string(), three(&r.wait), three(&r.hold)]
    }));

    let mut freezes: Vec<&Row> = rows.iter().filter(|r| r.main_wait.count > 0).collect();
    freezes.sort_by(|a, b| b.main_wait.max.total_cmp(&a.main_wait.max));
    out += "\nWaits on the main thread: the window froze meanwhile (ms: median / 95th percentile / max)\n\n";
    if freezes.is_empty() {
        out += "None.\n";
    } else {
        let header = ["command", "site", "lock", "count", "wait"].map(String::from).to_vec();
        out += &table(header, freezes.iter().map(|r| {
            vec![r.function.clone(), r.site.clone(), r.lock.clone(), r.main_wait.count.to_string(), three(&r.main_wait)]
        }));
    }
    if unread > 0 {
        out += &format!("\n{unread} lines couldn't be read and were left out.\n");
    }
    out
}

/// Columns padded to their widest cell.
fn table(header: Vec<String>, rows: impl Iterator<Item = Vec<String>>) -> String {
    let rows: Vec<Vec<String>> = std::iter::once(header).chain(rows).collect();
    let widths: Vec<usize> = (0..rows[0].len()).map(|c| rows.iter().map(|r| r[c].chars().count()).max().unwrap_or(0)).collect();
    let mut out = String::new();
    for row in rows {
        let cells: Vec<String> = row.iter().zip(&widths).map(|(cell, width)| format!("{cell:<width$}")).collect();
        out += cells.join("  ").trim_end();
        out += "\n";
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    #[test]
    fn only_a_wait_or_hold_over_the_threshold_is_recorded() {
        let threshold = 16 * MS;
        assert!(!worth_recording(threshold, 3 * MS, 16 * MS));
        assert!(worth_recording(threshold, 17 * MS, 0 * MS));
        assert!(worth_recording(threshold, 0 * MS, 40 * MS));
    }

    #[test]
    fn the_threshold_is_16_ms_unless_set() {
        assert_eq!(threshold(None), 16 * MS);
        assert_eq!(threshold(Some("not a number")), 16 * MS);
        assert_eq!(threshold(Some("-3")), 16 * MS);
        assert_eq!(threshold(Some(" 50 ")), 50 * MS);
        assert_eq!(threshold(Some("0.5")), Duration::from_micros(500));
    }

    #[test]
    fn it_is_off_unless_a_file_is_named() {
        assert!(from_vars(|_| None).is_none());
        assert!(from_vars(|name| (name == "WRTIER_LOCK_LOG").then(|| "  ".to_string())).is_none());
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("lock.log");
        let vars = |name: &str| match name {
            "WRTIER_LOCK_LOG" => Some(path.display().to_string()),
            "WRTIER_LOCK_LOG_MS" => Some("5".to_string()),
            _ => None,
        };
        let log = from_vars(vars).unwrap();
        assert_eq!(log.threshold, 5 * MS);
        // Short ones aren't written; long ones are, after what the file held.
        std::fs::write(&path, "earlier\n").unwrap();
        log.record(Lock::App, Location::caller(), 2 * MS, 4 * MS);
        log.record(Lock::Typesetter, Location::caller(), 2 * MS, 400 * MS);
        let written = std::fs::read_to_string(&path).unwrap();
        let lines: Vec<&str> = written.lines().collect();
        assert_eq!(lines.len(), 2, "{written}");
        assert_eq!(lines[0], "earlier");
        assert!(lines[1].contains("\ttypesetter\t"), "{written}");
    }

    #[test]
    fn a_line_says_when_which_lock_where_which_thread_and_how_long() {
        let at = Location::caller();
        let written = line(1_700_000_000_123, Lock::Spelling, at, "other:tokio-runtime-worker", Duration::from_micros(20_500), 3 * MS);
        let site = format!("{}:{}", file!().replace('\\', "/"), at.line());
        assert_eq!(written, format!("1700000000123\tspelling\t{site}\tother:tokio-runtime-worker\t20.500\t3.000\n"));
    }

    #[test]
    fn the_main_thread_is_told_apart() {
        assert_eq!(thread_as_shown(Some("main")), "main");
        assert_eq!(thread_as_shown(Some("tokio-runtime-worker")), "other:tokio-runtime-worker");
        assert_eq!(thread_as_shown(None), "other:unnamed");
        let named = std::thread::Builder::new().name("timer".into()).spawn(this_thread).unwrap().join().unwrap();
        assert_eq!(named, "other:timer");
    }

    #[test]
    fn a_call_site_is_named_by_the_function_it_is_in() {
        let lib_rs = "\
/// A command.
#[tauri::command]
fn edit(state: State<AppState>, id: String) -> Result<(), String> {
    with_app(&state, |app| Ok(()))
}

// fn not_this(
async fn open_work<T>(handle: AppHandle) -> Result<(), String> {
    let f: fn(&H) -> &Mutex<App> = lock_of;
    off_main(handle, move |app| Ok(())).await
}
";
        assert_eq!(function_at(lib_rs, 4), Some("edit"));
        assert_eq!(function_at(lib_rs, 3), Some("edit"));
        assert_eq!(function_at(lib_rs, 10), Some("open_work"));
        assert_eq!(function_at(lib_rs, 1), None);
        assert_eq!(function_named("pub(crate) fn err(e: impl Display) -> String {"), Some("err"));
        assert_eq!(function_named("f: impl FnOnce(&mut App) -> Result<T, String>"), None);
    }

    #[test]
    fn the_median_and_95th_percentile_are_by_nearest_rank() {
        let values: Vec<f64> = (1..=20).map(f64::from).collect();
        assert_eq!(percentile(&values, 0.5), 10.0);
        assert_eq!(percentile(&values, 0.95), 19.0);
        assert_eq!(percentile(&[7.0], 0.95), 7.0);
        assert_eq!(percentile(&[], 0.5), 0.0);
    }

    #[test]
    fn the_summary_is_a_table_per_command_with_main_thread_waits_apart() {
        let lib_rs = "\
#[tauri::command]
fn edit(state: State<AppState>) -> Result<(), String> {
    with_app(&state, |app| Ok(()))
}
#[tauri::command]
async fn open_work(handle: AppHandle) -> Result<(), String> {
    off_main(handle, move |app| Ok(())).await
}
";
        let log = "\
1700000000000\tapp\tapp/src-tauri/src/lib.rs:3\tmain\t40.000\t1.000
1700000000100\tapp\tapp/src-tauri/src/lib.rs:3\tmain\t0.100\t20.000
1700000000200\tapp\tapp/src-tauri/src/lib.rs:7\tother:tokio-runtime-worker\t0.000\t900.000
1700000000300\ttypesetter\tapp\\src-tauri\\src\\typeset.rs:12\tother:unnamed\t30.000\t2.000
not a record
";
        let summary = summary(log, lib_rs);
        let (all, freezes) = summary.split_once("Waits on the main thread").unwrap();
        // The longest first, each named by its command.
        let rows: Vec<&str> = all.lines().filter(|l| l.contains(".rs:")).collect();
        assert_eq!(rows.len(), 3, "{summary}");
        let cells = |row: &str| row.split("  ").map(str::trim).filter(|c| !c.is_empty()).map(String::from).collect::<Vec<_>>();
        assert_eq!(cells(rows[0]), ["open_work", "lib.rs:7", "app", "1", "0.0 / 0.0 / 0.0", "900.0 / 900.0 / 900.0"], "{summary}");
        assert_eq!(cells(rows[1]), ["edit", "lib.rs:3", "app", "2", "0.1 / 40.0 / 40.0", "1.0 / 20.0 / 20.0"], "{summary}");
        assert!(rows[2].starts_with("?") && rows[2].contains("typeset.rs:12") && rows[2].contains("typesetter"), "{summary}");
        // Only edit waited on the main thread.
        let freezes: Vec<&str> = freezes.lines().filter(|l| l.contains(".rs:")).collect();
        assert_eq!(freezes.len(), 1, "{summary}");
        assert_eq!(cells(freezes[0]), ["edit", "lib.rs:3", "app", "2", "0.1 / 40.0 / 40.0"], "{summary}");
        assert!(summary.contains("1 lines couldn't be read"), "{summary}");
    }
}
