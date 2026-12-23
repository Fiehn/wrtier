//! Invites (GLOSSARY.md): how one more Device joins a Vault's Device sync. A Device in the
//! Vault makes an Invite, a single-use link valid for 15 minutes. The joining Device opens it,
//! connects to the inviting one and gives its name; the Author accepts it there by name.
//!
//! The Vault's Devices are kept in `vault.db`, each with its public key (`device/<ID>`, field
//! `key`), so every Device in the Vault learns of a newcomer as `vault.db` syncs: joining
//! through any one Device introduces it to all of them.
//!
//! For now a Device joins only a Vault whose folder it already holds (through Syncthing, for
//! example), and uses that folder in place.
//!
//! Nothing here knows about the network: the joining runs over any two-way connection.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use crate::change::device_record;
use crate::ids::DeviceId;
use crate::storage;
use crate::sync::{self, read_frame, write_frame, Bundles, Reader, Result, Writer, VAULT_FILE};

/// How long an Invite works.
pub const INVITE_MS: u64 = 15 * 60 * 1000;

/// The record in `vault.db` holding the Vault ID (field `id`).
pub const VAULT_RECORD: &str = "vault";
pub const VAULT_ID_FIELD: &str = "id";
/// The field of a Device's record holding its public key.
pub const KEY_FIELD: &str = "key";

/// This Device, as Device sync knows it.
#[derive(Clone, Debug)]
pub struct ThisDevice {
    /// The ID its Changes are made under.
    pub device: DeviceId,
    pub name: String,
    /// Its public key, as text: what other Devices know it by.
    pub key: String,
    /// Where other Devices can reach it, as text.
    pub address: String,
}

/// A Device in the Vault.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Member {
    pub device: DeviceId,
    pub name: String,
    pub key: String,
}

/// An Invite: what its link carries.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Invite {
    /// The Vault ID.
    pub vault: String,
    /// Where the inviting Device can be reached.
    pub address: String,
    /// The single-use secret.
    pub secret: String,
    /// When it stops working, in milliseconds since 1970.
    pub expires_ms: u64,
}

const LINK_START: &str = "wrtier://join/";

impl Invite {
    /// The link the Author copies, or a QR code shows.
    pub fn link(&self) -> String {
        let mut w = Writer(Vec::new());
        w.str(&self.vault);
        w.str(&self.address);
        w.str(&self.secret);
        w.uint(self.expires_ms);
        let hex: String = w.0.iter().map(|b| format!("{b:02x}")).collect();
        format!("{LINK_START}{hex}")
    }

    /// The Invite in a link, as pasted (surrounding spaces are fine).
    pub fn parse(link: &str) -> Result<Invite> {
        let not_one = || "That isn't an Invite link: it starts with wrtier://join/".to_string();
        let hex = link.trim().strip_prefix(LINK_START).ok_or_else(not_one)?;
        if hex.len() % 2 != 0 {
            return Err(not_one().into());
        }
        let bytes = (0..hex.len()).step_by(2)
            .map(|i| u8::from_str_radix(hex.get(i..i + 2).unwrap_or("x"), 16))
            .collect::<std::result::Result<Vec<u8>, _>>()
            .map_err(|_| not_one())?;
        let mut r = Reader { bytes: &bytes, at: 0 };
        let invite = Invite { vault: r.str()?, address: r.str()?, secret: r.str()?, expires_ms: r.uint()? };
        Ok(invite)
    }
}

/// A Device asking to join through an Invite: what the Author is shown before accepting it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Asking {
    /// The folder of the Vault it asks to join.
    pub vault: PathBuf,
    pub device: DeviceId,
    pub name: String,
    pub key: String,
}

/// The Invites this Device made that may still be used. Kept in memory only: an Invite is
/// short-lived anyway.
#[derive(Default)]
pub struct Inviting {
    open: Vec<Open>,
}

struct Open {
    root: PathBuf,
    vault: String,
    secret: String,
    expires_ms: u64,
    /// A Device asked to join with it: it can't be used again, whatever the Author decides.
    spent: bool,
}

impl Inviting {
    /// Makes an Invite to the Vault in `root`. Gives the Vault an ID if it has none yet, and
    /// lists this Device among its Devices with its key.
    pub fn make(&mut self, root: &Path, me: &ThisDevice, now_ms: u64) -> Result<Invite> {
        let vault = match vault_id(root)? {
            Some(id) => id,
            None => {
                let id = random_hex(16)?;
                set_fields(root, me.device, &[(VAULT_RECORD.to_string(), VAULT_ID_FIELD, id.clone())], now_ms)?;
                id
            }
        };
        record_member(root, me.device, &Member { device: me.device, name: me.name.clone(), key: me.key.clone() }, now_ms)?;
        let invite = Invite { vault: vault.clone(), address: me.address.clone(), secret: random_hex(16)?, expires_ms: now_ms + INVITE_MS };
        self.open.push(Open { root: root.to_path_buf(), vault, secret: invite.secret.clone(), expires_ms: invite.expires_ms, spent: false });
        Ok(invite)
    }

    /// Spends the Invite with `secret` to `vault`: the Vault's folder, or why it can't be used.
    fn spend(&mut self, vault: &str, secret: &str, now_ms: u64) -> std::result::Result<PathBuf, String> {
        let Some(open) = self.open.iter_mut().find(|o| o.vault == vault && o.secret == secret) else {
            return Err("This Invite isn't one the other Device has open. Make a new one there.".into());
        };
        if open.spent {
            return Err("This Invite was used already. Make a new one on the inviting Device.".into());
        }
        if now_ms > open.expires_ms {
            return Err("This Invite expired: it works for 15 minutes. Make a new one on the inviting Device.".into());
        }
        open.spent = true;
        Ok(open.root.clone())
    }
}

