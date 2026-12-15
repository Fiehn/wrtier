import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { backend } from "./backend";
import { memory } from "./backend/memory";
import type { LibraryItem } from "./bindings/LibraryItem";
import type { Preamble } from "./bindings/Preamble";
import { MODS, type Mod, type ModAtWork, type ModContext } from "./mods";
import { changingParagraphs, paragraphSettingEffects, proseOf } from "./paragraphview";
import { WorkSync } from "./sync";
import { WorkSetup } from "./worksetup";

/** A Story element in the Style library. */
const element = (name: string, shownAs: string | null = null): LibraryItem => ({
  kind: "storyElement", name, title: name[0].toUpperCase() + name.slice(1), path: `styles/elements/${name}.typ`,
  description: "", problems: [], writtenAs: null, shownAs, docx: null, styles: [],
});

/** The Style library: "part" is built in, "letter" is the Author's own. */
const library = { items: [element("part", "heading"), element("letter")], builtIn: ["part"] };

/** The Work "Rain" in the in-memory Vault, with this much of its Preamble set. */
function rain(preamble: Partial<Preamble> = {}, text = "The rain had stopped.\nGulls circled.") {
  memory.vault.texts.Rain = text;
  memory.vault.preambles.Rain = {
    preamble: { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "blank", raw: "", ...preamble },
    rawOther: null,
  };
}

/** A Reading panel that shows none of the Works here. */
const noReader = () => ({ setParagraphs: vi.fn(), setElements: vi.fn() });

/** Mod views that note which they're told to show. */
const noViews = () => ({ show: vi.fn() });

/** A WorkSetup whose editors and Reading panel note what they're told, and whose errors are noted too. */
function setup() {
  const editors = { setParagraphs: vi.fn(), setElements: vi.fn(), setMods: vi.fn() };
  const reader = { setParagraphs: vi.fn(), setElements: vi.fn() };
  const error = vi.fn();
  const modsChanged = vi.fn();
  const views = noViews();
  const workSetup = new WorkSetup({ editors, reader, library, error, modsChanged, views });
  return { workSetup, editors, reader, error, modsChanged, views };
}

/** The Mods a Work's editor was last told it has at work, each with what it adds to the editor. */
const lastAtWork = (editors: { setMods: Mock }, id: string) =>
  editors.setMods.mock.calls.filter(([to]) => to === id).slice(-1)[0]?.[1] as ModAtWork[] | undefined;

/** The Mods a Work's editor was last told it has in use, by ID. */
const lastMods = (editors: { setMods: Mock }, id: string) => lastAtWork(editors, id)?.map(({ mod }) => mod.id);

/** What each Mod in use last added to a Work's editor, by the Mod's ID. */
const lastExtensions = (editors: { setMods: Mock }, id: string) =>
  new Map((lastAtWork(editors, id) ?? []).flatMap(({ mod, extension }) => (extension ? [[mod.id, extension] as const] : [])));

/** What each editor part a Mod made was made with (the Work's language, the settings): noted as the Mods make them. */
const madeWith = new Map<Extension, ModContext>();

