//! What an idle iroh connection costs: two endpoints on this machine (iroh's public relays and
//! address lookup, as the spike uses), connected and silent for a minute, with the bytes and
//! QUIC frames sent counted. `cargo run --release --example idle [keepalive-seconds]`
//! (no argument: iroh's defaults).

use std::time::Duration;

use iroh::Endpoint;
use iroh::endpoint::{QuicTransportConfig, presets};

const ALPN: &[u8] = b"idle-test/0";

#[tokio::main(flavor = "multi_thread")]
async fn main() {
    let keepalive: Option<u64> = std::env::args().nth(1).and_then(|a| a.parse().ok());
    let config = || {
        let mut b = QuicTransportConfig::builder();
        if let Some(s) = keepalive {
            b = b.keep_alive_interval(Duration::from_secs(s)).default_path_keep_alive_interval(Duration::from_secs(s));
        }
        b.build()
    };
    let a = Endpoint::builder(presets::N0).transport_config(config()).bind().await.unwrap();
    let b = Endpoint::builder(presets::N0).transport_config(config()).alpns(vec![ALPN.to_vec()]).bind().await.unwrap();
    b.online().await;
    let b_id = b.id();
    let accept = tokio::spawn(async move {
        let conn = b.accept().await.unwrap().await.unwrap();
        conn.closed().await;
    });
    let conn = a.connect(b_id, ALPN).await.unwrap();
    // Let hole punching and path setup finish before counting.
    tokio::time::sleep(Duration::from_secs(10)).await;
    let s0 = conn.stats();
    tokio::time::sleep(Duration::from_secs(60)).await;
    let s1 = conn.stats();
    let paths = conn.paths();
    let open: Vec<String> = paths.iter().map(|p| format!("{}{}", if p.is_relay() { "relay" } else { "ip" }, if p.is_selected() { "*" } else { "" })).collect();
    let f = |g: fn(&iroh::endpoint::ConnectionStats) -> u64| g(&s1) - g(&s0);
    println!("keep-alive: {}", keepalive.map_or("iroh default (5 s)".into(), |s| format!("{s} s")));
    println!("paths open: {} {:?}", open.len(), open);
    println!("one side, 60 s idle: UDP sent {} B in {} datagrams, received {} B in {} datagrams",
        f(|s| s.udp_tx.bytes), f(|s| s.udp_tx.datagrams), f(|s| s.udp_rx.bytes), f(|s| s.udp_rx.datagrams));
    println!("frames sent: ping {}, acks {}, path_acks {}, path_challenge {}, path_response {}, observed_addr {}, new_cid {}, reach_out {}",
        f(|s| s.frame_tx.ping), f(|s| s.frame_tx.acks), f(|s| s.frame_tx.path_acks), f(|s| s.frame_tx.path_challenge),
        f(|s| s.frame_tx.path_response), f(|s| s.frame_tx.observed_addr), f(|s| s.frame_tx.path_new_connection_id + s.frame_tx.new_connection_id), f(|s| s.frame_tx.reach_out));
    conn.close(0u32.into(), b"done");
    accept.abort();
}
