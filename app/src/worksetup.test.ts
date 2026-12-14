import { describe, expect, it, vi } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { backend } from "./backend";
import { memory } from "./backend/memory";
import type { LibraryItem } from "./bindings/LibraryItem";
import type { Preamble } from "./bindings/Preamble";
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

/** A WorkSetup whose editors note what they're told, and whose errors are noted too. */
function setup() {
  const editors = { setParagraphs: vi.fn(), setElements: vi.fn() };
  const error = vi.fn();
  const workSetup = new WorkSetup({ editors, library, error });
  return { workSetup, editors, error };
}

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
  };
  const type = (at: number, text: string) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  /** The Paragraphs the editor's text reads as, for the Mods and the counts. */
  const paragraphs = () => proseOf(view.state).passages().map((p) => view.state.sliceDoc(p.from, p.to));
  return { view, sync, editors, type, paragraphs };
}

/** Lets every answer the in-memory backend has started arrive. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("WorkSetup", () => {
  it("opening a Work fetches its Preamble and pushes its setup to its editor once", async () => {
    rain({ paragraphs: "line", elements: ["letter"], language: "da" });
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    expect(editors.setParagraphs.mock.calls).toEqual([["Rain", true]]);
    expect(editors.setElements.mock.calls).toEqual([["Rain", [
      { name: "part", title: "Part", shownAs: "heading", inWork: true },
      { name: "letter", title: "Letter", shownAs: "block", inWork: true },
    ]]]);
    expect(workSetup.of("Rain")).toEqual({
      atEveryLine: true,
      elements: editors.setElements.mock.calls[0][1],
      language: "da",
    });
    expect(workSetup.of("Snow")).toBeNull();
  });

  it("a refresh that finds nothing changed pushes nothing", async () => {
    rain({ paragraphs: "line" });
    const { workSetup, editors } = setup();
    await workSetup.open("Rain");
    await workSetup.refresh("Rain");
    await workSetup.refresh();
    expect(memory.calls("get_preamble")).toHaveLength(3);
    expect(editors.setParagraphs).toHaveBeenCalledTimes(1);
    expect(editors.setElements).toHaveBeenCalledTimes(1);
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
    const editors = { setParagraphs: vi.fn(), setElements: vi.fn() };
    const workSetup = new WorkSetup({ editors, library: { items, builtIn: ["part"] }, error: vi.fn() });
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

describe("a Preamble changed by any route reaches the open Work's editor", () => {
  it("a WorkState whose Preamble count went up re-fetches and reconfigures the Paragraph setting and Story elements", async () => {
    rain();
    let workSetup!: WorkSetup;
    const editor = editorOf("Rain", () => workSetup);
    workSetup = new WorkSetup({ editors: editor.editors, library, error: vi.fn() });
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

  it("a Revert of the Preamble dialog's Change takes the Paragraph setting back, and the editor reads its prose by it at once", async () => {
    rain();
    let workSetup!: WorkSetup;
    const editor = editorOf("Rain", () => workSetup);
    workSetup = new WorkSetup({ editors: editor.editors, library, error: vi.fn() });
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