beforeEach(() => {
  madeWith.clear();
  for (const mod of MODS) {
    const make = mod.editor;
    if (!make) continue;
    vi.spyOn(mod, "editor").mockImplementation((ctx) => {
      const made = make(ctx);
      madeWith.set(made, ctx);
      return made;
    });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** What one Mod in a Work's editor was made with (its language, the settings), as the editor last has it. */
const lastContext = (editors: { setMods: Mock }, id: string, mod: string) => {
  const made = lastExtensions(editors, id).get(mod);
  return made === undefined ? undefined : madeWith.get(made);
};

/** The Preamble as another Device's Sync would bring it in: the open Work's Preamble count goes up. */
function anotherDeviceSets(preamble: Partial<Preamble>) {
  const view = memory.vault.preambles.Rain;
  view.preamble = { ...view.preamble, ...preamble };
  memory.vault.preambleChanges.Rain = (memory.vault.preambleChanges.Rain ?? 0) + 1;
}

/**
 * The open Work's editor, on a stand-in for its view (a real EditorState), set up as a tab's is:
 * its Paragraph setting can change, it sends everything typed through a WorkSync, and a Preamble
 * count that went up refreshes it.
 */
function editorOf(id: string, workSetup: () => WorkSetup) {
  const view = {
    state: EditorState.create({ doc: memory.vault.texts[id], extensions: changingParagraphs(false) }),
    dispatch(spec: TransactionSpec) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      sync.track(tr);
    },
  };
  const events = { state: vi.fn(), burstClosed: vi.fn(), highlights: vi.fn(), tints: vi.fn(), grew: vi.fn(), error: vi.fn(), preambleChanged: () => void workSetup().refresh(id) };
  const sync = new WorkSync(id, view as unknown as EditorView, events);
  const editors = {
    setParagraphs: vi.fn((_: string, atLine: boolean) => view.dispatch({ effects: paragraphSettingEffects(view.state, atLine) })),
    setElements: vi.fn(),
    setMods: vi.fn(),
  };
  const type = (at: number, text: string) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  /** The Paragraphs the editor's text reads as, for the Mods and the counts. */
  const paragraphs = () => proseOf(view.state).passages().map((p) => view.state.sliceDoc(p.from, p.to));
  return { view, sync, editors, type, paragraphs };
}

/** Lets every answer the in-memory backend has started arrive. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("WorkSetup", () => {
  it("opening a Work fetches its Preamble and Mods and pushes its setup to its editor once", async () => {
    rain({ paragraphs: "line", elements: ["letter"], language: "da" });
    memory.vault.mods.Rain = ["spellcheck", "chapters"];
    memory.vault.modSettings.work.Rain = { "spellcheck.names": "off" };
    const { workSetup, editors, modsChanged } = setup();
    await workSetup.open("Rain");
    expect(editors.setParagraphs.mock.calls).toEqual([["Rain", true]]);
    expect(editors.setElements.mock.calls).toEqual([["Rain", [
      { name: "part", title: "Part", shownAs: "heading", inWork: true },
      { name: "letter", title: "Letter", shownAs: "block", inWork: true },
    ]]]);
    expect(editors.setMods).toHaveBeenCalledTimes(1);
    expect(lastMods(editors, "Rain")).toEqual(["chapters", "spellcheck"]); // in the Mods list's order
    expect(lastContext(editors, "Rain", "spellcheck")).toMatchObject({ language: "da", settings: { work: { "spellcheck.names": "off" } } });
    expect(modsChanged.mock.calls).toEqual([["Rain"]]);
    expect(workSetup.of("Rain")).toEqual({
      atEveryLine: true,
      elements: editors.setElements.mock.calls[0][1],
      language: "da",
      mods: { work: ["spellcheck", "chapters"], newWorks: [], vault: [], hidden: [] },
      settings: { vault: {}, work: { "spellcheck.names": "off" }, newWorks: {}, dismissed: {} },
    });
    expect(workSetup.of("Snow")).toBeNull();
    expect(workSetup.modsInUse("Snow")).toEqual([]);
  });

  it("a refresh that finds nothing changed pushes nothing, and doesn't set up the editor's Mods again", async () => {
    rain({ paragraphs: "line" });
    memory.vault.mods.Rain = ["spellcheck"];
    const { workSetup, editors, modsChanged } = setup();
    await workSetup.open("Rain");
    await workSetup.refresh("Rain");
    await workSetup.refresh();
    expect(memory.calls("get_preamble")).toHaveLength(3);
    expect(memory.calls("get_mods")).toHaveLength(3);
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
    expect(editors.setElements).toHaveBeenCalledTimes(1);
    expect(editors.setMods).toHaveBeenCalledTimes(1);
    expect(modsChanged).toHaveBeenCalledTimes(1);
  });

  it("a refresh pushes only what changed", async () => {
    rain();
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    anotherDeviceSets({ elements: ["letter"] });
    await workSetup.refresh("Rain");
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
    expect(editors.setElements).toHaveBeenCalledTimes(2);
    expect(editors.setElements.mock.lastCall![1].find((e: { name: string }) => e.name === "letter").inWork).toBe(true);
  });

  it("a refresh after the Style library changed pushes the Story elements as they now look", async () => {
    rain();
    const items = [element("part", "heading")];
    const editors = { setParagraphs: vi.fn(), setElements: vi.fn(), setMods: vi.fn() };
    const workSetup = new WorkSetup({ editors, reader: noReader(), library: { items, builtIn: ["part"] }, error: vi.fn(), modsChanged: vi.fn(), views: noViews() });
    await workSetup.open("Rain");
    items.push(element("letter"));
    await workSetup.refresh();
    expect(editors.setElements.mock.lastCall![1].map((e: { name: string }) => e.name)).toEqual(["part", "letter"]);
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
  });

  it("a closed Work's refresh does nothing, even one already under way", async () => {
    rain();
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    workSetup.forget("Rain");
    await workSetup.refresh("Rain");
    await workSetup.refresh();
    expect(memory.calls("get_preamble")).toHaveLength(1);
    expect(workSetup.of("Rain")).toBeNull();

    // Closed while its Preamble was being fetched: nothing reaches the editor.
    await workSetup.open("Rain");
    anotherDeviceSets({ paragraphs: "line" });
    const refreshing = workSetup.refresh("Rain");
    workSetup.forget("Rain");
    await refreshing;
    expect(editors.setParagraphs.mock.calls).toEqual([["Rain", false], ["Rain", false]]);
    expect(workSetup.of("Rain")).toBeNull();
  });

  it("a failed fetch keeps the old setup and shows the error", async () => {
    rain({ paragraphs: "line" });
    const { workSetup, editors, error } = setup();
    await workSetup.open("Rain");
    const held = workSetup.of("Rain");
    memory.handle("get_preamble", () => {
      throw "Rain.db couldn't be read: it's locked.";
    });
    await workSetup.refresh("Rain");
    expect(error).toHaveBeenCalledWith("Rain.db couldn't be read: it's locked.");
    expect(workSetup.of("Rain")).toEqual(held);
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
    expect(editors.setElements).toHaveBeenCalledTimes(1);
    expect(editors.setMods).toHaveBeenCalledTimes(1);
  });

  it("a Work whose fetch keeps failing, poll after poll, shows its error once, until a fetch works again", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    const { workSetup, error } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    let locked = true;
    memory.handle("get_mods", ({ id }, vault) => {
      if (locked && id === "Rain") throw "vault.db couldn't be read: it's locked.";
      return { work: vault.mods[id!] ?? [], newWorks: [], vault: [], hidden: [] };
    });
    for (let poll = 0; poll < 3; poll++) await workSetup.refresh();
    expect(error.mock.calls).toEqual([["vault.db couldn't be read: it's locked."]]);

    locked = false;
    await workSetup.refresh();
    locked = true;
    await workSetup.refresh();
    await workSetup.refresh("Rain");
    expect(error).toHaveBeenCalledTimes(2); // failing again after working is said again, once
  });

  it("an answer overtaken by a later refresh is dropped", async () => {
    rain();
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const before = structuredClone(memory.vault.preambles.Rain);
    let asked = 0;
    memory.handle("get_preamble", async ({ id }, vault) => {
      if (++asked > 1) return vault.preambles[id];
      await held; // the first refresh's answer: the Preamble as it was, arriving last
      return before;
    });
    const first = workSetup.refresh("Rain");
    anotherDeviceSets({ paragraphs: "line" });
    await workSetup.refresh("Rain");
    release();
    await first;
    expect(editors.setParagraphs.mock.calls).toEqual([["Rain", false], ["Rain", true]]);
    expect(workSetup.of("Rain")?.atEveryLine).toBe(true);
  });
});

describe("a Work's Mods", () => {
  it("a Mod switched on for the Work on another Device appears in its editor after the poll's refresh", async () => {
    rain();
    memory.vault.mods.Rain = ["counts"];
    const { workSetup, editors, modsChanged } = setup();
    await workSetup.open("Rain");
    expect(lastMods(editors, "Rain")).toEqual(["counts"]);
    expect(modsChanged.mock.calls).toEqual([["Rain"]]);

    memory.vault.mods.Rain = ["counts", "spellcheck"]; // synced in from another Device
    await workSetup.refresh(); // the 10-second poll
    expect(lastMods(editors, "Rain")).toEqual(["counts", "spellcheck"]);
    expect(lastContext(editors, "Rain", "spellcheck")?.language).toBe("en");
    expect(workSetup.modsInUse("Rain").map((m) => m.id)).toEqual(["counts", "spellcheck"]);
    expect(modsChanged.mock.calls).toEqual([["Rain"], ["Rain"]]);
  });

  it("a Mod setting changed for the Vault, from one Work's editor, reaches every open Work", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: ["dialogue"], Snow: ["dialogue"] };
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    lastContext(editors, "Rain", "dialogue")!.setSetting("vault", "dialogue.verbs", "said,asked");
    await vi.waitFor(() => expect(editors.setMods).toHaveBeenCalledTimes(4));
    expect(lastContext(editors, "Rain", "dialogue")?.settings.vault).toEqual({ "dialogue.verbs": "said,asked" });
    expect(lastContext(editors, "Snow", "dialogue")?.settings.vault).toEqual({ "dialogue.verbs": "said,asked" });
    expect(workSetup.of("Snow")?.settings.vault).toEqual({ "dialogue.verbs": "said,asked" });

    // One for this Work alone reaches only it.
    lastContext(editors, "Snow", "dialogue")!.setSetting("work", "dialogue.rule.x", "off");
    await vi.waitFor(() => expect(editors.setMods).toHaveBeenCalledTimes(5));
    expect(lastContext(editors, "Snow", "dialogue")?.settings.work).toEqual({ "dialogue.rule.x": "off" });
    expect(memory.calls("get_mods").filter(({ id }) => id === "Rain")).toHaveLength(2);
  });

  it("a Mod hidden on this Device leaves every open Work that has it", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: ["spellcheck", "counts"], Snow: ["spellcheck"] };
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    await backend.set_mod_hidden({ name: "spellcheck", hidden: true });
    await workSetup.refresh();
    expect(lastMods(editors, "Rain")).toEqual(["counts"]);
    expect(lastMods(editors, "Snow")).toEqual([]);
    expect(workSetup.of("Rain")?.mods.work).toEqual(["spellcheck", "counts"]); // the Work still has it
  });

  it("a Dictionary changing makes the Mods that read the Dictionaries again in every open Work, though nothing held changed", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: ["spellcheck", "prose", "grammar", "dialogue", "syntax"], Snow: ["chapters", "grammar"] };
    const { workSetup, editors, modsChanged } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    const before = lastExtensions(editors, "Rain");
    workSetup.remakeMods();
    expect(lastMods(editors, "Rain")).toEqual(["spellcheck", "dialogue", "grammar", "syntax", "prose"]);
    const after = lastExtensions(editors, "Rain");
    // The Spellchecker's words, and the Prose stats' common words outside English, come from the Dictionaries.
    expect(after.get("spellcheck")).not.toBe(before.get("spellcheck"));
    expect(after.get("prose")).not.toBe(before.get("prose"));
    for (const mod of ["grammar", "dialogue", "syntax"]) expect(after.get(mod), mod).toBe(before.get(mod));
    // Snow's Mods read no Dictionary: its editor isn't set up again.
    expect(editors.setMods.mock.calls.map(([id]) => id)).toEqual(["Rain", "Snow", "Rain"]);
    expect(modsChanged.mock.calls).toEqual([["Rain"], ["Snow"], ["Rain"]]);
    expect(memory.calls("get_mods")).toHaveLength(2); // nothing fetched
  });
});

describe("only the Mods whose own inputs changed are made again", () => {
  it("a Prose stats setting changed for the Work makes only the Prose stats again: the other Mods' editor parts are the very same", async () => {
    rain();
    memory.vault.mods.Rain = ["grammar", "spellcheck", "prose"];
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    const before = lastExtensions(editors, "Rain");

    workSetup.modContext("Rain").setSetting("work", "prose.echo-marks", "on"); // the Prose stats' part of the Mods dialog
    await vi.waitFor(() => expect(editors.setMods).toHaveBeenCalledTimes(2));
    const after = lastExtensions(editors, "Rain");
    expect(after.get("grammar")).toBe(before.get("grammar"));
    expect(after.get("spellcheck")).toBe(before.get("spellcheck"));
    expect(after.get("prose")).not.toBe(before.get("prose"));
    expect(lastContext(editors, "Rain", "prose")?.settings.work).toEqual({ "prose.echo-marks": "on" });
  });

  it("a Vault setting of the Dialogue checker makes the Dialogue checker again in every open Work, and nothing else", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: ["dialogue", "grammar", "syntax"], Snow: ["dialogue", "spellcheck", "prose"] };
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    const rainBefore = lastExtensions(editors, "Rain");
    const snowBefore = lastExtensions(editors, "Snow");

    workSetup.modContext("Rain").setSetting("vault", "dialogue.verb.hissed", "add"); // a Speech verb added from a Mark's card
    await vi.waitFor(() => expect(editors.setMods).toHaveBeenCalledTimes(4));
    const rainAfter = lastExtensions(editors, "Rain");
    const snowAfter = lastExtensions(editors, "Snow");
    expect(rainAfter.get("dialogue")).not.toBe(rainBefore.get("dialogue"));
    expect(snowAfter.get("dialogue")).not.toBe(snowBefore.get("dialogue"));
    expect(lastContext(editors, "Snow", "dialogue")?.settings.vault).toEqual({ "dialogue.verb.hissed": "add" });
    expect(rainAfter.get("grammar")).toBe(rainBefore.get("grammar"));
    expect(rainAfter.get("syntax")).toBe(rainBefore.get("syntax"));
    expect(snowAfter.get("spellcheck")).toBe(snowBefore.get("spellcheck"));
    expect(snowAfter.get("prose")).toBe(snowBefore.get("prose"));
  });

  it("a Work's language changed makes every one of its Mods again, and no other Work's", async () => {
    rain({ language: "en" });
    memory.vault.texts.Snow = "It snowed.";
    const all = ["spellcheck", "dialogue", "grammar", "syntax", "prose"];
    memory.vault.mods = { Rain: all, Snow: all };
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    const rainBefore = lastExtensions(editors, "Rain");
    const snowBefore = lastExtensions(editors, "Snow");

    anotherDeviceSets({ language: "en-GB" });
    await workSetup.refresh();
    const rainAfter = lastExtensions(editors, "Rain");
    for (const mod of all) {
      expect(rainAfter.get(mod), mod).not.toBe(rainBefore.get(mod));
      expect(lastContext(editors, "Rain", mod)?.language, mod).toBe("en-GB");
    }
    expect(lastExtensions(editors, "Snow")).toEqual(snowBefore); // Snow's wasn't told anything
    expect(editors.setMods.mock.calls.filter(([id]) => id === "Snow")).toHaveLength(1);
  });

  it("a Mod switched on or off adds or takes away only its own editor part", async () => {
    rain();
    memory.vault.mods.Rain = ["grammar", "spellcheck"];
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    const before = lastExtensions(editors, "Rain");

    await backend.set_mod({ id: "Rain", name: "dialogue", on: true }); // the Mods dialog
    await workSetup.refresh("Rain");
    const on = lastExtensions(editors, "Rain");
    expect([...on.keys()]).toEqual(["spellcheck", "dialogue", "grammar"]);
    expect(on.get("grammar")).toBe(before.get("grammar"));
    expect(on.get("spellcheck")).toBe(before.get("spellcheck"));

    await backend.set_mod({ id: "Rain", name: "grammar", on: false });
    await workSetup.refresh("Rain");
    const off = lastExtensions(editors, "Rain");
    expect([...off.keys()]).toEqual(["spellcheck", "dialogue"]);
    expect(off.get("spellcheck")).toBe(before.get("spellcheck"));
    expect(off.get("dialogue")).toBe(on.get("dialogue"));
  });

  it("a Work's tab closed lets go of its Mods' editor parts: opened again, they're made afresh", async () => {
    rain();
    memory.vault.mods.Rain = ["grammar"];
    const { workSetup, editors } = setup();
    await workSetup.read("Rain"); // the Reading panel keeps the Work held while its tab is closed
    await workSetup.open("Rain");
    const first = lastExtensions(editors, "Rain").get("grammar");
    workSetup.forget("Rain");
    await workSetup.open("Rain");
    expect(editors.setMods).toHaveBeenCalledTimes(2);
    expect(lastExtensions(editors, "Rain").get("grammar")).not.toBe(first);
  });
});

describe("a Preamble changed by any route reaches the open Work's editor", () => {
  it("a WorkState whose Preamble count went up re-fetches and reconfigures the Paragraph setting and Story elements", async () => {
    rain();
    let workSetup!: WorkSetup;
    const editor = editorOf("Rain", () => workSetup);
    workSetup = new WorkSetup({ editors: editor.editors, reader: noReader(), library, error: vi.fn(), modsChanged: vi.fn(), views: noViews() });
    await workSetup.open("Rain");
    expect(editor.paragraphs()).toEqual(["The rain had stopped.\nGulls circled."]);

    anotherDeviceSets({ paragraphs: "line", elements: ["letter"] }); // taken in by a Sync
    editor.type(0, "Then "); // Rust's answer to the next batch has the count gone up
    await editor.sync.idle();
    await settle();
    expect(editor.paragraphs()).toEqual(["Then The rain had stopped.", "Gulls circled."]);
    expect(editor.editors.setElements.mock.lastCall![1].map((e: { inWork: boolean }) => e.inWork)).toEqual([true, true]);
    expect(workSetup.of("Rain")?.atEveryLine).toBe(true);

    // The next answer has the same count: nothing is fetched again.
    const fetched = memory.calls("get_preamble").length;
    editor.type(0, "And ");
    await editor.sync.idle();
    await settle();
    expect(memory.calls("get_preamble")).toHaveLength(fetched);
  });

  it("a language changed with the Preamble count going up reaches the Mods at once, not at the next poll", async () => {
    rain({ language: "en" });
    memory.vault.mods.Rain = ["dialogue"];
    let workSetup!: WorkSetup;
    const editor = editorOf("Rain", () => workSetup);
    workSetup = new WorkSetup({ editors: editor.editors, reader: noReader(), library, error: vi.fn(), modsChanged: vi.fn(), views: noViews() });
    await workSetup.open("Rain");
    expect(lastContext(editor.editors, "Rain", "dialogue")?.language).toBe("en");

    anotherDeviceSets({ language: "da" }); // taken in by a Sync
    editor.type(0, "Then ");
    await editor.sync.idle();
    await settle();
    expect(editor.editors.setMods).toHaveBeenCalledTimes(2);
    expect(lastContext(editor.editors, "Rain", "dialogue")?.language).toBe("da");
    expect(lastMods(editor.editors, "Rain")).toEqual(["dialogue"]);
    expect(editor.editors.setParagraphs).toHaveBeenCalledTimes(1); // only what changed
  });

  it("a Revert of the Preamble dialog's Change takes the Paragraph setting back, and the editor reads its prose by it at once", async () => {
    rain();
    let workSetup!: WorkSetup;
    const editor = editorOf("Rain", () => workSetup);
    workSetup = new WorkSetup({ editors: editor.editors, reader: noReader(), library, error: vi.fn(), modsChanged: vi.fn(), views: noViews() });
    await workSetup.open("Rain");
    const { preamble } = memory.vault.preambles.Rain;
    await backend.set_preamble({ id: "Rain", preamble: { ...preamble, paragraphs: "line" } }); // the Preamble dialog, in another window
    await workSetup.refresh("Rain"); // the dialog saving
    expect(editor.paragraphs()).toEqual(["The rain had stopped.", "Gulls circled."]);

    // The History tab reverts the dialog's Change.
    const [{ change }] = memory.vault.preambleSets;
    editor.sync.history({ op: "revert", changes: [change], dependents: true });
    await editor.sync.idle();
    await settle();
    expect(memory.vault.preambles.Rain.preamble.paragraphs).toBe("blank");
    expect(editor.paragraphs()).toEqual(["The rain had stopped.\nGulls circled."]);
    expect(memory.calls("open_work")).toEqual([]); // never reopened

    // Restoring it brings it back.
    editor.sync.history({ op: "restore", changes: [change] });
    await editor.sync.idle();
    await settle();
    expect(editor.paragraphs()).toEqual(["The rain had stopped.", "Gulls circled."]);
  });
});

describe("the Reading panel", () => {
  it("shows a Work that isn't open in a tab with its Paragraph setting and Story elements, and only its Preamble is fetched", async () => {
    rain({ paragraphs: "line", elements: ["letter"] });
    const { workSetup, editors, reader } = setup();
    await workSetup.read("Rain");
    expect(reader.setParagraphs.mock.calls).toEqual([["Rain", true]]);
    expect(reader.setElements.mock.calls).toEqual([["Rain", [
      { name: "part", title: "Part", shownAs: "heading", inWork: true },
      { name: "letter", title: "Letter", shownAs: "block", inWork: true },
    ]]]);
    // It has no editor here, and no Mods at work.
    expect(editors.setParagraphs).not.toHaveBeenCalled();
    expect(editors.setElements).not.toHaveBeenCalled();
    expect(editors.setMods).not.toHaveBeenCalled();
    expect(memory.calls("get_mods")).toEqual([]);
    expect(memory.calls("get_mod_settings")).toEqual([]);
  });

  it("follows a Paragraph setting changed in the Vault after the poll's refresh, and is told only that", async () => {
    rain();
    const { workSetup, reader } = setup();
    await workSetup.read("Rain");
    memory.vault.preambles.Rain.preamble.paragraphs = "line"; // the Preamble dialog, or a Sync, while it isn't open
    await workSetup.refresh(); // the 10-second poll
    expect(reader.setParagraphs.mock.calls).toEqual([["Rain", false], ["Rain", true]]);
    expect(reader.setElements).toHaveBeenCalledTimes(1);
  });

  it("showing another Work holds that Work's setup, and drops the last one's", async () => {
    rain({ paragraphs: "line" });
    memory.vault.texts.Snow = "It snowed.";
    const { workSetup, reader } = setup();
    await workSetup.read("Rain");
    await workSetup.read("Snow");
    expect(reader.setParagraphs.mock.calls).toEqual([["Rain", true], ["Snow", false]]);
    await workSetup.refresh(); // the poll: Rain isn't fetched any more
    expect(memory.calls("get_preamble").map(({ id }) => id)).toEqual(["Rain", "Snow", "Snow"]);
    await workSetup.read(null); // the panel closed: nothing is held
    await workSetup.refresh();
    expect(memory.calls("get_preamble")).toHaveLength(3);
  });

  it("showing a Work open in a tab tells the panel what's held at once, follows it with its editor, and leaves it held when it moves on", async () => {
    rain({ paragraphs: "line" });
    memory.vault.texts.Snow = "It snowed.";
    const { workSetup, editors, reader } = setup();
    await workSetup.open("Rain");
    await workSetup.read("Rain");
    expect(reader.setParagraphs.mock.calls).toEqual([["Rain", true]]);
    expect(reader.setElements).toHaveBeenCalledTimes(1);
    expect(memory.calls("get_preamble")).toHaveLength(1); // nothing fetched: its tab keeps it up to date

    anotherDeviceSets({ paragraphs: "blank" });
    await workSetup.refresh("Rain"); // its Preamble count went up
    expect(editors.setParagraphs.mock.lastCall).toEqual(["Rain", false]);
    expect(reader.setParagraphs.mock.lastCall).toEqual(["Rain", false]);

    await workSetup.read("Snow");
    expect(workSetup.of("Rain")?.atEveryLine).toBe(false); // its tab still holds it
    anotherDeviceSets({ paragraphs: "line" });
    await workSetup.refresh();
    expect(editors.setParagraphs.mock.lastCall).toEqual(["Rain", true]);
    expect(reader.setParagraphs.mock.calls.filter(([id]) => id === "Rain")).toHaveLength(2); // the panel isn't told of it any more
  });

  it("a Work shown in the panel whose tab opens: its editor is told all of it, and its Mods are fetched; its tab closed, the panel keeps it", async () => {
    rain({ paragraphs: "line" });
    memory.vault.mods.Rain = ["spellcheck"];
    const { workSetup, editors, reader } = setup();
    await workSetup.read("Rain");
    await workSetup.open("Rain");
    expect(editors.setParagraphs.mock.calls).toEqual([["Rain", true]]);
    expect(editors.setElements).toHaveBeenCalledTimes(1);
    expect(lastMods(editors, "Rain")).toEqual(["spellcheck"]);
    expect(reader.setParagraphs).toHaveBeenCalledTimes(1);

    workSetup.forget("Rain");
    expect(workSetup.of("Rain")).toBeNull();
    expect(workSetup.modsInUse("Rain")).toEqual([]);
    memory.vault.preambles.Rain.preamble.paragraphs = "blank";
    await workSetup.refresh(); // the poll
    expect(reader.setParagraphs.mock.lastCall).toEqual(["Rain", false]);
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
    expect(memory.calls("get_mods")).toHaveLength(1);
  });

  it("a Work only read whose Preamble can't be fetched keeps what it had, and says nothing: the panel says why it can't be read", async () => {
    rain({ paragraphs: "line" });
    const { workSetup, reader, error } = setup();
    await workSetup.read("Rain");
    memory.handle("get_preamble", () => {
      throw "Rain is in the trash.";
    });
    await workSetup.refresh();
    expect(error).not.toHaveBeenCalled();
    expect(reader.setParagraphs.mock.calls).toEqual([["Rain", true]]);
  });
});

/** The views last shown, for which Work, sorted; and whether another Work had come to the front. */
const lastViews = (views: { show: Mock }) => {
  const [work, shown, now] = views.show.mock.lastCall!;
  return { work, views: [...shown].sort(), now };
};

describe("the Mod views of the Work in front", () => {
  it("bringing a Work to the front shows the views its Mods make available, and another Work's shows that Work's", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: ["chapters", "counts", "spellcheck"], Snow: ["prose"] };
    const { workSetup, views } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    workSetup.front("Rain");
    expect(lastViews(views)).toEqual({ work: "Rain", views: ["chapterList", "countLine", "marksPanel"], now: true });
    workSetup.front("Snow");
    expect(lastViews(views)).toEqual({ work: "Snow", views: ["marksPanel", "prosePanel"], now: true });
    workSetup.front(null); // no Work in front
    expect(lastViews(views)).toEqual({ work: null, views: [], now: true });
    expect(views.show).toHaveBeenCalledTimes(3);
  });

  it("each view shows and hides with its Mod, switched in the Mods dialog or on another Device", async () => {
    rain();
    memory.vault.texts.Snow = "It snowed.";
    memory.vault.mods = { Rain: [], Snow: [] };
    const { workSetup, views } = setup();
    await workSetup.open("Rain");
    await workSetup.open("Snow");
    workSetup.front("Rain");
    expect(lastViews(views).views).toEqual([]);

    // The Prose stats make Marks too (its Echoes), so the Marks panel comes with it.
    for (const [mod, shown] of [["chapters", ["chapterList"]], ["counts", ["countLine"]], ["prose", ["marksPanel", "prosePanel"]], ["spellcheck", ["marksPanel"]]] as const) {
      // Switched on in the Mods dialog, which refreshes the open Works.
      await backend.set_mod({ id: "Rain", name: mod, on: true });
      await workSetup.refresh();
      expect(lastViews(views), mod).toEqual({ work: "Rain", views: shown, now: false });
      // Switched off on another Device: the poll's refresh.
      memory.vault.mods.Rain = [];
      await workSetup.refresh();
      expect(lastViews(views), mod).toEqual({ work: "Rain", views: [], now: false });
    }

    // A Work's Mods changing while another is in front shows nothing of it.
    const shown = views.show.mock.calls.length;
    memory.vault.mods.Snow = ["chapters"];
    await workSetup.refresh();
    expect(views.show).toHaveBeenCalledTimes(shown);
  });

  it("a Work brought to the front as its tab opens shows its views once its Mods arrive", async () => {
    rain();
    memory.vault.mods.Rain = ["counts"];
    const { workSetup, views } = setup();
    workSetup.front("Rain"); // the tab row puts it in front before its Mods are fetched
    expect(lastViews(views)).toEqual({ work: "Rain", views: [], now: true });
    await workSetup.open("Rain");
    expect(lastViews(views)).toEqual({ work: "Rain", views: ["countLine"], now: false });
    workSetup.front("Rain"); // still in front: nothing to show again
    await workSetup.refresh(); // nothing changed
    expect(views.show).toHaveBeenCalledTimes(2);
  });

  it("a Mod that declares a view shows it, with nothing more than its entry in the Mods list", async () => {
    const mod: Mod = { id: "storyboard", name: "Storyboard", about: "Lists the Work's scenes on the left.", view: "chapterList" };
    MODS.push(mod);
    try {
      rain();
      memory.vault.mods.Rain = ["storyboard"];
      const { workSetup, views } = setup();
      await workSetup.open("Rain");
      workSetup.front("Rain");
      expect(lastViews(views)).toEqual({ work: "Rain", views: ["chapterList"], now: true });
    } finally {
      MODS.splice(MODS.indexOf(mod), 1);
    }
  });
});
