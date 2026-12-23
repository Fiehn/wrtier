//! Device sync's connections (ADR 0026): one iroh endpoint per Device, through which it joins
//! Vaults with Invites and keeps them in sync live with the Vaults' other Devices.
//!
//! - A Device's key pair is its identity here: its public key is what the Vault's Devices list
//!   (`vault.db`), and only a Device listed there is let in to sync that Vault.
//! - Each Vault this Device syncs is watched: whenever its Histories, or the other files Device
//!   sync carries (ADR 0029), change on disk (written here, or by Syncthing, or by a sync session), a sync session runs with each of the Vault's
//!   other Devices that can be reached. Sessions coming in run too, so writing on any Device
//!   reaches the others within seconds while they're online.
//! - The sync session itself, and Invites, are the History engine's (`wrtier::sync`,
//!   `wrtier::invite`): they're blocking and run on their own threads, over the iroh streams.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use iroh::address_lookup::{EndpointInfo, MemoryLookup};
use iroh::endpoint::{presets, Connection, RecvStream, SendStream};
use iroh::{Endpoint, EndpointAddr, EndpointId, RelayMode, SecretKey};
use tokio::sync::{mpsc, oneshot};
use tokio_util::io::SyncIoBridge;
use wrtier::carried::FOLDERS;
use wrtier::ids::DeviceId;
use wrtier::invite::{self, Asking, Invite, Inviting, ThisDevice};
use wrtier::sync::{self as bundles, Bundles};

pub type Result<T> = std::result::Result<T, String>;

/// Joining a Vault through an Invite.
const JOIN_ALPN: &[u8] = b"wrtier/join/1";
/// A sync session for one Vault.
const SYNC_ALPN: &[u8] = b"wrtier/sync/1";

/// How often a Vault's folder is looked at for changes.
const LOOK_MS: u64 = 300;
/// How long to wait before trying again to reach a Device that couldn't be reached.
const RETRY_MS: u64 = 3_000;

/// How a Vault is syncing through Device sync.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    /// None of the Vault's other Devices can be reached.
    Waiting,
    /// A sync session is under way, or something changed since the last one.
    Syncing,
    /// Every Device that can be reached has what this one has.
    Synced,
}

/// One of the Vault's other Devices, as this one sees it now.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Peer {
    pub device: DeviceId,
    pub name: String,
    pub connected: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub state: State,
    pub peers: Vec<Peer>,
}

/// Where Devices find each other.
#[derive(Clone)]
pub enum Network {
    /// iroh's public relays and address lookup.
    Internet,
    /// This computer only, with addresses given by hand in `MemoryLookup` (for tests): each
    /// node puts its own there when it starts.
    Local(MemoryLookup),
}

/// A new secret key for a Device.
pub fn new_key() -> Result<[u8; 32]> {
    let mut key = [0u8; 32];
    getrandom::fill(&mut key).map_err(|e| e.to_string())?;
    Ok(key)
}

/// The public key a Device with the secret `key` is known by (`Node::key`), worked out without
/// starting anything: whether a Vault lists this Device can be told before going online.
pub fn public_key(key: &[u8; 32]) -> String {
    SecretKey::from_bytes(key).public().to_string()
}

/// A Device asking to join one of this Device's Vaults: the Author accepts it by name, or not.
pub struct Ask {
    pub asking: Asking,
    answer: oneshot::Sender<bool>,
}

impl Ask {
    pub fn answer(self, accept: bool) {
        let _ = self.answer.send(accept);
    }
}

/// This Device's endpoint, and the Vaults it syncs.
#[derive(Clone)]
pub struct Node {
    inner: Arc<Inner>,
}

struct Inner {
    endpoint: Endpoint,
    me: ThisDevice,
    vaults: Mutex<Vec<PathBuf>>,
    statuses: Mutex<HashMap<PathBuf, Status>>,
    inviting: Mutex<Inviting>,
    asks_in: mpsc::UnboundedSender<Ask>,
    asks: tokio::sync::Mutex<mpsc::UnboundedReceiver<Ask>>,
}

