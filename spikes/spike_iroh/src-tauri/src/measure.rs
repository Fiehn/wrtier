//! What the test measures, since the last Reset, and the results summary pasted into issue 01.

use std::collections::HashMap;
use std::fmt::Write as _;
use std::path::Path;

use serde::{Deserialize, Serialize};
use wrtier::ids::ChangeId;

/// One open lock, timed (ADR 0025's lock log, in small).
#[derive(Default)]
pub struct Holds {
    pub count: usize,
    pub max_wait_ms: f64,
    pub waits_over_16: usize,
    pub waits_over_50: usize,
    pub max_hold_ms: f64,
    pub max_hold_what: &'static str,
    pub holds_over_50: usize,
}

impl Holds {
    fn add(&mut self, what: &'static str, wait_ms: f64, hold_ms: f64) {
        self.count += 1;
        self.max_wait_ms = self.max_wait_ms.max(wait_ms);
        self.waits_over_16 += (wait_ms > 16.0) as usize;
        self.waits_over_50 += (wait_ms > 50.0) as usize;
        if hold_ms > self.max_hold_ms {
            self.max_hold_ms = hold_ms;
            self.max_hold_what = what;
        }
        self.holds_over_50 += (hold_ms > 50.0) as usize;
    }
}

/// How one connection went, for "how often is the relay needed". Kept across runs.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct ConnectionRecord {
    pub started_ms: u64,
    pub network: String,
    pub relay_only: bool,
    pub dialed: bool,
    /// Milliseconds from connecting until a direct path was first chosen, if ever.
    pub first_direct_after_ms: Option<u64>,
    pub direct_ms: u64,
    pub relay_ms: u64,
    pub ended_ms: Option<u64>,
}

#[derive(Default)]
pub struct Measure {
    pub started_ms: u64,
    /// Made → taken in, in ms, of each live Change from the peer whose made time is known.
    arrivals: Vec<f64>,
    untimed_arrivals: usize,
    /// The peer's made times (by its clock), waiting for their Changes to arrive.
    made: HashMap<ChangeId, u64>,
    pub sent_changes: usize,
    sent_change_bytes: Vec<usize>,
    pub received_changes: usize,
    received_change_bytes: usize,
    catch_up_sent: (usize, usize),
    catch_up_received: (usize, usize),
    pub measuring_bytes: usize,
    pub main: Holds,
    pub worker: Holds,
    input_ms: Vec<f64>,
    long_frames_ms: Vec<f64>,
    /// iroh's UDP bytes (sent, received) on connections that have since closed.
    pub udp_closed: (u64, u64),
    /// iroh's UDP bytes on the current connection when measuring started (or it opened).
    pub udp_base: (u64, u64),
    pub syncthing_base: Option<(u64, u64)>,
    pub conflict_copies: usize,
    pub problems: Vec<String>,
    pub peer_summary: Option<String>,
}

impl Measure {
    pub fn new(now_ms: u64) -> Self {
        Measure { started_ms: now_ms, ..Default::default() }
    }

    pub fn hold(&mut self, main: bool, what: &'static str, wait_ms: f64, hold_ms: f64) {
        if main { &mut self.main } else { &mut self.worker }.add(what, wait_ms, hold_ms);
    }

    pub fn made(&mut self, made: &[(ChangeId, u64)]) {
        self.made.extend(made.iter().copied());
    }

    /// A live Change from the peer was taken in at `now_ms`. `offset_ms`: the peer's clock
    /// minus this one's.
    pub fn arrived(&mut self, id: ChangeId, now_ms: u64, offset_ms: Option<i64>) {
        match (self.made.remove(&id), offset_ms) {
            (Some(made), Some(offset)) => self.arrivals.push(now_ms as f64 - (made as f64 - offset as f64)),
            _ => self.untimed_arrivals += 1,
        }
    }

    pub fn sent(&mut self, changes: usize, bytes: usize, catch_up: bool) {
        if catch_up {
            self.catch_up_sent.0 += changes;
            self.catch_up_sent.1 += bytes;
        } else {
            self.sent_changes += changes;
            if changes > 0 {
                // One entry per Change, at the frame's average, so a median per Change reads right.
                self.sent_change_bytes.extend(std::iter::repeat_n(bytes / changes, changes));
            }
        }
    }

    pub fn received(&mut self, changes: usize, bytes: usize, catch_up: bool) {
        if catch_up {
            self.catch_up_received.0 += changes;
            self.catch_up_received.1 += bytes;
        } else {
            self.received_changes += changes;
            self.received_change_bytes += bytes;
        }
    }

