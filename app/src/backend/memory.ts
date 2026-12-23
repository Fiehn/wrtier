// The Rust side imitated in memory, for the tests: a typed Vault and a handler per command it
// knows (./memory/handlers.ts). It never answers a command it doesn't know with something made
// up: that call rejects, naming the command, and is listed in `unimplemented` (every test fails
// afterwards if any is).
//
// Everything sent and answered is copied, as if it had gone through JSON to Rust and back. A
// test sends Rust's events with `emit`, and the window is a fake one whose state is in the Vault.
// Never part of the app's own builds (vite.config.ts checks).

import type { Adapter, AppWindow } from "./index";
import type { Args, Command, EventName, Payload, Result } from "./table";
import { createHub } from "./hub";
import { handlers } from "./memory/handlers";
import type { Checked } from "../bindings/Checked";
import type { Colours } from "../bindings/Colours";
import type { CommentHighlight } from "../bindings/CommentHighlight";
import type { CommentReply } from "../bindings/CommentReply";
import type { Layout } from "../bindings/Layout";
import type { MilestoneInfo } from "../bindings/MilestoneInfo";
import type { PageSize } from "../bindings/PageSize";
import type { PastPicture } from "../bindings/PastPicture";
import type { Preamble } from "../bindings/Preamble";
import type { PreambleView } from "../bindings/PreambleView";
import type { DeviceSyncView } from "../bindings/DeviceSyncView";
import type { InviteView } from "../bindings/InviteView";
import type { Settings } from "../bindings/Settings";
import type { SyncProblem } from "../bindings/SyncProblem";
import type { UninstallCheck } from "../bindings/UninstallCheck";

/** What an Inclusion includes (vault/inclusions.rs): a Work, or the Chapter at `chapter` in its text. */
export type Included = { work: string; chapter: number | null; styles?: string[]; settled?: boolean };

/** A Comment made on included text, kept in the Work it comes from: `from..to` in the shown text. */
export type IncludedComment = { id: string; from: number; to: number; sender: string; body: string; quote: string; replies: CommentReply[] };

/** An Annotation (ADR 0020): on the Inclusion at `at`, `from..to` in the text it shows. */
export type Annotation = { id: string; at: number; from: number; to: number; body: string; quote: string };

/** A Dismissed Mark (ADR 0018), kept as ranges in the text (the real one keeps character IDs). */
export type Dismissal = { key: string; ranges: [number, number][] };

/** An Image's current picture (ADR 0021). */
export type Picture = { name: string; kind: string; size: number; hash: string };

/** The fake window: what it is now, and what was done to it. */
export type FakeWindow = {
  /** Has the system's frame (false: the app draws its own). */
  decorated: boolean;
  maximized: boolean;
  minimized: boolean;
  closed: boolean;
  title: string;
  /** How many times the window was moved with the mouse. */
  drags: number;
};

/** What a window call rejects with where there's none. */
export const NO_WINDOW = "There's no window here.";