impl Node {
    /// Starts this Device's endpoint with its secret `key`, as `device` named `name`.
    pub async fn start(key: [u8; 32], device: DeviceId, name: &str, network: Network) -> Result<Node> {
        let builder = Endpoint::builder(presets::N0).secret_key(SecretKey::from_bytes(&key)).alpns(vec![JOIN_ALPN.to_vec(), SYNC_ALPN.to_vec()]);
        let builder = match &network {
            Network::Internet => builder,
            Network::Local(lookup) => Endpoint::builder(presets::Minimal)
                .secret_key(SecretKey::from_bytes(&key))
                .alpns(vec![JOIN_ALPN.to_vec(), SYNC_ALPN.to_vec()])
                .relay_mode(RelayMode::Disabled)
                .address_lookup(lookup.clone()),
        };
        let endpoint = builder.bind().await.map_err(|e| e.to_string())?;
        if let Network::Local(lookup) = &network {
            lookup.add_endpoint_info(EndpointInfo::from(endpoint.addr()));
        }
        let me = ThisDevice {
            device,
            name: name.to_string(),
            key: endpoint.id().to_string(),
            address: serde_json::to_string(&endpoint.addr()).map_err(|e| e.to_string())?,
        };
        let (asks_in, asks) = mpsc::unbounded_channel();
        let node = Node {
            inner: Arc::new(Inner {
                endpoint,
                me,
                vaults: Mutex::new(Vec::new()),
                statuses: Mutex::new(HashMap::new()),
                inviting: Mutex::new(Inviting::default()),
                asks_in,
                asks: tokio::sync::Mutex::new(asks),
            }),
        };
        tokio::spawn(node.clone().accept());
        Ok(node)
    }

    /// Stops: closes every connection, so sessions under way end (with an error) and the
    /// Vaults' watching stops.
    pub async fn close(&self) {
        self.inner.endpoint.close().await;
    }

    /// This Device's public key, as the Vault's Devices list it.
    pub fn key(&self) -> &str {
        &self.inner.me.key
    }

    /// Syncs the Vault in `root` from now on, with every other Device listed in it.
    pub fn add_vault(&self, root: &Path) -> Result<()> {
        let mut vaults = self.inner.vaults.lock().unwrap();
        if !vaults.iter().any(|v| v == root) {
            vaults.push(root.to_path_buf());
            tokio::spawn(self.clone().watch(root.to_path_buf()));
        }
        Ok(())
    }

    /// Does this node sync the Vault in `root`?
    pub fn syncs(&self, root: &Path) -> bool {
        self.inner.vaults.lock().unwrap().iter().any(|v| v == root)
    }

    /// Makes an Invite to the Vault in `root`.
    pub fn make_invite(&self, root: &Path) -> Result<Invite> {
        let mut inviting = self.inner.inviting.lock().unwrap();
        inviting.make(root, &self.inner.me, now_ms()).map_err(|e| e.to_string())
    }

    /// The next Device asking to join one of this Device's Vaults.
    pub async fn next_ask(&self) -> Option<Ask> {
        self.inner.asks.lock().await.recv().await
    }

