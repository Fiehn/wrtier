//! Throwaway test for Device sync (issue 01 of `.scratch/wrtier-sync`): one Work's Changes
//! between two Devices through iroh, measured against Syncthing on the same editor.
//!
//! Built like the app where it matters for stutter (ADR 0025): one lock over all state, typing's
//! commands synchronous on the main thread, everything else on workers taking the same lock.

mod measure;
mod net;
mod syncthing;
mod wire;

use std::ops::{Deref, DerefMut};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager, State};
use tokio::sync::mpsc::UnboundedSender;
use wrtier::change::Change;
use wrtier::doc::Doc;
use wrtier::ids::DeviceId;
use wrtier::{conflicts, storage};

use measure::{ConnectionRecord, Measure};
use wire::Frame;

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// What this Device is called in the results ("PC", "Phone").
    pub name: String,
    /// Changes go through a Syncthing folder instead of iroh (iroh then only carries clock pings).
    pub syncthing_mode: bool,
    /// The History used through iroh; empty: one in the app's own folder.
    pub iroh_history: String,
    /// The History used through Syncthing: a `.db` inside a folder Syncthing syncs.
    pub syncthing_history: String,
    /// The other Device's iroh ID. Empty: the first Device to connect becomes the peer.
    pub peer: String,
    /// This Device dials the peer (its ID was entered here); the other only accepts.
    pub dial: bool,
    /// A label for the network this Device is on now ("home wifi", "mobile data").
    pub network: String,
    /// A relay of one's own (`iroh-relay --dev` gives an http:// one); empty: iroh's public relays.
    pub relay_url: String,
    /// Never connect directly: for the packet capture through the relay.
    pub relay_only: bool,
    pub syncthing_url: String,
    pub syncthing_key: String,
}

/// The open Work.
struct Work {
    db: PathBuf,
    doc: Doc,
    /// This Device's Changes made this run: they must stay in the History, even if a copy
    /// Syncthing brings lacks them (as the app does).
    mine: Vec<Change>,
    stamp: Option<(SystemTime, u64)>,
}

fn stamp(path: &Path) -> Option<(SystemTime, u64)> {
    let m = std::fs::metadata(path).ok()?;
    Some((m.modified().ok()?, m.len()))
}

/// The current connection to the peer.
pub struct Link {
    serial: u64,
    tx: UnboundedSender<Frame>,
    conn: iroh::endpoint::Connection,
    /// The catch-up has been queued: from now on new Changes go out as they're made. (Before
    /// that they'd overtake the older ones they build on.)
    ready: bool,
    record: ConnectionRecord,
    path: String,
    rtt_ms: Option<u64>,
}

pub struct Spike {
    /// None in tests.
    app: Option<tauri::AppHandle>,
    dir: PathBuf,
    pub settings: Settings,
    device: DeviceId,
    endpoint_id: String,
    qr_svg: String,
    work: Option<Work>,
    pub measure: Measure,
    link: Option<Link>,
    next_serial: u64,
    /// Clock samples from pings: (round trip, the peer's clock minus this one's), latest last.
    clock: Vec<(u64, i64)>,
    /// Bumped whenever Changes from elsewhere change the text, so the editor knows to look.
    remote_gen: u64,
}

pub type Shared = Arc<Mutex<Spike>>;

/// The lock, held: times the wait for it and the hold, and logs both when let go.
pub struct Held<'a> {
    guard: MutexGuard<'a, Spike>,
    main: bool,
    what: &'static str,
    wait_ms: f64,
    start: Instant,
}

impl Deref for Held<'_> {
    type Target = Spike;
    fn deref(&self) -> &Spike {
        &self.guard
    }
}
impl DerefMut for Held<'_> {
    fn deref_mut(&mut self) -> &mut Spike {
        &mut self.guard
    }
}
impl Drop for Held<'_> {
    fn drop(&mut self) {
        let hold_ms = self.start.elapsed().as_secs_f64() * 1000.0;
        let (main, what, wait_ms) = (self.main, self.what, self.wait_ms);
        self.guard.measure.hold(main, what, wait_ms, hold_ms);
    }
}