/** What the in-memory Rust side keeps. A Work is in the Vault while it has a text. */
export type Vault = {
  /** The Vault the app opens at the start (null: none, as on a first start). */
  lastVault: string | null;
  /** Each Work's text, by its ID ("Short stories/Storm"). */
  texts: Record<string, string>;
  /** Each Work's Preamble; a Work missing here has the default one, titled with its name. */
  preambles: Record<string, PreambleView>;
  /** The Changes the Preamble dialog made (set_preamble), oldest first: what a Revert takes back and a Restore brings back. */
  preambleSets: { change: string; work: string; before: Preamble; after: Preamble }[];
  /** How many times each open Work's Preamble changed since it was opened (`WorkState.preambleChanges`). */
  preambleChanges: Record<string, number>;
  /** Each Work's Comments, as its editor shows them. */
  comments: Record<string, CommentHighlight[]>;
  /** What each Work's Inclusions include, in reading order. */
  included: Record<string, Included[]>;
  /** Comments on included text, by the Work they're kept in. */
  includedComments: Record<string, IncludedComment[]>;
  /** Annotations, by the Work that made them. */
  annotations: Record<string, Annotation[]>;
  /** A Chapter split in its own Work since it was included: after the Chapter at `after`, the new one at `at`. */
  splits: Record<string, { after: number; title: string; at: number }>;
  /** The Comments read_work shows for a Work being read. */
  readingMarks: Record<string, CommentHighlight[]>;
  /** What an Export would leave out (missing_inclusions), for any Work. */
  missingInclusions: string[];
  /** How many edits have changed a text: what Find in Vault's stamps follow. */
  changes: number;
  /** The Works open in tabs. */
  open: string[];
  /** The tabs, as get_layout answers them. */
  layout: Layout;
  /** Each Work's Mods. */
  mods: Record<string, string[]>;
  /** The Vault Mods. */
  vaultMods: string[];
  /** The Mods new Works start with. */
  newWorkMods: string[];
  /** The Mods (and Vault Mods) this Device hides. */
  hiddenMods: string[];
  /** Mods' own settings (vault/marks.rs): the Vault's, each Work's, new Works'. */
  modSettings: { vault: Record<string, string>; work: Record<string, Record<string, string>>; newWorks: Record<string, string> };
  /** Each Work's Dismissed Marks. */
  dismissed: Record<string, Dismissal[]>;
  /** The words the Dictionary doesn't know. */
  misspelt: string[];
  /** Spell_suggest's Suggestions, by the word in lowercase. */
  suggestions: Record<string, string[]>;
  /** The Style library's files, by their path in the Vault (`styles/Courier voice.typ`, `styles/elements/letter.typ`). */
  library: Record<string, string>;
  /** The Vault's folders, besides those its Works are in. */
  vaultFolders: string[];
  /** Each Work's Images, by name in lowercase. */
  images: Record<string, Record<string, Picture>>;
  /** Each Work's Past pictures, by Image (name in lowercase), newest first. */
  past: Record<string, Record<string, PastPicture[]>>;
  /** How many pictures Insert Image's picker has handed out: each is a new one. */
  picked: number;
  /** Each Work's Milestones. */
  milestones: Record<string, MilestoneInfo[]>;
  /** The colours of Works and folders. */
  colours: Colours;
  /** Vault themes, by file. */
  themes: Record<string, { name: string; dark: boolean; css: string }>;
  settings: Settings;
  /** The Vault's Sync problems, as list_works reports them. */
  problems: SyncProblem[];
  /** What "Check for updates" finds. */
  update: Checked;
  /** What "Uninstall…" finds before asking. */
  uninstallCheck: UninstallCheck;
  /** The pages a compile gives (their sizes in points). */
  pages: PageSize[];
  /** Android's shared storage, for the folder browser: each folder and the names of the folders in it. */
  folders: Record<string, string[]>;
  /** The folders that are Vaults, and those Syncthing syncs. */
  vaults: string[];
  syncthingFolders: string[];
  /** How the Vault syncs through Device sync, as device_sync_status answers. */
  deviceSync: DeviceSyncView;
  /** Why what's added next won't reach the other Devices (null: it will). */
  wontSync: string | null;
  /** The Invite make_invite makes (Device sync). */
  invite: InviteView;
  /** Invite links join_vault refuses, with why (as Rust says it); any other Invite link joins. */
  joinRefusals: Record<string, string>;
  /** The app's window (null: none, as on Android). */
  window: FakeWindow | null;
};

/** A Vault with nothing in it, and the settings, update and uninstall a new install has. */
export function emptyVault(): Vault {
  const shared = { theme: "light", fontSize: 17, lineNumbers: false, highlightLine: false, previewFollows: true, commentHighlights: true };
  return {
    lastVault: null,
    texts: {},
    preambles: {},
    preambleSets: [],
    preambleChanges: {},
    comments: {},
    included: {},
    includedComments: {},
    annotations: {},
    splits: {},
    readingMarks: {},
    missingInclusions: [],
    changes: 1,
    open: [],
    layout: { tabs: [], active: null, cursors: {}, reading: null },
    mods: {},
    vaultMods: [],
    newWorkMods: [],
    hiddenMods: [],
    modSettings: { vault: {}, work: {}, newWorks: {} },
    dismissed: {},
    misspelt: [],
    suggestions: {},
    library: {},
    vaultFolders: [],
    images: {},
    past: {},
    picked: 0,
    milestones: {},
    colours: { works: {}, folders: {} },
    themes: {},
    settings: {
      ...shared,
      themeHere: false, fontSizeHere: false, lineNumbersHere: false, highlightLineHere: false, previewFollowsHere: false, commentHighlightsHere: false,
      shortcuts: {}, shortcutsHere: false, hiddenFoldersHere: false, newWorkParagraphs: "line",
      shared,
    },
    problems: [],
    update: { kind: "newest", current: "0.1.2" },
    uninstallCheck: { problem: null, unsaved: [] },
    pages: [],
    folders: {},
    vaults: [],
    syncthingFolders: [],
    deviceSync: { state: "off", line: "Device sync is off", devices: [], notSynced: [], full: false },
    wontSync: null,
    joinRefusals: {},
    invite: { link: "wrtier://join/00", qr: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"240\" height=\"240\"></svg>", expiresMs: 0 },
    window: { decorated: true, maximized: false, minimized: false, closed: false, title: "", drags: 0 },
  };
}

