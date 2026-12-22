//! Syncthing's own byte counters, read from its REST API, so its traffic for the same writing
//! can be set beside iroh's. Plain HTTP only (Syncthing's GUI default on desktop).

use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

/// (sent, received) bytes over all of Syncthing's connections, from `/rest/system/connections`.
pub fn totals(url: &str, api_key: &str) -> Result<(u64, u64), String> {
    if api_key.trim().is_empty() {
        return Err("no Syncthing API key set".into());
    }
    let host = url.trim().strip_prefix("http://").ok_or("the Syncthing address must start with http://")?.trim_end_matches('/');
    let addr = std::net::ToSocketAddrs::to_socket_addrs(host).map_err(|e| e.to_string())?.next().ok_or("no address")?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_secs(2)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(3))).map_err(|e| e.to_string())?;
    let request = format!(
        "GET /rest/system/connections HTTP/1.1\r\nHost: {host}\r\nX-API-Key: {}\r\nConnection: close\r\n\r\n",
        api_key.trim()
    );
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut response = Vec::new();
    stream.read_to_end(&mut response).map_err(|e| e.to_string())?;
    let response = String::from_utf8_lossy(&response);
    let (head, body) = response.split_once("\r\n\r\n").ok_or("odd response from Syncthing")?;
    if !head.starts_with("HTTP/1.1 200") && !head.starts_with("HTTP/1.0 200") {
        return Err(head.lines().next().unwrap_or("").to_string());
    }
    // Chunked replies put a hex length line before the JSON: start at the first brace.
    let json = body.find('{').map(|i| &body[i..]).ok_or("no JSON in Syncthing's reply")?;
    let json = &json[..json.rfind('}').map_or(json.len(), |i| i + 1)];
    let value: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let total = &value["total"];
    let out = total["outBytesTotal"].as_u64().ok_or("no outBytesTotal")?;
    let inn = total["inBytesTotal"].as_u64().ok_or("no inBytesTotal")?;
    Ok((out, inn))
}
