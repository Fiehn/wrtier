// The commands the in-memory Vault answers (../memory.ts), each as the Rust side would, from
// what the Vault holds. Positions are UTF-16, as the interface counts.

import type { Handlers, Vault } from "../memory";
import type { CommentHighlight } from "../../bindings/CommentHighlight";
import type { InclusionView } from "../../bindings/InclusionView";
import type { ModSettings } from "../../bindings/ModSettings";
import type { Mods } from "../../bindings/Mods";
import type { Op } from "../../bindings/Op";
import type { Preamble } from "../../bindings/Preamble";
import type { PreambleView } from "../../bindings/PreambleView";
import type { Settings } from "../../bindings/Settings";
import type { WorkState } from "../../bindings/WorkState";

/** When everything in the in-memory Vault happens. */
const NOW = Date.UTC(2026, 10, 9, 13, 0);

/** The character an Inclusion is in the text. */
const INCLUSION = "￼";

/** As vault.rs says it. */
const notAWork = (id: string) => `not a Work in this Vault: ${JSON.stringify(id)}`;

const nameOf = (id: string) => id.split("/").pop()!;

/** The text of the Work `id`; rejects as Rust does for one that isn't there. */
function textOf(vault: Vault, id: string): string {
  const text = vault.texts[id];
  if (text === undefined) throw notAWork(id);
  return text;
}

/** How many Inclusions come before `at` in the Work's text: the index of the one at `at`. */
const inclusionIndex = (text: string, at: number) => [...text.slice(0, at)].filter((c) => c === INCLUSION).length;

/** An Inclusion whose character is in `from..to` of the Work's text `t`, about to go, goes with it (as change.rs's). */
function dropIncluded(vault: Vault, id: string, t: string, from: number, to: number) {
  const gone = [...t.slice(from, to)].filter((c) => c === INCLUSION).length;
  if (gone > 0) vault.included[id]?.splice(inclusionIndex(t, from), gone);
}

function preambleOf(vault: Vault, id: string): PreambleView {
  textOf(vault, id);
  return (vault.preambles[id] ??= {
    preamble: { looks: ["Paperback"], styles: [], elements: [], title: nameOf(id), author: "", language: "en", paragraphs: "blank", raw: "" },
    rawOther: null,
  });
}

/** Makes the Work's Preamble this one; as Rust counts, a change to it puts the Work's count up. */
function setPreamble(vault: Vault, id: string, preamble: Preamble) {
  const view = preambleOf(vault, id);
  if (JSON.stringify(view.preamble) === JSON.stringify(preamble)) return;
  view.preamble = preamble;
  vault.preambleChanges[id] = (vault.preambleChanges[id] ?? 0) + 1;
}

function workState(vault: Vault, id: string, extra: Partial<WorkState> = {}): WorkState {
  return {
    len: textOf(vault, id).length, patches: [], burst: null, saveError: null, textFileProblem: null, recoveryProblem: null,
    outside: 0, tookIn: null, syncProblem: null, moved: null, styleNotice: null, changes: vault.changes, notices: 0,
    preambleChanges: vault.preambleChanges[id] ?? 0, highlights: null, tints: null, dismissed: null, ...extra,
  };
}

/** A Comment as the editor shows it (written by the Author, now). */
function highlight(id: string, ranges: [number, number][], fields: { sender: string; body: string; quote: string; onWork?: boolean }): CommentHighlight {
  return {
    id, ranges, onWork: fields.onWork ?? false, onAnnotation: null, annotationGone: false, sender: fields.sender, name: "Author",
    colour: "author", body: fields.body, resolved: false, quote: fields.quote, timeMs: NOW, replies: [], otherBody: null,
  };
}