pub fn lock<'a>(shared: &'a Shared, what: &'static str, main: bool) -> Held<'a> {
    let asked = Instant::now();
    let guard = shared.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    Held { guard, main, what, wait_ms: asked.elapsed().as_secs_f64() * 1000.0, start: Instant::now() }
}

impl Spike {
    fn new(app: Option<tauri::AppHandle>, dir: PathBuf, settings: Settings, device: DeviceId) -> Spike {
        let mut spike = Spike {
            app,
            dir,
            settings,
            device,
            endpoint_id: String::new(),
            qr_svg: String::new(),
            work: None,
            measure: Measure::new(now_ms()),
            link: None,
            next_serial: 0,
            clock: Vec::new(),
            remote_gen: 0,
        };
        spike.open_work();
        spike
    }

    fn history_path(&self) -> PathBuf {
        let s = &self.settings;
        let chosen = if s.syncthing_mode { &s.syncthing_history } else { &s.iroh_history };
        if chosen.trim().is_empty() {
            if s.syncthing_mode {
                return PathBuf::new(); // must be chosen: it has to be in a Syncthing folder
            }
            return self.dir.join("work.db");
        }
        PathBuf::from(chosen.trim())
    }

    fn problem(&mut self, p: impl Into<String>) {
        let p = p.into();
        eprintln!("spike_iroh: {p}");
        self.measure.problems.push(p);
    }

    fn open_work(&mut self) {
        self.work = None;
        let db = self.history_path();
        if db.as_os_str().is_empty() {
            self.problem("Syncthing mode needs a History path inside a Syncthing folder");
            return;
        }
        if let Some(parent) = db.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        match storage::load(&db, self.device) {
            Ok((_, doc)) => {
                let stamp = stamp(&db);
                self.work = Some(Work { db, doc, mine: Vec::new(), stamp });
            }
            Err(e) => self.problem(format!("can't open {}: {e}", db.display())),
        }
        self.remote_gen += 1;
    }

    fn save_settings(&self) {
        let _ = std::fs::write(self.dir.join("settings.json"), serde_json::to_string_pretty(&self.settings).unwrap_or_default());
    }

    /// Queues a frame to the peer, if connected. Measuring frames are counted.
    fn send(&mut self, frame: Frame) {
        if let Some(link) = &self.link {
            if frame.is_measuring() {
                self.measure.measuring_bytes += frame.encode().len();
            }
            let _ = link.tx.send(frame);
        }
    }

    /// The peer's clock minus this one's, from the ping with the shortest round trip.
    fn offset(&self) -> Option<i64> {
        self.clock.iter().min_by_key(|(rtt, _)| *rtt).map(|(_, o)| *o)
    }

    /// Saves Changes made here, and sends them on.
    fn record(&mut self, changes: Vec<Change>, now: u64) {
        if changes.is_empty() {
            return;
        }
        let Some(work) = self.work.as_mut() else { return };
        if let Err(e) = storage::save(&work.db, &changes, &work.doc) {
            let msg = format!("saving: {e}");
            self.problem(msg);
            return;
        }
        work.stamp = stamp(&work.db);
        work.mine.extend(changes.iter().cloned());
        let bytes = wire::encoded_len(&changes);
        self.measure.sent(changes.len(), bytes, false);
        let made: Vec<_> = changes.iter().map(|c| (c.id, now)).collect();
        self.send(Frame::Made(made));
        let live = self.link.as_ref().is_some_and(|l| l.ready);
        if live && !self.settings.syncthing_mode {
            self.send(Frame::Changes { catch_up: false, changes });
        }
    }

    /// Applies Changes from elsewhere, all or nothing: if the engine refuses one (it panics on
    /// text whose parent it hasn't seen), the Work is reopened from its file.
    fn apply(&mut self, new: &[Change]) -> bool {
        let Some(work) = self.work.as_mut() else { return false };
        if catch_unwind(AssertUnwindSafe(|| work.doc.apply_all(new))).is_ok() {
            return true;
        }
        self.problem(format!("the engine refused {} Changes (out of order?): Work reopened from its file", new.len()));
        self.open_work();
        false
    }

