//! What Device sync's own file says about this Vault that the app shows: Works and files it
//! can't take in yet, and pictures that are on another Device only.

use std::collections::HashMap;
use std::sync::Arc;

use wrtier::change::device_record;
use wrtier::invite::KEY_FIELD;
use wrtier::sync::{Bundles, SyncProblem, SYNC_FILE};

use crate::images::Absent;
use crate::stamps::{file_stamp, Stamp};
use super::Vault;

#[derive(Default)]
pub struct FromSync {
    /// Made by a newer version of the app.
    pub problems: Vec<SyncProblem>,
    /// Pictures Images were given that aren't here, by hash.
    pub missing: Arc<HashMap<String, Absent>>,
}

/// It as last read, and the file's stamp then.
#[derive(Default)]
pub struct Reading(Option<Stamp>, FromSync);

impl Vault {
    /// Copies the theme at `source` into the Vault (see `themes::import`).
    pub fn import_theme(&self, source: &std::path::Path, replace: bool) -> Result<crate::themes::Imported, String> {
        let mut done = crate::themes::import(&self.root, source, replace)?;
        if let crate::themes::Imported::Imported { file, wont_sync, .. } = &mut done {
            let path = format!("{}/{file}", crate::themes::FOLDER);
            *wont_sync = self.wont_sync(|| {
                let bytes = std::fs::read(self.root.join(&path)).map_err(|e| e.to_string())?;
                wrtier::carried::check(&path, &bytes)
            });
        }
        Ok(done)
    }

    /// Why something just added won't reach the Vault's other Devices, if Device sync has any
    /// and `check` says it won't. On its own a Device may hold what it likes.
    pub(super) fn wont_sync(&self, check: impl FnOnce() -> Result<(), String>) -> Option<String> {
        let doc = &self.vault_doc;
        let others = doc.records("device/").into_iter()
            .any(|record| record != device_record(self.device) && doc.field(&record, KEY_FIELD).is_some());
        if others { check().err() } else { None }
    }

    /// The Sync problems Device sync leaves: what a newer app sent, and Conflict copies of themes
    /// and fonts (the Style library and Dictionaries report their own).
    pub(super) fn file_problems(&mut self) -> Vec<super::SyncProblem> {
        let mut problems: Vec<super::SyncProblem> = self.known_from_sync().problems.iter()
            .map(|p| super::SyncProblem { path: p.work.clone(), reason: "sent by a newer version of the app".into(), newer: p.newer })
            .collect();
        for folder in ["fonts", crate::themes::FOLDER] {
            let mut files: Vec<_> = std::fs::read_dir(self.root.join(folder)).into_iter().flatten().flatten().map(|e| e.path()).collect();
            files.sort();
            for copy in files {
                let Some(main) = wrtier::conflicts::main_of(&copy) else { continue };
                let main = main.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                problems.push(self.problem(&copy, format!("another version of {main}: delete the one you don't want")));
            }
        }
        problems
    }

    /// What Device sync's file says, read again only when it changed: it's asked for whenever a
    /// Work is typeset. A Vault that doesn't use Device sync has no such file, and gets none.
    pub(super) fn known_from_sync(&mut self) -> &FromSync {
        let file = self.root.join(SYNC_FILE);
        let stamp = file_stamp(&file);
        if stamp != self.from_sync.0 {
            let read = stamp.and_then(|_| self.read_from_sync().ok());
            // If it couldn't be read, what was known stays, and it's tried again next time.
            if stamp.is_none() || read.is_some() {
                self.from_sync = Reading(stamp, read.unwrap_or_default());
            }
        }
        &self.from_sync.1
    }

    fn read_from_sync(&self) -> Result<FromSync, String> {
        let said = |e: Box<dyn std::error::Error + Send + Sync>| e.to_string();
        let bundles = Bundles::open(&self.root, self.device).map_err(said)?;
        let name = self.device_namer();
        let missing = bundles.missing_pictures().map_err(said)?.into_iter()
            .map(|m| (m.hash, Absent { device: name(&self.vault_doc, m.from), too_large: m.reason }))
            .collect();
        Ok(FromSync { problems: bundles.problems().map_err(said)?, missing: Arc::new(missing) })
    }
}
