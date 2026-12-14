// How each open Work is set up, from its Preamble: where its Paragraphs end, its Story elements
// (as its editor shows them) and its language. The one holder of these: every trigger (opening
// the Work, its Preamble count going up in a Work State, the Preamble dialog, the Style library
// changing) calls `refresh`, which fetches, compares with what it held, and pushes only what
// changed to the Work's editor.
//
// Its language is held here, but the Mods still read their own copy (main.ts) for now.

import { backend } from "./backend";
import type { LibraryItem } from "./bindings/LibraryItem";
import type { ElementInfo } from "./elements";
import type { Tabs } from "./tabs";

/** How a Work is set up, from its Preamble. */
export type Setup = {
  /** Its Paragraphs end at every line ending (not only at a blank line). */
  atEveryLine: boolean;
  /** Its Story elements as its editor shows them: every one the Style library has, marked if the Work has it. */
  elements: ElementInfo[];
  /** "en", "da", "en-GB"…: which spellings are right, which quotation marks. */
  language: string;
};

/** What WorkSetup needs from the rest of the window. */
export type WorkSetupDeps = {
  /** The open Works' editors, told only what changed. */
  editors: Pick<Tabs, "setParagraphs" | "setElements">;
  /** The Style library as last read (the Story elements' titles and looks come from there). */
  library: { readonly items: LibraryItem[]; readonly builtIn: string[] };
  /** A fetch failed: the Work keeps what it had. */
  error(message: string): void;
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

/** An open Work's setup as last fetched (null until a fetch succeeds), and which fetch has the say. */
type Held = { setup: Setup | null; asked: number };

export class WorkSetup {
  private held = new Map<string, Held>();
  /** Counts the fetches started: only a Work's latest one is taken in. */
  private asked = 0;

  constructor(private deps: WorkSetupDeps) {}

  /** A Work's tab opened: fetches its setup and pushes all of it to its editor. */
  async open(id: string): Promise<void> {
    if (!this.held.has(id)) this.held.set(id, { setup: null, asked: 0 });
    await this.refresh(id);
  }

  /** A Work's tab closed (or it goes by another ID now): its setup is dropped, and a fetch under way is ignored. */
  forget(id: string): void {
    this.held.delete(id);
  }

  /**
   * Fetches the setup of the Work `id` again (none given: every open Work's), and pushes to its
   * editor only what changed. A Work that isn't open is left alone. Never rejects: a failed
   * fetch is shown, and the Work keeps what it had.
   */
  async refresh(id?: string): Promise<void> {
    const ids = id === undefined ? [...this.held.keys()] : this.held.has(id) ? [id] : [];
    await Promise.all(ids.map((one) => this.fetch(one)));
  }

  /** What's held for the Work `id`: for those who read it rather than are pushed it. Null if it isn't open, or nothing could be fetched yet. */
  of(id: string): Setup | null {
    return this.held.get(id)?.setup ?? null;
  }

  private async fetch(id: string) {
    const held = this.held.get(id)!;
    const asked = (held.asked = ++this.asked);
    /** Closed meanwhile, or fetched again since: that fetch has the say. */
    const overtaken = () => this.held.get(id) !== held || held.asked !== asked;
    let setup: Setup;
    try {
      const { preamble } = await backend.get_preamble({ id });
      const { items, builtIn } = this.deps.library;
      setup = { atEveryLine: preamble.paragraphs === "line", elements: elementInfos(items, builtIn, preamble.elements), language: preamble.language };
    } catch (e) {
      if (!overtaken()) this.deps.error(String(e));
      return;
    }
    if (overtaken()) return;
    const was = held.setup;
    held.setup = setup;
    const { editors } = this.deps;
    if (was?.atEveryLine !== setup.atEveryLine) editors.setParagraphs(id, setup.atEveryLine);
    if (!was || !sameElements(was.elements, setup.elements)) editors.setElements(id, setup.elements);
  }
}
