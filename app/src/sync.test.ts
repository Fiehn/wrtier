import { describe, expect, it, vi } from "vitest";
import { EditorState, Text, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { memory } from "./backend/memory";
import { handlers } from "./backend/memory/handlers";
import type { Op } from "./bindings/Op";
import { difference, WorkSync } from "./sync";
import { INCLUSION } from "./inclusions";

/** Something that holds a call until it's let go. */
function gate() {
  let open!: () => void;
  const shut = new Promise<void>((resolve) => (open = resolve));
  return { shut, open };
}

/**
 * The Work "Rain" in the in-memory Vault, its `edit` and `work_text` answered as Rust would
 * (the in-memory Vault's own handlers), but held by a gate, or failing, when a test says so.
 */
function inMemory(start: string) {
  memory.vault.texts.Rain = start;
  const control = {
    /** The next batch fails before doing anything. */
    failNext: null as string | null,
    /** Holds the next batch (or `work_text`) until opened. */
    holdEdit: null as Promise<void> | null,
    holdText: null as Promise<void> | null,
    workTextFails: null as string | null,
    get text() {
      return memory.vault.texts.Rain;
    },
    /** Every batch sent, failed ones too. */
    get batches() {
      return memory.calls("edit").map((call) => call.ops);
    },
    /** The ops of one kind sent, in every batch. */
    ops<K extends Op["op"]>(kind: K) {
      return control.batches.flat().filter((op): op is Extract<Op, { op: K }> => op.op === kind);
    },
  };
  memory.handle("edit", async (args, vault) => {
    const hold = control.holdEdit;
    control.holdEdit = null;
    await hold;
    if (control.failNext) {
      const message = control.failNext;
      control.failNext = null;
      throw message;
    }
    const state = await handlers.edit!(args, vault);
    // Rust finds a locate's characters by their IDs: here they're always the first three.
    return args.ops.some((op) => op.op === "locate") ? { ...state, located: [0, 3] as [number, number] } : state;
  });
  memory.handle("work_text", async (args, vault) => {
    const hold = control.holdText;
    control.holdText = null;
    await hold;
    if (control.workTextFails) throw control.workTextFails;
    return handlers.work_text!(args, vault);
  });
  return control;
}

/** A WorkSync on a stand-in for the editor: a real EditorState, with every transaction tracked. */
function editor(doc: string) {
  const events = { state: vi.fn(), burstClosed: vi.fn(), highlights: vi.fn(), tints: vi.fn(), grew: vi.fn(), preambleChanged: vi.fn(), error: vi.fn() };
  const view = {
    state: EditorState.create({ doc }),
    dispatch(spec: TransactionSpec) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      sync.track(tr);
    },
  };
  const sync = new WorkSync("Rain", view as unknown as EditorView, events);
  const type = (at: number, text: string) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  const text = () => view.state.doc.toString();
  return { view, sync, events, type, text };
}

