//! iroh: one endpoint per Device, one connection to the peer, one two-way stream of frames.
//! The Device whose settings name the peer dials it (and dials again when the connection
//! drops); the other only accepts.

use std::time::Duration;

use iroh::endpoint::{Connection, presets};
use iroh::{Endpoint, EndpointId, RelayMode, RelayUrl, SecretKey};

use crate::measure::ConnectionRecord;
use crate::wire::Frame;
use crate::{Link, Shared, lock, now_ms};

pub const ALPN: &[u8] = b"wrtier/spike-iroh/0";
const MAX_FRAME: usize = 64 << 20;

pub fn start(shared: Shared, key: SecretKey) {
    let net = shared.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(e) = run(net.clone(), key).await {
            lock(&net, "net: failed", false).problem(format!("iroh didn't start: {e}"));
        }
    });
    // The burst timer, and in Syncthing mode, looking for what Syncthing brought.
    let timer = shared;
    tauri::async_runtime::spawn(async move {
        let mut every = tokio::time::interval(Duration::from_millis(250));
        loop {
            every.tick().await;
            lock(&timer, "tick", false).tick(now_ms());
        }
    });
}

async fn run(shared: Shared, key: SecretKey) -> Result<(), String> {
    let (relay_url, relay_only) = {
        let s = lock(&shared, "net: settings", false);
        (s.settings.relay_url.trim().to_string(), s.settings.relay_only)
    };
    let mut builder = Endpoint::builder(presets::N0).secret_key(key).alpns(vec![ALPN.to_vec()]);
    if !relay_url.is_empty() {
        let url: RelayUrl = relay_url.parse().map_err(|e| format!("relay address: {e}"))?;
        builder = builder.relay_mode(RelayMode::Custom(url.into()));
    }
    if relay_only {
        builder = builder.clear_ip_transports();
    }
    let ep = builder.bind().await.map_err(|e| e.to_string())?;
    let id = ep.id().to_string();
    let qr = qrcode::QrCode::new(id.as_bytes())
        .map(|code| code.render::<qrcode::render::svg::Color>().min_dimensions(220, 220).build())
        .unwrap_or_default();
    {
        let mut s = lock(&shared, "net: started", false);
        s.endpoint_id = id;
        s.qr_svg = qr;
    }
    tauri::async_runtime::spawn(dial(shared.clone(), ep.clone()));
    accept(shared, ep).await;
    Ok(())
}

async fn accept(shared: Shared, ep: Endpoint) {
    while let Some(incoming) = ep.accept().await {
        let conn = match incoming.await {
            Ok(conn) => conn,
            Err(e) => {
                lock(&shared, "net: accept", false).problem(format!("incoming connection failed: {e}"));
                continue;
            }
        };
        let remote = conn.remote_id().to_string();
        {
            let mut s = lock(&shared, "net: accept", false);
            if s.settings.peer.is_empty() {
                // The first Device to connect becomes the peer; this side keeps accepting.
                s.settings.peer = remote;
                s.settings.dial = false;
                s.save_settings();
            } else if s.settings.peer != remote {
                conn.close(1u32.into(), b"not this Device's peer");
                continue;
            }
        }
        tauri::async_runtime::spawn(connection(shared.clone(), conn, false));
    }
}