/** Applies one of the editor's ops to a Work. True if its text changed. */
function apply(vault: Vault, id: string, op: Op): boolean {
  let t = textOf(vault, id);
  switch (op.op) {
    case "type":
    case "paste":
      dropIncluded(vault, id, t, op.from, op.to);
      t = t.slice(0, op.from) + op.text + t.slice(op.to);
      break;
    case "delete":
    case "cut":
      dropIncluded(vault, id, t, op.from, op.to);
      t = t.slice(0, op.from) + t.slice(op.to);
      break;
    case "replace":
      // Find and replace: word edits in the text as it was, applied last first.
      for (const e of [...op.edits].sort((x, y) => y.from - x.from)) {
        dropIncluded(vault, id, t, e.from, e.to);
        t = t.slice(0, e.from) + e.text + t.slice(e.to);
      }
      break;
    case "move": {
      // `at` is where the text goes, counted in the text before the move.
      const piece = t.slice(op.from, op.to);
      const rest = t.slice(0, op.from) + t.slice(op.to);
      const at = op.at >= op.to ? op.at - (op.to - op.from) : op.at;
      t = rest.slice(0, at) + piece + rest.slice(at);
      break;
    }
    case "comment": {
      const list = (vault.comments[id] ??= []);
      list.push(highlight(`c${list.length + 1}`, [[op.from, op.to]], { sender: op.sender, body: op.body, quote: t.slice(op.from, op.to) }));
      return false;
    }
    case "workComment": {
      // Rust lists Work comments first, oldest first.
      const list = (vault.comments[id] ??= []);
      list.splice(list.filter((c) => c.onWork).length, 0, highlight(`c${list.length + 1}`, [], { sender: op.sender, body: op.body, quote: "", onWork: true }));
      return false;
    }
    case "dismiss":
      (vault.dismissed[id] ??= []).push({ key: op.key, ranges: [[op.from, op.to]] });
      return false;
    case "setImage": {
      const key = op.name.toLowerCase();
      const had = vault.images[id]?.[key];
      const past = ((vault.past[id] ??= {})[key] ??= []);
      // The picture it had becomes a Past picture; one used again stops being one.
      vault.past[id][key] = past.filter((p) => p.hash !== op.hash);
      if (had && had.hash !== op.hash) vault.past[id][key].unshift({ hash: had.hash, givenMs: NOW, size: had.size });
      (vault.images[id] ??= {})[key] = { name: op.name, kind: "PNG", size: 77, hash: op.hash };
      return false;
    }
    case "deleteImage":
      delete vault.images[id]?.[op.name.toLowerCase()];
      return false;
    // Of the History's Changes, the in-memory Vault knows only the Preamble dialog's.
    case "revert":
    case "restore":
      for (const set of vault.preambleSets) {
        if (set.work === id && op.changes.includes(set.change)) setPreamble(vault, id, op.op === "revert" ? set.before : set.after);
      }
      return false;
    case "include":
      // The Inclusion character the paste just put at `at`.
      (vault.included[id] ??= []).splice(inclusionIndex(t, op.at), 0, { work: op.work, chapter: op.chapter });
      return false;
    default:
      return false; // the cursor, a sync, highlights, tints, dismissed: nothing changes
  }
  vault.texts[id] = t;
  return true;
}

function modSettings(vault: Vault, id: string | null): ModSettings {
  const dismissed: Record<string, number> = {};
  for (const d of (id && vault.dismissed[id]) || []) {
    const mod = d.key.split("/")[0];
    dismissed[mod] = (dismissed[mod] ?? 0) + 1;
  }
  return { vault: vault.modSettings.vault, work: (id && vault.modSettings.work[id]) || {}, newWorks: vault.modSettings.newWorks, dismissed };
}

const modsOf = (vault: Vault, id: string | null): Mods => ({
  work: (id && vault.mods[id]) || [], newWorks: vault.newWorkMods, vault: vault.vaultMods, hidden: vault.hiddenMods,
});

/** `list` with `name` in it or not. */
const switched = (list: string[], name: string, on: boolean) => (on ? [...new Set([...list, name])] : list.filter((m) => m !== name));