    /// Changes that came through iroh.
    fn take_in(&mut self, changes: Vec<Change>, catch_up: bool, bytes: usize, now: u64) {
        self.measure.received(changes.len(), bytes, catch_up);
        if self.settings.syncthing_mode {
            return; // the History is Syncthing's to carry in this mode
        }
        let Some(work) = self.work.as_ref() else { return };
        let new: Vec<Change> = changes.into_iter().filter(|c| !work.doc.has(c.id)).collect();
        if new.is_empty() || !self.apply(&new) {
            return;
        }
        let work = self.work.as_mut().expect("still open");
        let saved = storage::save(&work.db, &new, &work.doc);
        work.stamp = stamp(&work.db);
        if let Err(e) = saved {
            self.problem(format!("saving what arrived: {e}"));
        }
        self.arrived(&new, catch_up, now);
    }

    fn arrived(&mut self, new: &[Change], catch_up: bool, now: u64) {
        let offset = self.offset();
        if !catch_up {
            for c in new.iter().filter(|c| c.id.device != self.device) {
                self.measure.arrived(c.id, now, offset);
            }
        }
        self.remote_gen += 1;
        if let Some(app) = &self.app {
            let _ = app.emit("changed", self.remote_gen);
        }
    }

    /// Syncthing mode: takes in what Syncthing brought, as the app does (`Work::take_in`).
    fn look_outside(&mut self, now: u64) {
        let Some(work) = self.work.as_ref() else { return };
        let db = work.db.clone();
        for copy in conflicts::conflict_copies(&db) {
            match storage::merge(&db, &copy) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&copy);
                    self.measure.conflict_copies += 1;
                }
                Err(e) => self.problem(format!("{} kept: {e}", copy.display())),
            }
        }
        let work = self.work.as_ref().expect("still open");
        let now_stamp = stamp(&db);
        if now_stamp == work.stamp {
            return;
        }
        let (in_file, new) = match storage::read_new(&db, |id| work.doc.has(id)) {
            Ok(read) => read,
            Err(e) => {
                // Possibly mid-write by Syncthing: try again next time.
                self.measure.problems.push(format!("reading what Syncthing brought: {e}"));
                return;
            }
        };
        let ids: std::collections::HashSet<_> = in_file.iter().map(|(id, _)| *id).collect();
        let missing: Vec<Change> = work.mine.iter().filter(|c| !ids.contains(&c.id)).cloned().collect();
        if !new.is_empty() && !self.apply(&new) {
            return;
        }
        let work = self.work.as_mut().expect("still open");
        if !missing.is_empty() {
            if let Err(e) = storage::save(&db, &missing, &work.doc) {
                self.problem(format!("saving this Device's Changes again: {e}"));
            }
        }
        let work = self.work.as_mut().expect("still open");
        work.stamp = stamp(&db);
        if !new.is_empty() {
            self.arrived(&new, false, now);
        }
    }

    fn edit(&mut self, base: u64, index: usize, len: usize, text: &str, now: u64) -> Result<u64, String> {
        if self.remote_gen != base {
            return Err("stale".into());
        }
        let Some(work) = self.work.as_mut() else { return Err("no Work open".into()) };
        if index + len > work.doc.len() {
            return Err("stale".into());
        }
        let changes = if len == 0 {
            work.doc.type_text(index, text, now)
        } else if text.is_empty() {
            work.doc.delete_text(index, len, now)
        } else {
            work.doc.replace_text(index, len, text, now)
        };
        self.record(changes, now);
        Ok(self.remote_gen)
    }

    fn tick(&mut self, now: u64) {
        let Some(work) = self.work.as_mut() else { return };
        let change = work.doc.tick(now);
        self.record(change.into_iter().collect(), now);
        if self.settings.syncthing_mode {
            self.look_outside(now);
        }
    }

    /// The catch-up for a peer holding `version`, and from now on, Changes go out live.
    fn hello(&mut self, serial: u64, device: u32, peer_syncthing: bool, version: Vec<(u32, u32)>) {
        if device == self.device.0 {
            self.problem("the peer has this Device's ID: two copies of one History? Changes won't be sent");
            return;
        }
        if peer_syncthing != self.settings.syncthing_mode {
            self.problem("the peer is in the other transport mode: switch both to the same one");
        }
        let catch_up = (!self.settings.syncthing_mode && !peer_syncthing)
            .then(|| self.work.as_ref())
            .flatten()
            .map(|work| storage::read_all(&work.db));
        let changes = match catch_up {
            Some(Ok(all)) => {
                let has = |c: &Change| version.iter().any(|&(d, n)| d == c.id.device.0 && c.id.counter <= n);
                all.into_iter().filter(|c| !has(c)).collect()
            }
            Some(Err(e)) => {
                self.problem(format!("reading the History to catch the peer up: {e}"));
                Vec::new()
            }
            None => Vec::new(),
        };
        if !changes.is_empty() {
            self.measure.sent(changes.len(), wire::encoded_len(&changes), true);
            self.send(Frame::Changes { catch_up: true, changes });
        }
        if let Some(link) = self.link.as_mut().filter(|l| l.serial == serial) {
            link.ready = true;
        }
    }

    fn summary(&self, syncthing_now: Option<Result<(u64, u64), String>>) -> String {
        let link = self.link.as_ref();
        let relay = if self.settings.relay_url.trim().is_empty() { "iroh's public relays".to_string() } else { self.settings.relay_url.trim().to_string() };
        let relay = if self.settings.relay_only { format!("{relay}, relay only") } else { relay };
        let history = self.work.as_ref().map(|w| (w.db.display().to_string(), w.doc.change_count(), w.doc.len()));
        let cx = measure::Context {
            name: if self.settings.name.is_empty() { "unnamed Device" } else { &self.settings.name },
            syncthing_mode: self.settings.syncthing_mode,
            network: &self.settings.network,
            relay: &relay,
            now_ms: now_ms(),
            connected: link.map(|l| l.path.clone()),
            offset_ms: self.offset(),
            rtt_ms: link.and_then(|l| l.rtt_ms),
            udp_now: link.map(|l| {
                let s = l.conn.stats();
                (s.udp_tx.bytes, s.udp_rx.bytes)
            }),
            syncthing_now,
            history,
            connections_file: &self.dir.join("connections.jsonl"),
            current_connection: link.map(|l| &l.record),
        };
        self.measure.summary(&cx)
    }
}

