//! Device sync in the app (ADR 0026): this Device's iroh node, and what the interface shows of
//! it. The node starts only when needed: for an Invite, a join, or a Vault that lists this
//! Device. A Device that never uses Device sync never contacts iroh's servers.

use std::path::Path;

use device_sync::{Ask, Node, State, Status};
use serde::Serialize;
use wrtier::files::{NotSynced, RefusedFile};
use wrtier::ids::DeviceId;
use wrtier::sync::Bundles;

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
    /// "off", "waiting", "syncing", "synced" or "problem" (something to look at), for the line's look.
    pub state: String,
    pub line: String,
    /// The Vault's other Devices.
    pub devices: Vec<DevicePeer>,
    /// The Vault's files Device sync doesn't send, with why.
    pub not_synced: Vec<FileNote>,
    /// This Device's disk is too full to take everything in.
    pub full: bool,
}

/// A file in the Vault, and what's the matter with it.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
pub struct FileNote {
    pub path: String,
    pub reason: String,
}

/// What Device sync's file says about the files in the Vault.
#[derive(Default)]
pub struct Notes {
    pub refused: Vec<RefusedFile>,
    pub not_synced: Vec<NotSynced>,
    pub full: bool,
}

impl Notes {
    pub fn read(root: &Path, device: DeviceId) -> Result<Notes, String> {
        let read = || -> Result<Notes, Box<dyn std::error::Error + Send + Sync>> {
            let bundles = Bundles::open(root, device)?;
            Ok(Notes { refused: bundles.refused()?, not_synced: bundles.not_synced()?, full: bundles.full()? })
        };
        read().map_err(|e| e.to_string())
    }
}

/// One of the Vault's other Devices, as Device sync sees it now.
#[derive(Serialize, Clone, Debug, PartialEq, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
pub struct DevicePeer {
    pub name: String,
    pub connected: bool,
    /// The Refused files it sent.
    pub refused: Vec<FileNote>,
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

/// How a Vault syncs through Device sync: off without a `status`, for one the node doesn't sync.
pub fn view(status: Option<Status>, notes: Notes) -> DeviceSyncView {
    let Some(status) = status else {
        return DeviceSyncView { state: "off".into(), line: "Device sync is off".into(), devices: Vec::new(), not_synced: Vec::new(), full: false };
    };
    let (state, line) = match status.state {
        State::Waiting => ("waiting", "Device sync: waiting for a Device"),
        State::Syncing => ("syncing", "Device sync: syncing"),
        State::Synced => ("synced", "Device sync: synced"),
    };
    // What the Author should look at comes before how it's going, which the list shows anyway.
    let warning = match notes.refused.as_slice() {
        _ if notes.full => Some("Device sync: this Device's disk is nearly full".to_string()),
        [] => None,
        [one] => Some(match status.peers.iter().find(|p| one.from == Some(p.device)) {
            Some(peer) => format!("Device sync: refused a file from {}", peer.name),
            None => "Device sync: refused a file".into(),
        }),
        several => Some(format!("Device sync: refused {} files", several.len())),
    };
    let (state, line) = match warning {
        Some(line) => ("problem", line),
        None => (state, line.to_string()),
    };
    let listed: Vec<DeviceId> = status.peers.iter().map(|p| p.device).collect();
    let from_listed = |r: &RefusedFile| r.from.is_some_and(|from| listed.contains(&from));
    let devices = status.peers.into_iter().map(|p| {
        let refused = notes.refused.iter().filter(|r| r.from == Some(p.device));
        DevicePeer {
            name: p.name, connected: p.connected,
            refused: refused.map(|r| FileNote { path: r.path.clone(), reason: r.reason.clone() }).collect(),
        }
    }).collect();
    // One from a Device that isn't in the list: still said.
    let unlisted = notes.refused.iter().filter(|r| !from_listed(r))
        .map(|r| FileNote { path: r.path.clone(), reason: format!("refused: {}", r.reason) });
    let not_synced = notes.not_synced.iter().map(|n| FileNote { path: n.path.clone(), reason: n.reason.clone() }).chain(unlisted).collect();
    DeviceSyncView { state: state.into(), line, devices, not_synced, full: notes.full }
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
        let off = view(None, Notes::default());
        assert_eq!((off.state.as_str(), off.line.as_str(), off.devices.len()), ("off", "Device sync is off", 0));
    }

    fn synced_with_two() -> Option<Status> {
        let peers = [(1, "Laptop", true), (3, "Desktop", false)];
        let peers = peers.map(|(id, name, connected)| device_sync::Peer { device: DeviceId(id), name: name.into(), connected });
        Some(Status { state: State::Synced, peers: peers.into() })
    }

    fn refused(path: &str, from: Option<u32>) -> RefusedFile {
        RefusedFile { path: path.into(), reason: "not a font".into(), from: from.map(DeviceId) }
    }

    fn note(path: &str, reason: &str) -> FileNote {
        FileNote { path: path.into(), reason: reason.into() }
    }

    #[test]
    fn a_refused_file_is_listed_under_the_device_that_sent_it_and_the_line_warns() {
        let one = Notes { refused: vec![refused("fonts/x.ttf", Some(1))], ..Notes::default() };
        let shown = view(synced_with_two(), one);
        assert_eq!((shown.state.as_str(), shown.line.as_str()), ("problem", "Device sync: refused a file from Laptop"));
        assert_eq!(shown.devices[0].refused, [note("fonts/x.ttf", "not a font")]);
        assert!(shown.devices[1].refused.is_empty());

        // From several, and one from a Device no longer in the Vault, which has no place in the list.
        let more = Notes { refused: vec![refused("fonts/x.ttf", Some(1)), refused("fonts/y.ttf", Some(3)), refused("fonts/z.ttf", Some(9))], ..Notes::default() };
        let shown = view(synced_with_two(), more);
        assert_eq!(shown.line, "Device sync: refused 3 files");
        assert_eq!(shown.devices[1].refused, [note("fonts/y.ttf", "not a font")]);
        assert_eq!(shown.not_synced, [note("fonts/z.ttf", "refused: not a font")]);
    }

    #[test]
    fn files_not_sent_are_listed_with_why_and_a_nearly_full_disk_is_warned_of() {
        let not_synced = vec![NotSynced { path: "Rain.images/map.png".into(), reason: "larger than 64 MiB".into() }];
        let shown = view(synced_with_two(), Notes { not_synced: not_synced.clone(), ..Notes::default() });
        assert_eq!((shown.state.as_str(), shown.line.as_str(), shown.full), ("synced", "Device sync: synced", false));
        assert_eq!(shown.not_synced, [note("Rain.images/map.png", "larger than 64 MiB")]);

        let shown = view(synced_with_two(), Notes { full: true, ..Notes::default() });
        assert_eq!((shown.state.as_str(), shown.line.as_str(), shown.full), ("problem", "Device sync: this Device's disk is nearly full", true));
    }
}
