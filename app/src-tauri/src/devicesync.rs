//! Device sync in the app (ADR 0026): this Device's iroh node, and what the interface shows of
//! it. The node starts only when needed: for an Invite, a join, or a Vault that lists this
//! Device. A Device that never uses Device sync never contacts iroh's servers.

use std::path::Path;

use device_sync::{Ask, Node, State};
use serde::Serialize;

/// This Device's node, once started, and the Device asking to join, while the Author decides.
#[derive(Default)]
pub struct DeviceSync {
    pub node: Option<Node>,
    pub asking: Option<Ask>,
}

/// How the open Vault syncs through Device sync, for the status line and the Sync dialog.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct DeviceSyncView {
    /// "off", "waiting", "syncing" or "synced", for the line's look.
    pub state: String,
    pub line: String,
    /// The Vault's other Devices.
    pub devices: Vec<DevicePeer>,
}

/// One of the Vault's other Devices, as Device sync sees it now.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct DevicePeer {
    pub name: String,
    pub connected: bool,
}

/// An Invite, as the Invite dialog shows it.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct InviteView {
    pub link: String,
    /// The link as a QR code, an SVG image.
    pub qr: String,
    /// When it stops working, in milliseconds since 1970.
    pub expires_ms: u64,
}

/// A Device asking to join the Vault through an Invite: the Author accepts it by name.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct JoinAsk {
    pub name: String,
}

/// How the Vault in `root` syncs through Device sync: off unless the node syncs it.
pub fn view(node: Option<&Node>, root: &Path) -> DeviceSyncView {
    let Some(node) = node.filter(|node| node.syncs(root)) else {
        return DeviceSyncView { state: "off".into(), line: "Device sync is off".into(), devices: Vec::new() };
    };
    let status = node.status(root);
    let (state, line) = match status.state {
        State::Waiting => ("waiting", "Device sync: waiting for a Device"),
        State::Syncing => ("syncing", "Device sync: syncing"),
        State::Synced => ("synced", "Device sync: synced"),
    };
    let devices = status.peers.into_iter().map(|p| DevicePeer { name: p.name, connected: p.connected }).collect();
    DeviceSyncView { state: state.into(), line: line.into(), devices }
}

/// Makes ready to sync the Vault in `root` through Device sync, before its sync file is
/// written: Syncthing must never carry that file, which says what this Vault folder holds.
pub fn prepare(root: &Path) -> Result<(), String> {
    let Some(folder) = root.ancestors().find(|dir| dir.join(".stfolder").exists()) else {
        return Ok(()); // not in a Syncthing folder (yet)
    };
    crate::vault::add_ignore(folder, wrtier::sync::SYNC_FILE, "Device sync's own file: what this Device holds, never synced.")
}

/// The link as a QR code (an SVG image).
pub fn qr(link: &str) -> Result<String, String> {
    let code = qrcode::QrCode::new(link.as_bytes()).map_err(|e| e.to_string())?;
    Ok(code.render::<qrcode::render::svg::Color>().min_dimensions(240, 240).quiet_zone(true).build())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn syncthing_is_told_to_leave_the_sync_file_alone_once() {
        let dir = tempfile::tempdir().unwrap();
        // The Vault is a folder inside a Syncthing folder, whose .stignore has a pattern already.
        std::fs::create_dir(dir.path().join(".stfolder")).unwrap();
        std::fs::write(dir.path().join(".stignore"), "*.tmp\n").unwrap();
        let root = dir.path().join("Writing");
        std::fs::create_dir(&root).unwrap();

        prepare(&root).unwrap();
        prepare(&root).unwrap();

        let ignore = std::fs::read_to_string(dir.path().join(".stignore")).unwrap();
        assert_eq!(ignore.lines().filter(|l| l.trim() == ".sync.db").count(), 1, "{ignore}");
        assert!(ignore.lines().any(|l| l == "*.tmp"), "the pattern that was there stays");
        assert!(!root.join(".stignore").exists());
    }

    #[test]
    fn outside_a_syncthing_folder_nothing_is_written() {
        let dir = tempfile::tempdir().unwrap();
        prepare(dir.path()).unwrap();
        assert!(!dir.path().join(".stignore").exists());
    }

    #[test]
    fn a_vault_device_sync_doesnt_sync_reads_as_off() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(view(None, dir.path()), DeviceSyncView { state: "off".into(), line: "Device sync is off".into(), devices: Vec::new() });
    }
}