    pub fn frontend(&mut self, input_ms: &[f64], long_frames_ms: &[f64]) {
        self.input_ms.extend_from_slice(input_ms);
        self.long_frames_ms.extend_from_slice(long_frames_ms);
    }
}

/// Everything the summary needs from outside the measurements.
pub struct Context<'a> {
    pub name: &'a str,
    pub syncthing_mode: bool,
    pub network: &'a str,
    pub relay: &'a str,
    pub now_ms: u64,
    pub connected: Option<String>,
    pub offset_ms: Option<i64>,
    pub rtt_ms: Option<u64>,
    /// iroh's UDP bytes (sent, received) on the current connection, now.
    pub udp_now: Option<(u64, u64)>,
    pub syncthing_now: Option<Result<(u64, u64), String>>,
    pub history: Option<(String, usize, usize)>,
    pub connections_file: &'a Path,
    pub current_connection: Option<&'a ConnectionRecord>,
}

fn stats(values: &[f64]) -> String {
    if values.is_empty() {
        return "none".into();
    }
    let mut v = values.to_vec();
    v.sort_by(|a, b| a.total_cmp(b));
    let at = |p: f64| v[((v.len() - 1) as f64 * p).round() as usize];
    format!("n={}, median {:.0} ms, p95 {:.0} ms, max {:.0} ms", v.len(), at(0.5), at(0.95), v[v.len() - 1])
}

fn kib(bytes: u64) -> String {
    if bytes < 10 * 1024 { format!("{bytes} B") } else { format!("{:.1} KiB", bytes as f64 / 1024.0) }
}

impl Measure {
    pub fn summary(&self, cx: &Context) -> String {
        let mut s = String::new();
        let minutes = cx.now_ms.saturating_sub(self.started_ms) as f64 / 60_000.0;
        let transport = if cx.syncthing_mode { "Syncthing (Changes through the Syncthing folder)" } else { "iroh" };
        let _ = writeln!(s, "#### {} ({}), {}, network \"{}\"", cx.name, std::env::consts::OS, transport, cx.network);
        let _ = writeln!(s, "{:.1} minutes measured. Relay: {}.", minutes, cx.relay);
        if let Some((path, changes, chars)) = &cx.history {
            let _ = writeln!(s, "History: {path} ({changes} Changes, {chars} characters).");
        }
        let _ = writeln!(s);
        let _ = writeln!(s, "**Typing to arriving** (a Change made on the peer → taken in here; a Change is made {} s after the last keystroke of a burst):", wrtier::doc::BURST_PAUSE_MS / 1000);
        let _ = writeln!(s, "- {}", stats(&self.arrivals));
        if self.untimed_arrivals > 0 {
            let _ = writeln!(s, "- {} more arrived without a made time (clock offset unknown, or made while disconnected)", self.untimed_arrivals);
        }
        let _ = writeln!(s);
        let _ = writeln!(s, "**Stutter:**");
        let _ = writeln!(s, "- Keystroke to paint: {}; over 50 ms: {}", stats(&self.input_ms), self.input_ms.iter().filter(|&&m| m > 50.0).count());
        let _ = writeln!(s, "- Long frames while typing (over 50 ms): {}", if self.long_frames_ms.is_empty() { "none".into() } else { stats(&self.long_frames_ms) });
        let _ = writeln!(
            s,
            "- Main thread (typing's commands): {} lock takes, longest wait {:.1} ms, waits over 16 ms: {}, over 50 ms: {}",
            self.main.count, self.main.max_wait_ms, self.main.waits_over_16, self.main.waits_over_50
        );
        let _ = writeln!(
            s,
            "- Longest lock hold: main {:.1} ms ({}), worker {:.1} ms ({}); worker holds over 50 ms: {}",
            self.main.max_hold_ms, self.main.max_hold_what, self.worker.max_hold_ms, self.worker.max_hold_what, self.worker.holds_over_50
        );
        let _ = writeln!(s);
        let _ = writeln!(s, "**Bytes:**");
        let sent: usize = self.sent_change_bytes.iter().sum();
        let mut per = self.sent_change_bytes.clone();
        per.sort();
        let median = per.get(per.len() / 2).copied().unwrap_or(0);
        if !cx.syncthing_mode {
            let _ = writeln!(
                s,
                "- Changes sent: {}, encoded {} in all, median {} B per Change",
                self.sent_changes, kib(sent as u64), median
            );
            let _ = writeln!(s, "- Changes received: {}, encoded {}", self.received_changes, kib(self.received_change_bytes as u64));
            if self.catch_up_sent.0 + self.catch_up_received.0 > 0 {
                let _ = writeln!(
                    s,
                    "- Catching up on connecting: sent {} Changes ({}), received {} ({})",
                    self.catch_up_sent.0, kib(self.catch_up_sent.1 as u64), self.catch_up_received.0, kib(self.catch_up_received.1 as u64)
                );
            }
        } else {
            let _ = writeln!(s, "- Changes made here: {}; taken in from the peer: {}", self.sent_changes, self.received_changes);
        }
        if let Some((tx, rx)) = cx.udp_now {
            let tx = self.udp_closed.0 + tx.saturating_sub(self.udp_base.0);
            let rx = self.udp_closed.1 + rx.saturating_sub(self.udp_base.1);
            let what = if cx.syncthing_mode { "only clock pings and measuring: Changes go through Syncthing" } else { "QUIC and encryption overhead, keep-alives and acks included" };
            let _ = writeln!(s, "- iroh on the wire (UDP payload): sent {}, received {} ({what}); of that, measuring frames sent: {}", kib(tx), kib(rx), kib(self.measuring_bytes as u64));
            if !cx.syncthing_mode && self.sent_changes > 0 {
                let _ = writeln!(s, "  - sent per Change made here: {} B (all of the above, divided)", (tx.saturating_sub(self.measuring_bytes as u64)) / self.sent_changes as u64);
            }
        }
        match (&self.syncthing_base, &cx.syncthing_now) {
            (Some(base), Some(Ok(now))) => {
                let (out, inn) = (now.0.saturating_sub(base.0), now.1.saturating_sub(base.1));
                let _ = writeln!(s, "- Syncthing, all its connections (REST totals): sent {}, received {}", kib(out), kib(inn));
                if cx.syncthing_mode && self.sent_changes > 0 {
                    let _ = writeln!(s, "  - sent per Change made here: {} B", out / self.sent_changes as u64);
                }
            }
            (_, Some(Err(e))) => {
                let _ = writeln!(s, "- Syncthing totals not read: {e}");
            }
            _ => {}
        }
        if self.conflict_copies > 0 {
            let _ = writeln!(s, "- Conflict copies of the History merged: {}", self.conflict_copies);
        }
        let _ = writeln!(s);
        let _ = writeln!(s, "**Connection:**");
        match &cx.connected {
            Some(path) => {
                let _ = writeln!(
                    s,
                    "- Now: {path}, round trip {}, clock offset to peer {}",
                    cx.rtt_ms.map_or("?".into(), |r| format!("{r} ms")),
                    cx.offset_ms.map_or("unknown".into(), |o| format!("{o:+} ms"))
                );
            }
            None => {
                let _ = writeln!(s, "- Now: not connected");
            }
        }
        let _ = write!(s, "{}", relay_summary(cx.connections_file, cx.current_connection));
        if !self.problems.is_empty() {
            let _ = writeln!(s);
            let _ = writeln!(s, "**Problems:**");
            for p in self.problems.iter().rev().take(10) {
                let _ = writeln!(s, "- {p}");
            }
        }
        s
    }
}