    /// Joins the Vault an Invite `link` is for, using its folder among `roots` in place, and
    /// syncs it from then on. The folder.
    pub async fn join(&self, link: &str, roots: &[PathBuf]) -> Result<PathBuf> {
        let invite = Invite::parse(link).map_err(|e| e.to_string())?;
        let root = invite::find_vault(roots, &invite).map_err(|e| e.to_string())?;
        let address: EndpointAddr = serde_json::from_str(&invite.address).map_err(|_| "This Invite's address can't be read.".to_string())?;
        let conn = self.inner.endpoint.connect(address, JOIN_ALPN).await.map_err(|e| format!("The inviting Device couldn't be reached: {e}"))?;
        let (send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        let me = self.inner.me.clone();
        let folder = root.clone();
        blocking(send, recv, move |read, write| {
            let mut bundles = Bundles::open(&folder, me.device).map_err(|e| e.to_string())?;
            invite::join(&mut bundles, &me, &invite, read, write).map_err(|e| e.to_string())
        })
        .await?;
        self.add_vault(&root)?;
        Ok(root)
    }

    /// Takes connections from other Devices.
    async fn accept(self) {
        while let Some(incoming) = self.inner.endpoint.accept().await {
            let node = self.clone();
            tokio::spawn(async move {
                let Ok(conn) = incoming.await else { return };
                match conn.alpn() {
                    JOIN_ALPN => node.answer(conn).await,
                    SYNC_ALPN => node.serve(conn).await,
                    _ => {}
                }
            });
        }
    }

    /// A Device joining through an Invite: asks the Author, and if accepted, syncs with it.
    async fn answer(self, conn: Connection) {
        let Ok((send, recv)) = conn.accept_bi().await else { return };
        let inner = self.inner.clone();
        let root = Arc::new(Mutex::new(None));
        let joined = root.clone();
        let answered = blocking(send, recv, move |read, write| {
            let mut inviting = inner.inviting.lock().unwrap();
            let decide = |asking: &Asking| {
                *joined.lock().unwrap() = Some(asking.vault.clone());
                let (answer, decision) = oneshot::channel();
                inner.asks_in.send(Ask { asking: asking.clone(), answer }).is_ok() && decision.blocking_recv().unwrap_or(false)
            };
            invite::answer(&mut inviting, &inner.me, read, write, decide, now_ms()).map_err(|e| e.to_string())
        })
        .await;
        drop(answered);
        drop(conn);
    }

    /// Sync sessions a Device starts: each names its Vault, and is refused unless that Device
    /// is listed in it.
    async fn serve(self, conn: Connection) {
        let peer = conn.remote_id().to_string();
        while let Ok((send, recv)) = conn.accept_bi().await {
            let inner = self.inner.clone();
            let peer = peer.clone();
            let _ = blocking(send, recv, move |mut read, write| {
                let vault = read_vault_id(&mut read)?;
                let root = inner.vaults.lock().unwrap().iter()
                    .find(|root| invite::vault_id(root).ok().flatten().as_deref() == Some(vault.as_str()))
                    .cloned();
                let member = root.as_ref().and_then(|root| Some((root, member(root, &peer)?)));
                let Some((root, member)) = member else {
                    write.write_all(&[0]).map_err(|e| e.to_string())?;
                    return Err("refused".into());
                };
                write.write_all(&[1]).map_err(|e| e.to_string())?;
                let mut bundles = Bundles::open(root, inner.me.device).map_err(|e| e.to_string())?.with_peer(member.device);
                bundles::session(&mut bundles, read, write).map(|_| ()).map_err(|e| e.to_string())
            })
            .await;
        }
    }

    /// Keeps the Vault in `root` in sync with its other Devices, for as long as this node runs.
    async fn watch(self, root: PathBuf) {
        // The folder as last synced with each Device, by key.
        let mut synced: HashMap<String, Stamp> = HashMap::new();
        // Connections this Device made, by key, and when each Device was last tried.
        let connections: Arc<Mutex<HashMap<String, Connection>>> = Arc::default();
        let mut tried: HashMap<String, tokio::time::Instant> = HashMap::new();
        while !self.inner.endpoint.is_closed() {
            let stamp = stamp(&root);
            let others: Vec<invite::Member> = invite::members(&root).unwrap_or_default()
                .into_iter().filter(|m| m.key != self.inner.me.key).collect();
            connections.lock().unwrap().retain(|_, conn| conn.close_reason().is_none());
            for member in &others {
                let connected = connections.lock().unwrap().contains_key(&member.key);
                let due = tried.get(&member.key).is_none_or(|at| at.elapsed() >= Duration::from_millis(RETRY_MS));
                let Ok(id) = member.key.parse::<EndpointId>() else { continue };
                if !connected && due {
                    tried.insert(member.key.clone(), tokio::time::Instant::now());
                    let (endpoint, connections, key) = (self.inner.endpoint.clone(), connections.clone(), member.key.clone());
                    tokio::spawn(async move {
                        if let Ok(Ok(conn)) = tokio::time::timeout(Duration::from_secs(10), endpoint.connect(id, SYNC_ALPN)).await {
                            connections.lock().unwrap().insert(key, conn);
                        }
                    });
                }
            }
            for member in &others {
                let conn = connections.lock().unwrap().get(&member.key).cloned();
                let Some(conn) = conn else { continue };
                if synced.get(&member.key) == Some(&stamp) {
                    continue;
                }
                self.publish(&root, &others, &connections, &synced, &stamp, true);
                match self.sync_with(&conn, &root, member.device).await {
                    Ok(()) => {
                        // As it was before the session: whatever changed since, by the session
                        // itself or beside it, is looked at in one more.
                        if settled(&stamp) {
                            synced.insert(member.key.clone(), stamp.clone());
                        }
                    }
                    Err(_) => {
                        connections.lock().unwrap().remove(&member.key);
                    }
                }
            }
            self.publish(&root, &others, &connections, &synced, &crate::stamp(&root), false);
            tokio::time::sleep(Duration::from_millis(LOOK_MS)).await;
        }
    }

    /// Notes the Vault's state for `status`.
    fn publish(&self, root: &Path, others: &[invite::Member], connections: &Mutex<HashMap<String, Connection>>,
               synced: &HashMap<String, Stamp>, stamp: &Stamp, syncing: bool) {
        let connections = connections.lock().unwrap();
        let peers: Vec<Peer> = others.iter().map(|m| Peer { device: m.device, name: m.name.clone(), connected: connections.contains_key(&m.key) }).collect();
        let behind = others.iter().any(|m| connections.contains_key(&m.key) && synced.get(&m.key) != Some(stamp));
        let state = if !peers.iter().any(|p| p.connected) {
            State::Waiting
        } else if syncing || behind {
            State::Syncing
        } else {
            State::Synced
        };
        self.inner.statuses.lock().unwrap().insert(root.to_path_buf(), Status { state, peers });
    }

    /// How the Vault in `root` is syncing.
    pub fn status(&self, root: &Path) -> Status {
        self.inner.statuses.lock().unwrap().get(root).cloned().unwrap_or(Status { state: State::Waiting, peers: Vec::new() })
    }

    /// One sync session for the Vault in `root` with the Device `peer`, over `conn`.
    async fn sync_with(&self, conn: &Connection, root: &Path, peer: DeviceId) -> Result<()> {
        let vault = invite::vault_id(root).map_err(|e| e.to_string())?.ok_or("the Vault has no ID yet")?;
        let (send, recv) = conn.open_bi().await.map_err(|e| e.to_string())?;
        let device = self.inner.me.device;
        let root = root.to_path_buf();
        blocking(send, recv, move |read, mut write| {
            write_vault_id(&mut write, &vault)?;
            let mut allowed = [0u8];
            read.read_exact(&mut allowed).map_err(|e| e.to_string())?;
            if allowed[0] != 1 {
                return Err("the other Device doesn't list this one in the Vault".into());
            }
            let mut bundles = Bundles::open(&root, device).map_err(|e| e.to_string())?.with_peer(peer);
            bundles::session(&mut bundles, read, write).map(|_| ()).map_err(|e| e.to_string())
        })
        .await
    }
}

/// Runs `work` on its own thread with blocking halves of an iroh stream. Afterwards the
/// stream is finished, and the other side's end awaited: once it has finished too, it has
/// read everything sent here.
async fn blocking(
    send: SendStream,
    recv: RecvStream,
    work: impl FnOnce(&mut SyncIoBridge<RecvStream>, &mut SyncIoBridge<SendStream>) -> Result<()> + Send + 'static,
) -> Result<()> {
    let mut read = SyncIoBridge::new(recv);
    let mut write = SyncIoBridge::new(send);
    tokio::task::spawn_blocking(move || {
        let done = work(&mut read, &mut write);
        let _ = write.shutdown();
        drop(write);
        if done.is_ok() {
            let _ = std::io::copy(&mut read, &mut std::io::sink());
        }
        done
    })
    .await
    .map_err(|e| e.to_string())?
}

fn write_vault_id(write: &mut impl Write, vault: &str) -> Result<()> {
    let len = u16::try_from(vault.len()).map_err(|_| "a Vault ID too long")?;
    write.write_all(&len.to_be_bytes()).map_err(|e| e.to_string())?;
    write.write_all(vault.as_bytes()).map_err(|e| e.to_string())
}

fn read_vault_id(read: &mut impl Read) -> Result<String> {
    let mut len = [0u8; 2];
    read.read_exact(&mut len).map_err(|e| e.to_string())?;
    let mut vault = vec![0u8; u16::from_be_bytes(len) as usize];
    read.read_exact(&mut vault).map_err(|e| e.to_string())?;
    String::from_utf8(vault).map_err(|e| e.to_string())
}

/// The Device with `key`, if it's one of the Vault's Devices.
fn member(root: &Path, key: &str) -> Option<invite::Member> {
    invite::members(root).ok()?.into_iter().find(|m| m.key == key)
}

/// The Histories, pictures and other carried files in a Vault's folder as they are on disk:
/// each one's path, size and time. If it differs from before, something changed them.
type Stamp = Vec<(PathBuf, u64, Option<SystemTime>)>;

fn stamp(root: &Path) -> Stamp {
    let mut found = Vec::new();
    // Each folder, and whether every file in it counts, or only Histories.
    let mut folders = vec![(root.to_path_buf(), false)];
    while let Some((folder, all)) = folders.pop() {
        let Ok(entries) = std::fs::read_dir(&folder) else { continue };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.is_dir() {
                let carried = all || name.ends_with(".images") || (folder == root && FOLDERS.contains(&name.as_str()));
                folders.push((path, carried));
            } else if all || name.ends_with(".db") {
                found.push((path, meta.len(), meta.modified().ok()));
            }
        }
    }
    found.sort();
    found
}

/// Was nothing in it written only just before it was taken? Another write right after may get the
/// same time (Windows) and leave the size the same, so then it's worth one more look.
fn settled(stamp: &Stamp) -> bool {
    let newest = stamp.iter().filter_map(|(_, _, time)| *time).max();
    // A time in the future (a clock set back) says nothing.
    newest.and_then(|at| at.elapsed().ok()).is_none_or(|ago| ago > Duration::from_millis(100))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}
