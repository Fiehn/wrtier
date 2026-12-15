// How each open Work is set up. From its Preamble: where its Paragraphs end, its Story elements
// (as its editor shows them) and its language. From the Vault (ADR 0013): its Mods in use on
// this Device, and the Mods' settings. The one holder of these: every trigger (opening the Work,
// its Preamble count going up in a Work State, the Preamble and Mods dialogs, the Style library
// changing, the 10-second poll and window focus) calls `refresh`, which fetches, compares with
// what it held, and pushes only what changed to the Work's editor and the Reading panel. It keeps
// what each Mod adds to the Work's editor, and makes that again only when the Mod's own inputs
// change (the Work's language, the settings under the Mod's ID), so the others keep their state.
// The Mod views (the Chapter list, the count line, the Prose and Marks panels) show what the
// Mods of the Work in front make available: told when another Work comes to the front, and
// when its Mods are set up again.
//
// A Work is held while its tab is open, or while the Reading panel shows it. One the Reading
// panel shows without a tab has no editor and no Mods at work: only its Preamble's facts are
// held, and only the Reading panel is told them.

import type { Extension } from "@codemirror/state";
import { backend } from "./backend";
import type { LibraryItem } from "./bindings/LibraryItem";
import type { ModSettings } from "./bindings/ModSettings";
import type { Mods } from "./bindings/Mods";
import type { ElementInfo } from "./elements";
import { inUse, noSettings, viewsOf, type Mod, type ModAtWork, type ModContext, type View } from "./mods";
import type { Tabs } from "./tabs";

/** How a Work is set up from its Preamble: all the Reading panel needs of it. */
export type PreambleSetup = {
  /** Its Paragraphs end at every line ending (not only at a blank line). */
  atEveryLine: boolean;
  /** Its Story elements as its editor shows them: every one the Style library has, marked if the Work has it. */
  elements: ElementInfo[];
  /** "en", "da", "en-GB"…: which spellings are right, which quotation marks. */
  language: string;
};

/** Its Mods, from the Vault: held only while the Work is open in a tab. */
type ModSetup = {
  /** Which Mods it has, and which this Device hides. */
  mods: Mods;
  /** The Mods' settings: the Vault's, the Work's own, and its Dismissed Marks. */
  settings: ModSettings;
};

/** How a Work is set up, from its Preamble and from the Vault. */
export type Setup = PreambleSetup & ModSetup;

/** What's told a Work's Paragraph setting and Story elements when they change: its editor, the Reading panel. */
export type SetupShown = Pick<Tabs, "setParagraphs" | "setElements">;

/** What WorkSetup needs from the rest of the window. */
export type WorkSetupDeps = {
  /** The open Works' editors, told only what changed. */
  editors: Pick<Tabs, "setParagraphs" | "setElements" | "setMods">;
  /** The Reading panel, told the same of the Work it shows (if it's that Work's). */
  reader: SetupShown;
  /** The Style library as last read (the Story elements' titles and looks come from there). */
  library: { readonly items: LibraryItem[]; readonly builtIn: string[] };
  /** A Work's Mods were set up again (its Mods in use, its language or the settings changed): told after its editor. */
  modsChanged(id: string): void;
  /** A fetch failed: the Work keeps what it had. Said once, until a fetch for that Work works again. */
  error(message: string): void;
  /** The Mod views: told which show for the Work in front (null: none in front) when it changes (`now`) or its Mods do. */
  views: { show(work: string | null, views: ReadonlySet<View>, now: boolean): void };
};

/** The Story elements the library has, and whether a Work with these of the Author's own (`own`) has each. */
export function elementInfos(items: LibraryItem[], builtIn: string[], own: string[]): ElementInfo[] {
  return items.filter((i) => i.kind === "storyElement").map((i) => ({
    name: i.name,
    title: i.title,
    shownAs: i.shownAs ?? "block",
    inWork: builtIn.includes(i.name) || own.includes(i.name),
  }));
}

const sameElements = (a: ElementInfo[], b: ElementInfo[]) => JSON.stringify(a) === JSON.stringify(b);

/** What a Work's Mods are made with: which are in use, its language and the settings (not its Dismissed Marks' counts). */
const modsKey = (s: Setup) => JSON.stringify([inUse(s.mods).map((m) => m.id), s.language, s.settings.vault, s.settings.work]);