/// The results summary, with Syncthing's counters read first (outside the lock).
pub async fn summary(shared: &Shared) -> String {
    let (url, key) = {
        let s = lock(shared, "summary: settings", false);
        (s.settings.syncthing_url.clone(), s.settings.syncthing_key.clone())
    };
    let syncthing_now = if key.trim().is_empty() {
        None
    } else {
        tauri::async_runtime::spawn_blocking(move || syncthing::totals(&url, &key)).await.ok()
    };
    lock(shared, "summary", false).summary(syncthing_now)
}

// ---- Commands ----

/// Typing: replaces `len` characters at `index` (in characters, not UTF-16 units) with `text`.
/// Refused when Changes from elsewhere arrived since the editor last looked (`base`): the
/// editor then rebases its edit and sends it again.
#[tauri::command]
fn edit(state: State<'_, Shared>, base: u64, index: usize, len: usize, text: String) -> Result<u64, String> {
    lock(&state, "edit", true).edit(base, index, len, &text, now_ms())
}

#[tauri::command]
fn cursor(state: State<'_, Shared>, index: usize) {
    let now = now_ms();
    let mut s = lock(&state, "cursor", true);
    let Some(work) = s.work.as_mut() else { return };
    if index <= work.doc.len() {
        let change = work.doc.cursor_moved(index, now);
        s.record(change.into_iter().collect(), now);
    }
}

#[derive(Serialize)]
struct Text {
    text: String,
    serial: u64,
}

#[tauri::command]
async fn text(state: State<'_, Shared>) -> Result<Text, String> {
    let s = lock(&state, "text", false);
    Ok(Text { text: s.work.as_ref().map(|w| w.doc.text()).unwrap_or_default(), serial: s.remote_gen })
}