/** What each of a Work's Inclusions shows (vault/inclusions.rs). */
function inclusions(vault: Vault, id: string): InclusionView[] {
  const text = textOf(vault, id);
  const list = vault.included[id] ?? [];
  const views: InclusionView[] = [];
  let k = 0;
  for (let at = 0; at < text.length; at++) {
    if (text[at] !== INCLUSION) continue;
    const target = list[k++];
    if (!target) continue;
    const source = textOf(vault, target.work);
    let shown = source;
    let label = target.work;
    let chapter: string | null = null;
    if (target.chapter !== null) {
      const next = source.indexOf("\n= ", target.chapter + 1);
      shown = source.slice(target.chapter, next === -1 ? source.length : next + 1);
      chapter = shown.split("\n")[0].slice(2);
      label = `${target.work}: ${chapter}`;
    }
    const comments = (vault.includedComments[target.work] ?? []).map((c) => ({
      ...highlight(c.id, [[c.from, c.to]], c), replies: c.replies,
    }));
    const found = vault.splits[target.work];
    const split = found && found.after === target.chapter && !target.settled ? { title: found.title, at: found.at } : null;
    const annotations = (vault.annotations[id] ?? []).filter((a) => a.at === at).map((a) => ({
      id: a.id, owner: id, ownerLabel: id, mine: true, at: a.to, ranges: [[a.from, a.to]] as [number, number][], body: a.body, quote: a.quote, notes: [],
    }));
    const view = {
      work: target.work, label, chapter, text: shown.trimEnd(), missing: null, language: "en", paragraphs: preambleOf(vault, target.work).preamble.paragraphs,
      whole: target.chapter === null, starts: target.chapter ?? 0, comments, split, styles: target.styles ?? [], annotations,
    };
    views.push({ at, ...view, stamp: stampOf(JSON.stringify(view)) });
  }
  return views;
}

/**
 * An Inclusion's stamp, from what it shows (not where): the same contents, the same stamp, as
 * Rust's (there, a new one each time it's worked out again). A 53-bit hash (cyrb53), so a
 * JavaScript number holds it exactly.
 */