async fn dial(shared: Shared, ep: Endpoint) {
    loop {
        let (peer, dial, connected) = {
            let s = lock(&shared, "net: dial?", false);
            (s.settings.peer.clone(), s.settings.dial, s.link.is_some())
        };
        if dial && !connected {
            if let Ok(id) = peer.parse::<EndpointId>() {
                match tokio::time::timeout(Duration::from_secs(30), ep.connect(id, ALPN)).await {
                    Ok(Ok(conn)) => connection(shared.clone(), conn, true).await,
                    Ok(Err(e)) => {
                        lock(&shared, "net: dial", false).problem(format!("connecting: {e}"));
                    }
                    Err(_) => {
                        lock(&shared, "net: dial", false).problem("connecting: no answer in 30 s");
                    }
                }
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

/// One connection, until it closes.
async fn connection(shared: Shared, conn: Connection, dialed: bool) {
    let streams = if dialed { conn.open_bi().await } else { conn.accept_bi().await };
    let (mut send, mut recv) = match streams {
        Ok(s) => s,
        Err(e) => {
            lock(&shared, "net: stream", false).problem(format!("opening the stream: {e}"));
            return;
        }
    };
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Frame>();
    let serial = {
        let mut s = lock(&shared, "net: connected", false);
        if let Some(old) = s.link.take() {
            old.conn.close(0u32.into(), b"replaced");
        }
        s.next_serial += 1;
        let serial = s.next_serial;
        let record = ConnectionRecord {
            started_ms: now_ms(),
            network: s.settings.network.clone(),
            relay_only: s.settings.relay_only,
            dialed,
            ..Default::default()
        };
        s.link = Some(Link { serial, tx: tx.clone(), conn: conn.clone(), ready: false, record, path: "connecting".into(), rtt_ms: None });
        s.measure.udp_base = (0, 0);
        s.clock.clear();
        let version = s.work.as_ref().map(|w| w.doc.version()).unwrap_or_default();
        let hello = Frame::Hello {
            device: s.device.0,
            syncthing: s.settings.syncthing_mode,
            version: version.into_iter().map(|(d, c)| (d.0, c)).collect(),
        };
        s.send(hello);
        serial
    };

    // Writes queued frames, in order.
    let writer = tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if send.write_all(&frame.encode()).await.is_err() {
                break;
            }
        }
    });
    // Pings for the clock offset: a few quickly, then every 10 s. Also polls which path is in
    // use, once a second, for the relay record.
    let watcher = {
        let shared = shared.clone();
        let conn = conn.clone();
        tokio::spawn(async move {
            let mut second = 0u64;
            loop {
                if second < 5 || second % 10 == 0 {
                    lock(&shared, "net: ping", false).send(Frame::Ping { t1: now_ms() });
                }
                tokio::time::sleep(Duration::from_secs(1)).await;
                second += 1;
                watch_paths(&shared, &conn, serial);
            }
        })
    };

    let ended = read_frames(&shared, &mut recv, serial).await;

    writer.abort();
    watcher.abort();
    let mut s = lock(&shared, "net: closed", false);
    if let Err(e) = ended {
        s.problem(format!("connection ended: {e}"));
    }
    if s.link.as_ref().is_some_and(|l| l.serial == serial) {
        let link = s.link.take().expect("checked");
        let st = link.conn.stats();
        let base = s.measure.udp_base;
        s.measure.udp_closed.0 += st.udp_tx.bytes.saturating_sub(base.0);
        s.measure.udp_closed.1 += st.udp_rx.bytes.saturating_sub(base.1);
        s.measure.udp_base = (0, 0);
        let mut record = link.record;
        record.ended_ms = Some(now_ms());
        if let Ok(line) = serde_json::to_string(&record) {
            use std::io::Write;
            let file = s.dir.join("connections.jsonl");
            if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(file) {
                let _ = writeln!(f, "{line}");
            }
        }
    }
    conn.close(0u32.into(), b"done");
}

/// Notes which path carries the connection this second: direct or through the relay.
fn watch_paths(shared: &Shared, conn: &Connection, serial: u64) {
    let paths = conn.paths();
    let selected = paths.iter().find(|p| p.is_selected());
    let (relay, text, rtt) = match &selected {
        Some(p) if p.is_relay() => (Some(true), format!("through the relay ({:?})", p.remote_addr()), p.rtt()),
        Some(p) => (Some(false), format!("direct ({:?})", p.remote_addr()), p.rtt()),
        None => (None, "no path chosen yet".to_string(), Duration::ZERO),
    };
    let mut s = lock(shared, "net: paths", false);
    let Some(link) = s.link.as_mut().filter(|l| l.serial == serial) else { return };
    link.path = text;
    link.rtt_ms = selected.is_some().then(|| rtt.as_millis() as u64);
    match relay {
        Some(true) => link.record.relay_ms += 1000,
        Some(false) => {
            link.record.direct_ms += 1000;
            if link.record.first_direct_after_ms.is_none() {
                link.record.first_direct_after_ms = Some(now_ms().saturating_sub(link.record.started_ms));
            }
        }
        None => {}
    }
}

async fn read_frames(shared: &Shared, recv: &mut iroh::endpoint::RecvStream, serial: u64) -> Result<(), String> {
    loop {
        let mut len = [0u8; 4];
        if let Err(e) = recv.read_exact(&mut len).await {
            return Err(e.to_string());
        }
        let len = u32::from_be_bytes(len) as usize;
        if len > MAX_FRAME {
            return Err(format!("frame of {len} bytes"));
        }
        let mut body = vec![0u8; len];
        recv.read_exact(&mut body).await.map_err(|e| e.to_string())?;
        let frame = Frame::decode(&body)?;
        let now = now_ms();
        match frame {
            Frame::Hello { device, syncthing, version } => {
                lock(shared, "net: hello", false).hello(serial, device, syncthing, version);
            }
            Frame::Changes { catch_up, changes } => {
                // Counted as the frame's size: the Changes plus a few bytes of framing.
                lock(shared, "take in", false).take_in(changes, catch_up, len, now);
            }
            Frame::Made(made) => {
                lock(shared, "net: made", false).measure.made(&made);
            }
            Frame::Ping { t1 } => {
                lock(shared, "net: ping", false).send(Frame::Pong { t1, t2: now });
            }
            Frame::Pong { t1, t2 } => {
                let rtt = now.saturating_sub(t1);
                let offset = t2 as i64 - ((t1 + now) / 2) as i64;
                let mut s = lock(shared, "net: pong", false);
                s.clock.push((rtt, offset));
                if s.clock.len() > 30 {
                    s.clock.remove(0);
                }
            }
            Frame::SummaryRequest => {
                let summary = crate::summary(shared).await;
                lock(shared, "net: summary", false).send(Frame::Summary(summary));
            }
            Frame::Summary(text) => {
                lock(shared, "net: summary", false).measure.peer_summary = Some(text);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{Settings, Spike};
    use std::sync::{Arc, Mutex};
    use wrtier::ids::DeviceId;

    fn spike(name: &str, device: u32) -> Shared {
        let dir = std::env::temp_dir().join(format!("spike_iroh_test_{name}_{}_{}", std::process::id(), now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let settings = Settings { name: name.into(), ..Default::default() };
        Arc::new(Mutex::new(Spike::new(None, dir, settings, DeviceId(device))))
    }

    fn text(s: &Shared) -> String {
        lock(s, "test", false).work.as_ref().unwrap().doc.text()
    }

    /// Types at `index` and closes the burst at once (instead of waiting out the pause).
    fn type_text(s: &Shared, index: usize, t: &str) {
        let mut s = lock(s, "test", false);
        let base = s.remote_gen;
        s.edit(base, index, 0, t, now_ms()).unwrap();
        s.tick(now_ms() + wrtier::doc::BURST_PAUSE_MS);
    }

    async fn until(what: &str, mut f: impl FnMut() -> bool) {
        for _ in 0..200 {
            if f() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("timed out waiting for {what}");
    }

    /// Two Devices on local iroh endpoints: what one wrote before connecting catches the other
    /// up, then typing on either side arrives on the other, in the History file too.
    #[tokio::test]
    async fn changes_travel_both_ways_through_iroh() {
        let (a, b) = (spike("a", 1), spike("b", 2));
        type_text(&a, 0, "Hello");

        let ep_a = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.unwrap();
        let ep_b = Endpoint::builder(presets::Minimal).alpns(vec![ALPN.to_vec()]).bind().await.unwrap();
        let accepting = {
            let (b, ep_b) = (b.clone(), ep_b.clone());
            tokio::spawn(async move {
                let conn = ep_b.accept().await.unwrap().await.unwrap();
                connection(b, conn, false).await;
            })
        };
        let conn = ep_a.connect(ep_b.addr(), ALPN).await.unwrap();
        let dialing = tokio::spawn(connection(a.clone(), conn, true));

        until("the catch-up", || text(&b) == "Hello").await;
        until("both sides ready", || {
            [&a, &b].iter().all(|s| lock(s, "test", false).link.as_ref().is_some_and(|l| l.ready))
        })
        .await;
        type_text(&b, 5, " world");
        until("B's typing on A", || text(&a) == "Hello world").await;
        type_text(&a, 0, "Oh. ");
        until("A's typing on B", || text(&b) == "Oh. Hello world").await;

        // The receiving side's History file has it too, and the arrival was timed.
        let db_b = lock(&b, "test", false).work.as_ref().unwrap().db.clone();
        let (_, from_file) = wrtier::storage::load(&db_b, DeviceId(2)).unwrap();
        assert_eq!(from_file.text(), "Oh. Hello world");
        until("a clock offset", || lock(&b, "test", false).offset().is_some()).await;
        let summary = lock(&b, "test", false).summary(None);
        assert!(summary.contains("n=1"), "{summary}");

        accepting.abort();
        dialing.abort();
    }
}