#[derive(Serialize)]
struct Status {
    endpoint_id: String,
    qr_svg: String,
    device: u32,
    settings: Settings,
    history: String,
    connected: Option<String>,
    rtt_ms: Option<u64>,
    offset_ms: Option<i64>,
    problems: Vec<String>,
    peer_summary: Option<String>,
}

#[tauri::command]
async fn status(state: State<'_, Shared>) -> Result<Status, String> {
    let s = lock(&state, "status", false);
    Ok(Status {
        endpoint_id: s.endpoint_id.clone(),
        qr_svg: s.qr_svg.clone(),
        device: s.device.0,
        settings: s.settings.clone(),
        history: s.work.as_ref().map(|w| w.db.display().to_string()).unwrap_or_default(),
        connected: s.link.as_ref().map(|l| l.path.clone()),
        rtt_ms: s.link.as_ref().and_then(|l| l.rtt_ms),
        offset_ms: s.offset(),
        problems: s.measure.problems.iter().rev().take(5).cloned().collect(),
        peer_summary: s.measure.peer_summary.clone(),
    })
}

/// Saves the settings. Switching transport or History reopens the Work and reconnects, so both
/// sides say hello again; relay changes need a restart.
#[tauri::command]
async fn set_settings(state: State<'_, Shared>, settings: Settings) -> Result<bool, String> {
    let mut s = lock(&state, "set_settings", false);
    let old = std::mem::replace(&mut s.settings, settings);
    s.settings.dial = if s.settings.peer != old.peer { !s.settings.peer.trim().is_empty() } else { old.dial };
    s.settings.peer = s.settings.peer.trim().to_string();
    s.save_settings();
    let reopen = old.syncthing_mode != s.settings.syncthing_mode
        || old.iroh_history != s.settings.iroh_history
        || old.syncthing_history != s.settings.syncthing_history;
    if reopen {
        s.open_work();
    }
    if reopen || old.peer != s.settings.peer {
        if let Some(link) = &s.link {
            link.conn.close(0u32.into(), b"settings changed");
        }
    }
    Ok(old.relay_url != s.settings.relay_url || old.relay_only != s.settings.relay_only)
}

/// Starts measuring afresh (the connection record, kept across runs, is left alone).
#[tauri::command]
async fn reset(state: State<'_, Shared>) -> Result<(), String> {
    let (url, key) = {
        let s = lock(&state, "reset: settings", false);
        (s.settings.syncthing_url.clone(), s.settings.syncthing_key.clone())
    };
    let syncthing = if key.trim().is_empty() {
        None
    } else {
        tauri::async_runtime::spawn_blocking(move || syncthing::totals(&url, &key)).await.ok()
    };
    let mut s = lock(&state, "reset", false);
    s.measure = Measure::new(now_ms());
    if let Some(link) = &s.link {
        let st = link.conn.stats();
        s.measure.udp_base = (st.udp_tx.bytes, st.udp_rx.bytes);
    }
    match syncthing {
        Some(Ok(totals)) => s.measure.syncthing_base = Some(totals),
        Some(Err(e)) => s.problem(format!("Syncthing totals: {e}")),
        None => {}
    }
    Ok(())
}

#[tauri::command]
async fn results(state: State<'_, Shared>) -> Result<String, String> {
    Ok(summary(&state).await)
}

#[tauri::command]
async fn ask_peer_results(state: State<'_, Shared>) -> Result<bool, String> {
    let mut s = lock(&state, "ask_peer_results", false);
    let connected = s.link.is_some();
    s.send(Frame::SummaryRequest);
    Ok(connected)
}

/// What the editor measured: keystroke-to-paint times and long frames while typing, in ms.
#[tauri::command]
async fn frontend_metrics(state: State<'_, Shared>, input: Vec<f64>, long_frames: Vec<f64>) -> Result<(), String> {
    lock(&state, "frontend_metrics", false).measure.frontend(&input, &long_frames);
    Ok(())
}