function stampOf(contents: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < contents.length; i++) {
    const c = contents.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** The Inclusion at `at` in the Work `id`. */
function inclusionAt(vault: Vault, id: string, at: number) {
  const target = (vault.included[id] ?? [])[inclusionIndex(textOf(vault, id), at)];
  if (!target) throw `No Inclusion at ${at} in ${id}`;
  return target;
}

/** The text the Inclusion at `at` shows. */
const shownAt = (vault: Vault, id: string, at: number) => inclusions(vault, id).find((v) => v.at === at)!.text;

/** A red 300×200 PNG: tall enough to click its lower part. */
const PICTURE = "iVBORw0KGgoAAAANSUhEUgAAASwAAADICAIAAADdvUsCAAACRUlEQVR4nO3TMQEAIAzAMEDI/EtBFjJ6kCjo031nFtA5dQD8zoQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcRMCDETQsyEEDMhxEwIMRNCzIQQMyHETAgxE0LMhBAzIcQe3acClC+A44kAAAAASUVORK5CYII=";
const picture = (): ArrayBuffer => Uint8Array.from(atob(PICTURE), (c) => c.charCodeAt(0)).buffer;

function settingValue(name: string, value: string): unknown {
  if (name === "fontSize") return Number(value);
  return value === "on" ? true : value === "off" ? false : value;
}

/** The commands the in-memory Vault knows. */
export const handlers: Handlers = {
  // ---- The app, and which Vault is open ----
  startup: (_, vault) => ({ lastVault: vault.lastVault }),
  app_info: () => ({ version: "0.1.2", canUninstall: true, canChooseFrame: false, nativeFrame: true }),
  app_hidden: () => [],
  vault_folder: () => ({ vault: true, files: 0 }),
  open_vault: ({ path }, vault) => {
    vault.lastVault = path;
    return { status: "opened", root: path, name: nameOf(path), deviceName: "Laptop", suggestedName: "Laptop" };
  },
  known_vaults: (_, vault) => (vault.lastVault ? [{ path: vault.lastVault, name: nameOf(vault.lastVault), found: true, open: true }] : []),
  syncthing_at: () => ({ found: false, running: false, synced: null }),
  follow_vault_name: () => null,
  list_folders: ({ path }, vault) => {
    const inside = vault.folders[path];
    if (!inside) throw `Couldn't open ${path}`;
    const marks = (p: string) => ({ vault: vault.vaults.includes(p), syncthing: vault.syncthingFolders.includes(p) });
    return {
      path,
      parent: path.slice(0, path.lastIndexOf("/")) || "/",
      ...marks(path),
      folders: inside.map((name) => ({ name, path: `${path}/${name}`, ...marks(`${path}/${name}`) })),
    };
  },
  get_layout: (_, vault) => vault.layout,
  save_layout: ({ layout }, vault) => {
    vault.layout = layout;
    return null;
  },
  sync_status: () => ({ kind: "notRunning", line: "Syncthing isn't running", address: "http://127.0.0.1:8384" }),
  // Nothing set by hand: Syncthing is found by itself.
  get_syncthing: () => null,
  make_invite: (_, vault) => vault.invite,
  answer_join: () => null,
  device_sync_status: (_, vault) => vault.deviceSync,
  // As `Invite::parse` and `find_vault` refuse (src/invite.rs), before anything goes online.
  join_vault: ({ link }, vault) => {
    const trimmed = link.trim();
    if (!trimmed.startsWith("wrtier://join/")) throw "That isn't an Invite link: it starts with wrtier://join/";
    const refused = vault.joinRefusals[trimmed];
    if (refused) throw refused;
    return vault.lastVault ?? "";
  },

  // ---- Settings, Themes, updates ----
  get_settings: (_, vault) => vault.settings,
  set_setting: ({ name, value, here }, vault) => {
    const settings = vault.settings as Record<string, unknown> & Settings;
    const v = settingValue(name, value);
    settings[name] = v;
    if (!here) {
      (settings.shared as Record<string, unknown>)[name] = v;
      settings[`${name}Here`] = false;
    }
    return settings;
  },
  // Ticking keeps the value in use; unticking goes back to the shared one (vault/settings.rs).
  set_setting_here: ({ name, here }, vault) => {
    const settings = vault.settings as Record<string, unknown> & Settings;
    settings[`${name}Here`] = here;
    if (!here) settings[name] = (settings.shared as Record<string, unknown>)[name];
    return settings;
  },
  list_themes: (_, vault) => ({ themes: Object.entries(vault.themes).map(([file, t]) => ({ file, name: t.name, dark: t.dark })), problems: [] }),
  pick_theme_file: () => "/Downloads/sepia.css",
  import_theme: (_, vault) => {
    vault.themes["sepia.css"] = { name: "Sepia", dark: false, css: "/* Theme: Sepia, light */" };
    return { status: "imported", file: "sepia.css", name: "Sepia", wontSync: vault.wontSync };
  },
  read_theme: ({ file }, vault) => {
    const theme = vault.themes[file];
    if (!theme) throw `No theme ${file} in the Vault`;
    return theme.css;
  },
  check_update: (_, vault) => vault.update,
  install_update: () => ({ kind: "restarting" }),
  open_release_page: () => null,
  uninstall_check: (_, vault) => vault.uninstallCheck,
  uninstall: () => null,

  // ---- The Vault's Works ----
  list_works: (_, vault) => {
    const ids = Object.keys(vault.texts);
    // Every folder a Work is in, and the folders those are in.
    const inFolders = ids.flatMap((id) => id.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/")));
    return {
      entries: ids.map((id) => ({ id, name: nameOf(id), kind: "work" as const })),
      problems: vault.problems,
      folders: [...new Set([...vault.vaultFolders, ...inFolders])].sort(),
      hidden: [],
      colours: vault.colours,
    };
  },
  list_trash: () => [],
  rename_work: ({ id, name }, vault) => {
    vault.texts[name] = textOf(vault, id);
    delete vault.texts[id];
    vault.open = vault.open.map((open) => (open === id ? name : open));
    return name;
  },
  rename_folder: ({ path, name }, vault) => {
    const moved = (p: string) => (p === path || p.startsWith(`${path}/`) ? name + p.slice(path.length) : p);
    const open: [string, string][] = [];
    for (const id of Object.keys(vault.texts)) {
      const to = moved(id);
      if (to === id) continue;
      vault.texts[to] = vault.texts[id];
      delete vault.texts[id];
      if (vault.open.includes(id)) open.push([id, to]);
    }
    vault.open = vault.open.map(moved);
    vault.vaultFolders = vault.vaultFolders.map(moved);
    return open;
  },
  set_work_colour: ({ id, colour }, vault) => {
    if (colour) vault.colours.works[id] = colour;
    else delete vault.colours.works[id];
    return null;
  },
  // Each file as library.rs reads it, with no header: named by its file.
  get_library: (_, vault) => ({
    items: Object.keys(vault.library).sort().flatMap((path) => {
      const kind = /^styles\/[^/]+\.typ$/.test(path) ? "style" : /^styles\/[^/]+\.look$/.test(path) ? "look" : /^styles\/elements\/[^/]+\.typ$/.test(path) ? "storyElement" : null;
      if (!kind) return [];
      const name = nameOf(path).replace(/\.(typ|look)$/, "");
      return [{ kind, name, title: name, path, description: "", problems: [], writtenAs: null, shownAs: null, docx: null, styles: [] }];
    }),
    conflicts: [],
    builtIn: [],
  }),
  read_library: ({ path }, vault) => {
    const text = vault.library[path];
    if (text === undefined) throw `${path} isn't in the Vault.`;
    return text;
  },
  write_library: ({ path, text }, vault) => {
    vault.library[path] = text;
    return null;
  },
  default_offers: () => [],
  get_reviewers: () => [],
  /** Find in Vault: a Work's text, stamped with how many edits the Vault has had. */
  text_for_finding: ({ id, known }, vault) => {
    const text = vault.texts[id];
    if (text === undefined) return { kind: "unreadable", reason: "isn't in the Vault any more" };
    const stamp = String(vault.changes);
    return known === stamp ? { kind: "unchanged" } : { kind: "text", stamp, text };
  },
  /** The Reading panel: a Work's text, read without opening it (vault/reading.rs). */
  read_work: ({ work, known }, vault) => {
    const name = nameOf(work);
    const text = vault.texts[work];
    if (text === undefined) return { kind: "unreadable", id: work, name, identity: null, reason: `${name} isn't in the Vault any more.` };
    const highlights = vault.readingMarks[work] ?? [];
    const stamp = `${vault.changes}:${JSON.stringify(highlights)}`;
    if (known === stamp) return { kind: "unchanged" };
    return { kind: "text", id: work, name, identity: `id-${name}`, stamp, text, inclusions: [], highlights };
  },

  // ---- An open Work ----
  open_work: ({ id }, vault) => {
    const text = textOf(vault, id);
    if (!vault.open.includes(id)) {
      vault.open.push(id);
      vault.preambleChanges[id] = 0; // counted from opening
    }
    return { id, name: nameOf(id), text, problems: [], notice: null };
  },
  leave_work: ({ id }, vault) => workState(vault, id),
  close_work: ({ id }, vault) => {
    vault.open = vault.open.filter((open) => open !== id);
    return null;
  },
  // A Work trashed on another Device while open here (the in-memory Vault has no trash): back where it was.
  restore_open: ({ id }, vault) => {
    textOf(vault, id);
    return id;
  },
  edit: ({ id, ops }, vault) => {
    let changed = false;
    for (const op of ops) changed = apply(vault, id, op) || changed;
    if (changed) vault.changes += 1;
    const wantsHighlights = ops.some((op) => op.op === "highlights" || op.op === "comment" || op.op === "workComment");
    const wantsDismissed = ops.some((op) => op.op === "dismissed");
    return workState(vault, id, {
      ...(wantsHighlights ? { highlights: vault.comments[id] ?? [] } : {}),
      ...(wantsDismissed ? { dismissed: (vault.dismissed[id] ?? []).map((d) => ({ ...d, whole: true })) } : {}),
    });
  },
  work_text: ({ id }, vault) => ({ text: textOf(vault, id), state: workState(vault, id) }),
  get_preamble: ({ id }, vault) => preambleOf(vault, id),
  // Recorded as a Change, which a Revert can take back; the Work's state if it's open.
  set_preamble: ({ id, preamble }, vault) => {
    const before = preambleOf(vault, id).preamble;
    if (JSON.stringify(before) !== JSON.stringify(preamble)) {
      vault.preambleSets.push({ change: `00000001:${500 + vault.preambleSets.length}`, work: id, before, after: preamble });
      setPreamble(vault, id, preamble);
    }
    return vault.open.includes(id) ? workState(vault, id) : null;
  },
  get_milestones: ({ id }, vault) => vault.milestones[id] ?? [],
  make_milestone: ({ id, name }, vault) => {
    const list = (vault.milestones[id] ??= []);
    list.push({ id: `00000001:${90 + list.length}`, name, timeMs: NOW });
    return null;
  },
  get_history: () => ({ sessions: [], milestones: [], notices: [], more: false }),
  complete_at: () => null,
  // Headings only, as Typst's highlighter would tag them: enough to see the colouring arrive.
  colour_typst: ({ text }) => {
    const found = [];
    let at = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("= ")) found.push({ from: at, to: at + line.length, class: "typ-heading" });
      at += line.length + 1;
    }
    return found;
  },

  // ---- Inclusions, Annotations, Comments elsewhere ----
  /** One the editor holds as it is (its stamp in `held`) comes as where it is only. */
  get_inclusions: ({ id, held }, vault) =>
    inclusions(vault, id).map((v) => (held.includes(v.stamp) ? { kind: "held", at: v.at, stamp: v.stamp } : { kind: "shown", ...v })),
  chapters_of: ({ work }, vault) => {
    const found = [];
    let at = 0;
    for (const line of textOf(vault, work).split("\n")) {
      if (line.startsWith("= ")) found.push({ title: line.slice(2), at });
      at += line.length + 1;
    }
    return found;
  },
  // A Work can't include itself (the in-memory Vault knows no deeper loops).
  check_inclusion: ({ id, work }) => {
    if (id === work) throw "A Work can't include itself.";
    return null;
  },
  create_collection: ({ id, works }, vault) => {
    vault.texts[id] = works.map(() => INCLUSION).join("\n\n");
    vault.included[id] = works.map((work) => ({ work, chapter: null }));
    vault.open.push(id);
    return { id, name: nameOf(id), text: vault.texts[id], problems: [], notice: null };
  },
  missing_inclusions: (_, vault) => vault.missingInclusions,
  set_inclusion_styles: ({ id, at, styles }, vault) => {
    inclusionAt(vault, id, at).styles = styles;
    return null;
  },
  settle_split: ({ id, at }, vault) => {
    inclusionAt(vault, id, at).settled = true;
    return null;
  },
  comment_on_inclusion: ({ id, at, from, to, sender, body }, vault) => {
    const list = (vault.includedComments[inclusionAt(vault, id, at).work] ??= []);
    list.push({ id: `ic${list.length + 1}`, from, to, sender, body, quote: shownAt(vault, id, at).slice(from, to), replies: [] });
    return null;
  },
  comment_in: ({ work, ops }, vault) => {
    for (const op of ops) {
      if (op.op !== "reply") continue;
      const comment = (vault.includedComments[work] ?? []).find((c) => c.id === op.comment);
      comment?.replies.push({ id: `r${comment.replies.length + 1}`, sender: op.sender, name: "Author", colour: "author", body: op.body, timeMs: NOW, otherBody: null });
    }
    return null;
  },
  annotate: ({ id, at, from, to, body }, vault) => {
    const list = (vault.annotations[id] ??= []);
    const made = `an${list.length + 1}`;
    list.push({ id: made, at, from, to, body: body.trim(), quote: shownAt(vault, id, at).slice(from, to) });
    return made;
  },
  set_annotation: ({ id, annotation, body }, vault) => {
    const found = (vault.annotations[id] ?? []).find((a) => a.id === annotation);
    if (!found) throw `No Annotation ${annotation} in ${id}`;
    found.body = body.trim();
    return null;
  },
  delete_annotation: ({ id, annotation }, vault) => {
    vault.annotations[id] = (vault.annotations[id] ?? []).filter((a) => a.id !== annotation);
    return null;
  },
  detached_annotations: () => [],

  // ---- Images ----
  get_images: ({ id }, vault) => {
    const text = vault.texts[id] ?? "";
    const own = Object.values(vault.images[id] ?? {}).map((image) => {
      const uses = [];
      for (const m of text.matchAll(/image\(\s*"([^"\n]*)"/g)) {
        if (m[1].toLowerCase() === image.name.toLowerCase()) uses.push(m.index + m[0].indexOf('"') + 1);
      }
      const pastPictures = vault.past[id]?.[image.name.toLowerCase()] ?? [];
      return { ...image, uses, past: pastPictures.length, pastSize: pastPictures.reduce((n, p) => n + p.size, 0), pastPictures, standIn: false };
    });
    return { own, included: [], pastFolder: "" };
  },
  // Insert Image's file picker: always the same small picture, "map.png".
  pick_image: ({ id }, vault) => {
    const had = vault.images[id]?.["map.png"];
    const hash = String(++vault.picked).padStart(64, "0");
    return { hash, name: "map.png", kind: "PNG", size: 77, clash: had ? had.name : null, otherName: "map 2.png", same: had?.hash === hash, wontSync: vault.wontSync };
  },
  // A picture file dropped on the text: kept by the name it came with (a PNG's, by its first bytes).
  keep_image_bytes: ({ work, name, bytes }, vault) => {
    if (![0x89, 0x50, 0x4e, 0x47].every((b, i) => bytes[i] === b)) throw "That file isn't a picture the app can show: it takes PNG, JPEG, GIF, WebP, SVG and PDF.";
    const had = vault.images[work]?.[name.toLowerCase()];
    const hash = String(++vault.picked).padStart(64, "0");
    const dot = name.lastIndexOf(".");
    return { hash, name, kind: "PNG", size: bytes.length, clash: had ? had.name : null, otherName: `${name.slice(0, dot)} 2${name.slice(dot)}`, same: false, wontSync: vault.wontSync };
  },
  image_picture: () => picture(),
  past_picture: () => picture(),
  delete_past_pictures: ({ id, hashes }, vault) => {
    let deleted = 0;
    for (const [key, list] of Object.entries(vault.past[id] ?? {})) {
      vault.past[id][key] = list.filter((p) => !hashes.includes(p.hash) || (deleted++, false));
    }
    return deleted;
  },

  // ---- The Page preview and Exports ----
  compile_preview: (_, vault) => ({ pages: vault.pages, stale: false, errors: [], warnings: [], deviceFonts: [], ms: 1 }),
  /** A plain page with its number on it. */
  preview_page: ({ page }, vault) => {
    const { width, height } = vault.pages[page];
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"><text x="40" y="80" font-size="24">Page ${page + 1}</text></svg>`;
    return { hash: `page-${page}`, svg };
  },
  preview_locate: () => null,
  forget_preview: () => null,
  export_pdf: () => null, // as if the save dialog was cancelled

  // ---- Mods ----
  get_mods: ({ id }, vault) => modsOf(vault, id),
  set_mod: ({ id, name, on }, vault) => {
    vault.mods[id] = switched(vault.mods[id] ?? [], name, on);
    return modsOf(vault, id);
  },
  set_vault_mod: ({ name, on }, vault) => {
    vault.vaultMods = switched(vault.vaultMods, name, on);
    return modsOf(vault, null);
  },
  set_new_work_mod: ({ name, on }, vault) => {
    vault.newWorkMods = switched(vault.newWorkMods, name, on);
    return modsOf(vault, null);
  },
  set_mod_hidden: ({ name, hidden }, vault) => {
    vault.hiddenMods = switched(vault.hiddenMods, name, hidden);
    return modsOf(vault, null);
  },
  get_mod_settings: ({ id }, vault) => modSettings(vault, id),
  set_mod_setting: ({ scope, id, key, value }, vault) => {
    const settings = vault.modSettings;
    const map = scope === "work" ? (settings.work[id!] ??= {}) : scope === "vault" ? settings.vault : settings.newWorks;
    if (value) map[key] = value;
    else delete map[key];
    return modSettings(vault, id);
  },
  show_dismissed: ({ id, name }, vault) => {
    vault.dismissed[id] = (vault.dismissed[id] ?? []).filter((d) => !d.key.startsWith(`${name}/`));
    return modSettings(vault, id);
  },
  // The Spellchecker (spelling.rs): a Dictionary that knows every word but the Vault's misspelt ones.
  spell_check: ({ words }, vault) => words.filter((w) => vault.misspelt.includes(w)),
  spell_suggest: ({ word }, vault) => vault.suggestions[word.toLowerCase()] ?? [],
  dictionary_for: () => ({ code: "en-GB", name: "English (United Kingdom)", builtIn: true, insteadOf: null, offer: null }),
  list_dictionaries: () => ({
    inVault: [],
    builtIn: [{ code: "en-GB", name: "English (United Kingdom)", license: "(MIT AND BSD)", update: false }],
    offered: [{ code: "da", name: "Danish", license: "GPL-2.0 OR LGPL-2.1 OR MPL-1.1", size: 3800884 }],
  }),
  download_dictionary: () => null,
  remove_dictionary: () => null,
  // Prose stats (families.rs, grammar.rs `word_types`, spelling.rs `common_words`): -ed, -ing
  // and -s taken off for a word's family; a few words common.
  word_families: ({ words }) => words.map((w) => w.replace(/(ed|ing|s)$/, "")),
  word_types: ({ paragraphs }) => paragraphs.map((p) => [...p.matchAll(/[\p{L}']+/gu)].map((m) => ({
    from: m.index, to: m.index + m[0].length, tag: ["the", "a", "she", "he", "it", "was", "of", "and"].includes(m[0].toLowerCase()) ? "DET" : "NOUN",
  }))),
  common_words: () => null,
};