/// How often the relay was needed, from every connection on record, by network.
fn relay_summary(file: &Path, current: Option<&ConnectionRecord>) -> String {
    let mut records: Vec<ConnectionRecord> = std::fs::read_to_string(file)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect();
    records.extend(current.cloned());
    let records: Vec<&ConnectionRecord> = records.iter().filter(|r| !r.relay_only && r.direct_ms + r.relay_ms > 0).collect();
    if records.is_empty() {
        return "- No connections on record yet\n".into();
    }
    let mut by_network: Vec<(&str, Vec<&ConnectionRecord>)> = Vec::new();
    for r in records {
        match by_network.iter_mut().find(|(n, _)| *n == r.network) {
            Some((_, v)) => v.push(r),
            None => by_network.push((&r.network, vec![r])),
        }
    }
    let mut s = String::from("- Connections on record (relay-only test runs left out):\n");
    for (network, rs) in by_network {
        let went_direct: Vec<u64> = rs.iter().filter_map(|r| r.first_direct_after_ms).collect();
        let relay: u64 = rs.iter().map(|r| r.relay_ms).sum();
        let total: u64 = rs.iter().map(|r| r.relay_ms + r.direct_ms).sum();
        let mut sorted = went_direct.clone();
        sorted.sort();
        let _ = writeln!(
            s,
            "  - \"{network}\": {} connections, {} went direct (median after {}), {:.0}% of connected time through the relay",
            rs.len(),
            went_direct.len(),
            sorted.get(sorted.len() / 2).map_or("-".into(), |ms| format!("{:.1} s", *ms as f64 / 1000.0)),
            100.0 * relay as f64 / total.max(1) as f64
        );
    }
    s
}