/// This Device's ID in the History (random, kept) and its iroh key.
fn identity(dir: &Path) -> (DeviceId, iroh::SecretKey) {
    let file = dir.join("identity.txt");
    if let Some((device, key)) = std::fs::read_to_string(&file).ok().and_then(|text| {
        let mut lines = text.lines();
        let device: u32 = lines.next()?.parse().ok()?;
        let hex = lines.next()?;
        let bytes: Vec<u8> = (0..hex.len()).step_by(2).filter_map(|i| u8::from_str_radix(hex.get(i..i + 2)?, 16).ok()).collect();
        Some((device, iroh::SecretKey::from_bytes(&bytes.try_into().ok()?)))
    }) {
        return (DeviceId(device), key);
    }
    let key = iroh::SecretKey::generate();
    // The Device ID is drawn from fresh random bytes too (never 0).
    let random = iroh::SecretKey::generate().to_bytes();
    let device = u32::from_le_bytes(random[..4].try_into().expect("4 bytes")).max(1);
    let hex: String = key.to_bytes().iter().map(|b| format!("{b:02x}")).collect();
    let _ = std::fs::write(&file, format!("{device}\n{hex}\n"));
    (DeviceId(device), key)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_data_dir()?;
            std::fs::create_dir_all(&dir)?;
            let settings: Settings = std::fs::read_to_string(dir.join("settings.json"))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or_else(|| Settings {
                    name: if cfg!(mobile) { "Phone" } else { "PC" }.into(),
                    syncthing_url: "http://127.0.0.1:8384".into(),
                    ..Default::default()
                });
            let (device, key) = identity(&dir);
            let spike = Spike::new(Some(app.handle().clone()), dir, settings, device);
            let shared: Shared = Arc::new(Mutex::new(spike));
            app.manage(shared.clone());
            net::start(shared, key);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            edit,
            cursor,
            text,
            status,
            set_settings,
            reset,
            results,
            ask_peer_results,
            frontend_metrics
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spike(name: &str, device: u32) -> Spike {
        let dir = std::env::temp_dir().join(format!("spike_iroh_test_{name}_{}_{}", std::process::id(), now_ms()));
        let settings = Settings {
            syncthing_mode: true,
            syncthing_history: dir.join("Sync").join("work.db").display().to_string(),
            ..Default::default()
        };
        Spike::new(None, dir, settings, DeviceId(device))
    }

    fn db(s: &Spike) -> PathBuf {
        s.work.as_ref().unwrap().db.clone()
    }

    fn text(s: &Spike) -> String {
        s.work.as_ref().unwrap().doc.text()
    }

    /// Syncthing mode takes in what Syncthing brings as the app does: a newer file, and a
    /// Conflict copy when both Devices wrote before syncing.
    #[test]
    fn syncthing_mode_takes_in_files_and_conflict_copies() {
        let (mut a, mut b) = (spike("sa", 1), spike("sb", 2));
        type_text_closed(&mut a, 0, "Hello");
        std::fs::copy(db(&a), db(&b)).unwrap();
        b.tick(now_ms());
        assert_eq!(text(&b), "Hello");

        type_text_closed(&mut a, 5, " from A");
        type_text_closed(&mut b, 0, "B: ");
        // Syncthing finds both changed: it keeps B's as a Conflict copy beside A's.
        let copy = db(&a).with_file_name("work.sync-conflict-20261222-120000-ABCDEFG.db");
        std::fs::copy(db(&b), &copy).unwrap();
        a.tick(now_ms());
        assert_eq!(text(&a), "B: Hello from A");
        assert!(!copy.exists());
        assert_eq!(a.measure.conflict_copies, 1);
        assert!(a.summary(None).contains("Conflict copies of the History merged: 1"));
    }

    /// Types and closes the burst, recording its Change.
    fn type_text_closed(s: &mut Spike, index: usize, t: &str) {
        s.edit(s.remote_gen, index, 0, t, now_ms()).unwrap();
        let change = s.work.as_mut().unwrap().doc.close_burst(now_ms());
        s.record(change.into_iter().collect(), now_ms());
    }
}