/** Answers command `K` from the Vault. Rejects (throws) with a string, as Rust does. */
export type Handler<K extends Command> = (args: Args<K>, vault: Vault) => Result<K> | Promise<Result<K>>;
export type Handlers = { [K in Command]?: Handler<K> };

export type Memory = Adapter & {
  vault: Vault;
  /** Every call made, in order, as sent. */
  log: { cmd: Command; args: unknown }[];
  /** What each call of `name` was sent, in order (copies: changing them changes nothing). */
  calls<K extends Command>(name: K): Args<K>[];
  /** Answers `name` with `fn` from now on (until `reset`). */
  handle<K extends Command>(name: K, fn: Handler<K>): void;
  /** The commands asked for that have no handler. */
  unimplemented: Command[];
  /** Sends `event` as Rust would, to every handler listening (each gets its own copy). */
  emit<E extends EventName>(event: E, ...payload: [Payload<E>] extends [void] ? [] : [Payload<E>]): void;
  /**
   * Starts again: an empty log, no handlers of a test's own, and an empty Vault given to `seed`.
   * Those listening for events and resizes are the interface's, and keep listening.
   */
  reset(seed?: (vault: Vault) => void): void;
};

/** A new in-memory Rust side, answering with `known` (the in-memory Vault's own handlers by default). */
export function createMemory(known: Handlers = handlers): Memory {
  let own: Handlers = {};
  const hub = createHub();
  const resized = new Set<{ fn: () => void }>();
  /** Does `call` to the window in the Vault, later, as Tauri would; rejects where there's none. */
  const onWindow = <R>(call: (window: FakeWindow) => R): Promise<R> =>
    Promise.resolve().then(() => {
      const window = memory.vault.window;
      if (!window) throw NO_WINDOW;
      return call(window);
    });
  const fakeWindow: AppWindow = {
    isDecorated: () => onWindow((w) => w.decorated),
    isMaximized: () => onWindow((w) => w.maximized),
    toggleMaximize: () => onWindow((w) => {
      w.maximized = !w.maximized;
      for (const { fn } of [...resized]) fn();
    }),
    minimize: () => onWindow((w) => void (w.minimized = true)),
    close: () => onWindow((w) => void (w.closed = true)),
    startDragging: () => onWindow((w) => void w.drags++),
    setTitle: (title) => onWindow((w) => void (w.title = title)),
    onResized: (fn) => onWindow(() => {
      const entry = { fn };
      resized.add(entry);
      return () => void resized.delete(entry);
    }),
  };
  const memory: Memory = {
    vault: emptyVault(),
    log: [],
    unimplemented: [],
    on: (event, fn) => hub.on(event, (payload) => fn(structuredClone(payload))),
    emit: (event, ...payload) => hub.emit(event, payload[0] as never),
    window: fakeWindow,
    calls: <K extends Command>(name: K) => memory.log.filter((entry) => entry.cmd === name).map((entry) => structuredClone(entry.args) as Args<K>),
    handle: (name, fn) => {
      (own as Record<Command, unknown>)[name] = fn;
    },
    reset: (seed) => {
      own = {};
      memory.log = [];
      memory.unimplemented = [];
      memory.vault = emptyVault();
      seed?.(memory.vault);
    },
    invoke: <K extends Command>(name: K, args: Args<K>) => {
      memory.log.push({ cmd: name, args: structuredClone(args) });
      const handler = (own[name] ?? known[name]) as Handler<K> | undefined;
      if (!handler) {
        memory.unimplemented.push(name);
        return Promise.reject(new Error(`The in-memory backend has no handler for ${name}.`));
      }
      // Answered later, as Rust would be.
      return Promise.resolve().then(() => handler(structuredClone(args), memory.vault)).then((answer) => structuredClone(answer));
    },
  };
  return memory;
}

/** The one behind the backend in the tests: a fresh one for each (src/backend/setup.ts). */
export let memory: Memory = createMemory();

/** Puts a fresh in-memory Rust side in `memory`, and gives it. */
export function freshMemory(): Memory {
  memory = createMemory();
  return memory;
}

export { memory as default };