const FRAME_ASK: u8 = 10;
const FRAME_ACCEPTED: u8 = 11;
const FRAME_REFUSED: u8 = 12;

/// The inviting Device's side: hears the joining Device out, lets `decide` (the Author) accept
/// it by name, and if accepted lists it among the Vault's Devices and syncs with it.
pub fn answer(
    inviting: &mut Inviting,
    me: &ThisDevice,
    mut read: impl Read,
    mut write: impl Write + Send,
    decide: impl FnOnce(&Asking) -> bool,
    now_ms: u64,
) -> Result<()> {
    let (kind, body) = read_frame(&mut read)?;
    if kind != FRAME_ASK {
        return Err("the joining Device didn't ask to join".into());
    }
    let mut r = Reader { bytes: &body, at: 0 };
    let (vault, secret) = (r.str()?, r.str()?);
    let (device, name, key) = (DeviceId(r.u32()?), r.str()?, r.str()?);
    let root = match inviting.spend(&vault, &secret, now_ms) {
        Ok(root) => root,
        Err(reason) => {
            write_frame(&mut write, FRAME_REFUSED, reason.as_bytes())?;
            return Err(reason.into());
        }
    };
    let asking = Asking { vault: root.clone(), device, name, key };
    if !decide(&asking) {
        let reason = format!("“{}” didn't accept this Device.", me.name);
        write_frame(&mut write, FRAME_REFUSED, reason.as_bytes())?;
        return Ok(());
    }
    record_member(&root, me.device, &Member { device: asking.device, name: asking.name.clone(), key: asking.key.clone() }, now_ms)?;
    write_frame(&mut write, FRAME_ACCEPTED, &[])?;
    sync::session(&mut Bundles::open(&root, me.device)?.with_peer(asking.device), read, write)?;
    Ok(())
}

/// The joining Device's side: asks to join through `invite`, and once accepted, syncs.
pub fn join(bundles: &mut Bundles, me: &ThisDevice, invite: &Invite, mut read: impl Read, mut write: impl Write + Send) -> Result<()> {
    let mut ask = Writer(Vec::new());
    ask.str(&invite.vault);
    ask.str(&invite.secret);
    ask.uint(me.device.0 as u64);
    ask.str(&me.name);
    ask.str(&me.key);
    write_frame(&mut write, FRAME_ASK, &ask.0)?;
    let (kind, body) = read_frame(&mut read)?;
    match kind {
        FRAME_ACCEPTED => sync::session(bundles, read, write).map(|_| ()),
        FRAME_REFUSED => Err(String::from_utf8_lossy(&body).into_owned().into()),
        _ => Err("the inviting Device answered something unexpected".into()),
    }
}

/// The folder among `roots` that holds the Invite's Vault.
pub fn find_vault(roots: &[PathBuf], invite: &Invite) -> Result<PathBuf> {
    for root in roots {
        if vault_id(root).ok().flatten().as_deref() == Some(invite.vault.as_str()) {
            return Ok(root.clone());
        }
    }
    Err("This Device doesn't hold that Vault's folder yet, and joining a Vault fresh isn't possible yet. \
         Bring its folder here first (with Syncthing, for example), open it in wrtier, then open the Invite again."
        .into())
}

/// The Vault ID, if the Vault has one yet.
pub fn vault_id(root: &Path) -> Result<Option<String>> {
    let file = root.join(VAULT_FILE);
    if !file.is_file() {
        return Ok(None);
    }
    let (_, doc) = storage::load(&file, DeviceId(0)).map_err(|e| e.to_string())?;
    Ok(doc.field(VAULT_RECORD, VAULT_ID_FIELD).map(str::to_string))
}

/// The Vault's Devices: those listed with a key, by Device ID.
pub fn members(root: &Path) -> Result<Vec<Member>> {
    let file = root.join(VAULT_FILE);
    if !file.is_file() {
        return Ok(Vec::new());
    }
    let (_, doc) = storage::load(&file, DeviceId(0)).map_err(|e| e.to_string())?;
    let mut members = Vec::new();
    for record in doc.records("device/") {
        let Some(key) = doc.field(&record, KEY_FIELD) else { continue };
        let Ok(device) = record["device/".len()..].parse::<DeviceId>() else { continue };
        let name = doc.field(&record, "name").unwrap_or_default().to_string();
        members.push(Member { device, name, key: key.to_string() });
    }
    members.sort_by_key(|m| m.device);
    Ok(members)
}

/// Lists `member` among the Vault's Devices (as this Device, `me`), unless it's there already.
fn record_member(root: &Path, me: DeviceId, member: &Member, now_ms: u64) -> Result<()> {
    let record = device_record(member.device);
    set_fields(root, me, &[(record.clone(), "name", member.name.clone()), (record, KEY_FIELD, member.key.clone())], now_ms)
}

/// Sets fields in `vault.db`, skipping those that have the value already.
fn set_fields(root: &Path, me: DeviceId, fields: &[(String, &str, String)], now_ms: u64) -> Result<()> {
    let file = root.join(VAULT_FILE);
    let mut doc = if file.is_file() { storage::load(&file, me).map_err(|e| e.to_string())?.1 } else { crate::doc::Doc::new(me) };
    let mut changes = Vec::new();
    for (record, field, value) in fields {
        if doc.field(record, field) != Some(value.as_str()) {
            changes.push(doc.set_field_local(record, field, value, now_ms));
        }
    }
    if !changes.is_empty() {
        storage::save(&file, &changes, &doc).map_err(|e| e.to_string())?;
    }
    Ok(())
}

fn random_hex(bytes: usize) -> Result<String> {
    let mut buf = vec![0u8; bytes];
    getrandom::fill(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf.iter().map(|b| format!("{b:02x}")).collect())
}
