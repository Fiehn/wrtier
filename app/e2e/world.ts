// The Vault every WebKit test starts with (e2e/app.e2e.ts seeds it first): two Works, "Rain",
// open in its tab, with the Chapter list and the Word count, and "Zampanò" to include in it;
// and a Style, "Courier voice".
// Sent to the page as its source (e2e/backend.ts): it uses nothing from around it.

import type { Vault } from "../src/backend/memory";

export function world(vault: Vault) {
  vault.lastVault = "C:/Fake Vault";
  vault.texts.Rain = "= One\n\nThe rain had stopped. The street was wet.\n\nShe walked home.\n\n= Two\n\nMorning came slowly.\n\n= Three\n\nThe end.\n";
  vault.texts["Zampanò"] = "= Exploration A\n\nThe hallway was not there before.\n\n= The Navidson Record\n\nIt measured a quarter inch more inside than out.\n";
  vault.layout = { tabs: ["Rain"], active: "Rain", cursors: {}, reading: null };
  vault.mods.Rain = ["chapters", "counts"];
  vault.library["styles/Courier voice.typ"] = "// Style: Courier voice\n";
  // A British English Dictionary that knows every word but a few.
  vault.misspelt = ["Teh", "teh", "Kvothe", "recieve"];
  vault.suggestions = {
    teh: ["the", "tea"],
    recieve: ["receive", "relieve", "deceive", "reprieve", "recede", "receiver", "recite"],
  };
  // Android's shared storage, for the folder browser.
  vault.folders = {
    "/storage/emulated/0": ["Download", "Sync"],
    "/storage/emulated/0/Download": [],
    "/storage/emulated/0/Sync": ["Novels"],
    "/storage/emulated/0/Sync/Novels": [],
  };
  vault.vaults = ["/storage/emulated/0/Sync/Novels"];
  vault.syncthingFolders = ["/storage/emulated/0/Sync"];
}