describe("WorkSync", () => {
  it("sends typing in order, and idle() waits until it has all arrived", async () => {
    const rust = inMemory("The rain had stopped.");
    const { sync, type, text } = editor(rust.text);
    const held = gate();
    rust.holdEdit = held.shut;
    type(4, "cold ");
    type(9, "grey ");
    let idle = false;
    const waiting = sync.idle().then(() => (idle = true));
    await Promise.resolve();
    expect(idle).toBe(false);
    held.open();
    await waiting;
    expect(sync.isIdle()).toBe(true);
    expect(rust.text).toBe("The cold grey rain had stopped.");
    expect(text()).toBe(rust.text);
    // The second waited for the first, held, and went in the next batch.
    expect(rust.batches[0]).toEqual([{ op: "type", from: 4, to: 4, text: "cold ", origin: "input" }]);
    expect(rust.batches[1]).toContainEqual({ op: "type", from: 9, to: 9, text: "grey ", origin: "input" });
  });

  it("keeps a Comment, a locate and typing queued behind a batch that fails, fitted to the History's text", async () => {
    const rust = inMemory("The rain had stopped.");
    const { sync, events, type, text } = editor(rust.text);
    const held = gate();
    rust.holdEdit = held.shut;
    rust.failNext = "The disk is full.";
    type(0, "X"); // this batch fails: Rust never has the X
    expect(text()).toBe("XThe rain had stopped.");
    type(22, "!");
    sync.comment({ op: "comment", from: 5, to: 9, sender: "author", body: "Which rain?" }); // "rain"
    const located = sync.locate("a", null);
    held.open();
    await sync.idle();

    expect(events.error).toHaveBeenCalledWith("The disk is full.");
    expect(rust.text).toBe("The rain had stopped.!");
    expect(text()).toBe(rust.text);
    const [comment] = rust.ops("comment");
    expect(rust.text.slice(comment.from, comment.to)).toBe("rain");
    await expect(located).resolves.toEqual([0, 3]);
  });

  it("keeps what's typed while it waits for the History's text", async () => {
    const rust = inMemory("The rain had stopped.");
    const { sync, type, text } = editor(rust.text);
    rust.failNext = "Locked.";
    const held = gate();
    rust.holdText = held.shut;
    type(4, "cold "); // fails
    await vi.waitFor(() => expect(rust.batches).toHaveLength(1));
    await Promise.resolve();
    type(text().length - 1, " at last"); // while the resync waits: "…stopped at last."
    held.open();
    await sync.idle();
    expect(rust.text).toBe("The rain had stopped at last.");
    expect(text()).toBe(rust.text);
  });

  it("keeps the editor's text where it already agreed with the History", async () => {
    const rust = inMemory("The rain had stopped.");
    const { view, sync, type } = editor(rust.text);
    view.dispatch({ selection: { anchor: 12 } });
    await sync.idle();
    rust.failNext = "Locked.";
    type(4, "cold ");
    await sync.idle();
    expect(view.state.doc.toString()).toBe("The rain had stopped.");
    expect(view.state.selection.main.head).toBe(12);
  });

  it("drops an Inclusion record whose character never reached the History, and says so", async () => {
    const rust = inMemory("Part one.");
    const { sync, events, type, text } = editor(rust.text);
    const held = gate();
    rust.holdEdit = held.shut;
    rust.failNext = "The disk is full.";
    type(9, INCLUSION);
    sync.include(9, "Chapter 1", null);
    type(0, "#");
    held.open();
    await sync.idle();
    expect(rust.ops("include")).toHaveLength(0);
    expect(events.error).toHaveBeenCalledWith(expect.stringMatching(/Inclusion/));
    expect(rust.text).toBe("#Part one.");
    expect(text()).toBe(rust.text);
  });

  it("answers what's waiting and says what was lost when the History's text can't be had", async () => {
    const rust = inMemory("The rain had stopped.");
    const { sync, events, type } = editor(rust.text);
    const held = gate();
    rust.holdEdit = held.shut;
    rust.failNext = "The Work was closed.";
    rust.workTextFails = "No such Work.";
    type(0, "X");
    type(1, "Y");
    sync.comment({ op: "reply", comment: "c1", sender: "author", body: "Yes." });
    const located = sync.locate("a", null);
    const stretched = sync.stretch(0, 3);
    held.open();
    await expect(located).resolves.toBeNull();
    await expect(stretched).resolves.toBeNull();
    await sync.idle();
    expect(events.error).toHaveBeenLastCalledWith("No such Work. (an edit and a change to Comments couldn't be kept.)");
  });

  it("keeps History actions queued behind a failing batch", async () => {
    const rust = inMemory("abc");
    const { sync, type } = editor(rust.text);
    const held = gate();
    rust.holdEdit = held.shut;
    rust.failNext = "Locked.";
    type(3, "d");
    sync.history({ op: "revert", changes: ["c1"], dependents: false });
    held.open();
    await sync.idle();
    expect(rust.ops("revert")).toHaveLength(1);
  });
});

describe("difference", () => {
  const apply = (from: string, to: string) => difference(Text.of(from.split("\n")), to).apply(Text.of(from.split("\n"))).toString();

  it("replaces only what lies between the common start and end", () => {
    const change = difference(Text.of(["The cold rain had stopped."]), "The rain had stopped.");
    const parts: [number, number, string][] = [];
    change.iterChanges((from, to, _a, _b, inserted) => parts.push([from, to, inserted.toString()]));
    expect(parts).toEqual([[4, 9, ""]]);
    expect(apply("abc\ndef", "abX\ndef")).toBe("abX\ndef");
    expect(apply("same", "same")).toBe("same");
    expect(apply("", "new")).toBe("new");
    expect(apply("aaa", "aa")).toBe("aa");
  });

  it("never splits a surrogate pair", () => {
    const change = difference(Text.of(["a😀b"]), "a😃b");
    change.iterChanges((from, to, _a, _b, inserted) => {
      expect([from, to, inserted.toString()]).toEqual([1, 3, "😃"]);
    });
  });
});