/** The settings under a Mod's own ID ("grammar." for the Grammar checker's), in a fixed order. */
const ownSettings = (mod: Mod, settings: Record<string, string>) =>
  Object.entries(settings).filter(([key]) => key.startsWith(`${mod.id}.`)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** What a Mod's editor part is made with: the Work's language, and the Vault's and the Work's settings under its own ID. */
const inputsOf = (mod: Mod, s: Setup) => JSON.stringify([s.language, ownSettings(mod, s.settings.vault), ownSettings(mod, s.settings.work)]);

/** A Mod's editor part as made for a Work, and what it was made with. */
type Made = { inputs: string; extension: Extension };

/**
 * A held Work: whether its tab is open (else only the Reading panel shows it), its setup as last
 * fetched (null until a fetch succeeds; its Mods only while its tab is open), its Mods' editor
 * parts as last made (by Mod ID; only while its tab is open), which fetch has the say, and
 * whether its last fetch failed (and was said).
 */
type Held = { tab: boolean; preamble: PreambleSetup | null; mods: ModSetup | null; made: Map<string, Made>; asked: number; failing: boolean };

const holding = (tab: boolean): Held => ({ tab, preamble: null, mods: null, made: new Map(), asked: 0, failing: false });

export class WorkSetup {
  private held = new Map<string, Held>();
  /** The Work the Reading panel shows, if it shows one. */
  private reading: string | null = null;
  /** The Work in front, if a Work is in front. */
  private inFront: string | null = null;
  /** Counts the fetches started: only a Work's latest one is taken in. */
  private asked = 0;

  constructor(private deps: WorkSetupDeps) {}

  /** A Work's tab opened: fetches its setup and pushes all of it to its editor. */
  async open(id: string): Promise<void> {
    const held = this.held.get(id);
    if (!held) this.held.set(id, holding(true));
    else if (!held.tab) {
      // The Reading panel showed it: its editor is told what's held at once, and its Mods are fetched.
      held.tab = true;
      this.tell(this.deps.editors, id, held);
    }
    await this.refresh(id);
  }

  /**
   * A Work's tab closed (or it goes by another ID now): its setup is dropped, and a fetch under
   * way is ignored. If the Reading panel shows it, its Preamble's facts stay held for it.
   */
  forget(id: string): void {
    const held = this.held.get(id);
    if (!held) return;
    if (this.reading !== id) {
      this.held.delete(id);
      return;
    }
    held.tab = false;
    held.mods = null;
    held.made = new Map();
  }

  /**
   * The Reading panel shows the Work `id` now (null: none): it's told all that's held of it,
   * fetched first unless its tab holds it already. The Work it showed is let go, unless its tab
   * holds it.
   */
  async read(id: string | null): Promise<void> {
    const was = this.reading;
    if (id === was) return;
    this.reading = id;
    if (was !== null && !this.held.get(was)?.tab) this.held.delete(was);
    if (id === null) return;
    const held = this.held.get(id);
    if (held?.preamble) this.tell(this.deps.reader, id, held);
    else {
      if (!held) this.held.set(id, holding(false));
      await this.refresh(id);
    }
  }

  /** The Work `id` came to the front (null: no Work is in front): the views its Mods make available show. */
  front(id: string | null): void {
    if (id === this.inFront) return;
    this.inFront = id;
    this.showViews(true);
  }

  /**
   * Fetches the setup of the Work `id` again (none given: every held Work's), and pushes to its
   * editor and the Reading panel only what changed. A Work not held is left alone. Never
   * rejects: a failed fetch is shown (once, however often it fails again), and the Work keeps
   * what it had.
   */
  async refresh(id?: string): Promise<void> {
    const ids = id === undefined ? [...this.held.keys()] : this.held.has(id) ? [id] : [];
    await Promise.all(ids.map((one) => this.fetch(one)));
  }

  /** What's held for the Work `id` open in a tab: for those who read it rather than are pushed it. Null if it isn't open, or nothing could be fetched yet. */
  of(id: string): Setup | null {
    const held = this.held.get(id);
    return held?.tab && held.preamble && held.mods ? { ...held.preamble, ...held.mods } : null;
  }

  /** The Mods at work in the Work `id` on this Device (none if it isn't open). */
  modsInUse(id: string): Mod[] {
    const setup = this.of(id);
    return setup ? inUse(setup.mods) : [];
  }

  /** What the Work `id`'s Mods are told: its language, the settings, and how to change one (every Work it touches follows). */
  modContext(id: string): ModContext {
    const setup = this.of(id);
    return {
      language: setup?.language ?? "",
      settings: setup?.settings ?? noSettings(),
      setSetting: (scope, key, value) => {
        backend.set_mod_setting({ scope, id: scope === "work" ? id : null, key, value })
          .then(() => this.refresh(scope === "work" ? id : undefined)) // the Vault's settings are every Work's
          .catch((e) => this.deps.error(String(e)));
      },
    };
  }

  /**
   * A Dictionary was downloaded, updated or removed: the Mods that read the Dictionaries are made
   * again in every open Work that has them, with what's held, though nothing held changed.
   */
  remakeMods(): void {
    const reads = (mod: Mod) => !!mod.editor && !!mod.dictionaries;
    for (const id of this.held.keys()) {
      const setup = this.of(id);
      if (setup && inUse(setup.mods).some(reads)) this.pushMods(id, setup, reads);
    }
  }

  /** Tells a newcomer (an editor, the Reading panel) all that's held of the Work `id`. */
  private tell(shown: SetupShown, id: string, { preamble }: Held) {
    if (!preamble) return;
    shown.setParagraphs(id, preamble.atEveryLine);
    shown.setElements(id, preamble.elements);
  }

  /** Shows the views the Mods of the Work in front make available. `now`: it has just come to the front. */
  private showViews(now: boolean) {
    const id = this.inFront;
    this.deps.views.show(id, viewsOf(id === null ? [] : this.modsInUse(id)), now);
  }

  /**
   * Tells the Work's editor its Mods in use. A Mod's editor part is made again only if what it's
   * made with changed, or `remake` says so; the others are handed over as the very same ones.
   */
  private pushMods(id: string, setup: Setup, remake: (mod: Mod) => boolean = () => false) {
    const held = this.held.get(id)!;
    const ctx = this.modContext(id);
    const made = new Map<string, Made>();
    const atWork = inUse(setup.mods).map((mod): ModAtWork => {
      if (!mod.editor) return { mod };
      const inputs = inputsOf(mod, setup);
      let one = held.made.get(mod.id);
      if (!one || one.inputs !== inputs || remake(mod)) one = { inputs, extension: mod.editor(ctx) };
      made.set(mod.id, one);
      return { mod, extension: one.extension };
    });
    held.made = made; // a Mod no longer in use lets go of its part
    this.deps.editors.setMods(id, atWork);
    if (id === this.inFront) this.showViews(false);
    this.deps.modsChanged(id);
  }

  private async fetch(id: string) {
    const held = this.held.get(id)!;
    const asked = (held.asked = ++this.asked);
    /** Dropped meanwhile, or fetched again since: that fetch has the say. */
    const overtaken = () => this.held.get(id) !== held || held.asked !== asked;
    // A Work only read has no Mods at work: its Preamble is all that's fetched.
    const withMods = held.tab;
    let preamble: PreambleSetup;
    let mods: ModSetup | null = null;
    try {
      const [view, workMods, settings] = await Promise.all([
        backend.get_preamble({ id }),
        withMods ? backend.get_mods({ id }) : null,
        withMods ? backend.get_mod_settings({ id }) : null,
      ]);
      const { items, builtIn } = this.deps.library;
      preamble = {
        atEveryLine: view.preamble.paragraphs === "line",
        elements: elementInfos(items, builtIn, view.preamble.elements),
        language: view.preamble.language,
      };
      if (workMods && settings) mods = { mods: workMods, settings };
    } catch (e) {
      // A Work only read says nothing: the Reading panel shows why it can't be read.
      if (overtaken() || held.failing || !held.tab) return;
      held.failing = true;
      this.deps.error(String(e));
      return;
    }
    if (overtaken()) return;
    held.failing = false;
    const was = held.preamble;
    const wasMods = held.mods;
    held.preamble = preamble;
    // Told what changed: its editor if its tab is open, the Reading panel if it shows it.
    const told: SetupShown[] = [];
    if (held.tab) told.push(this.deps.editors);
    if (this.reading === id) told.push(this.deps.reader);
    if (was?.atEveryLine !== preamble.atEveryLine) for (const one of told) one.setParagraphs(id, preamble.atEveryLine);
    if (!was || !sameElements(was.elements, preamble.elements)) for (const one of told) one.setElements(id, preamble.elements);
    if (!held.tab || !mods) return;
    held.mods = mods;
    const setup = { ...preamble, ...mods };
    if (!was || !wasMods || modsKey({ ...was, ...wasMods }) !== modsKey(setup)) this.pushMods(id, setup);
  }
}
