// Commands that change a Work, or carry positions in its text, reach Rust after every edit
// already made in it (backend/table.ts, `afterEdits`): the backend holds them until the Work's
// queue of edits has drained. WorkSync's own commands, and reads for showing something, never wait.

import { describe, expect, it, vi } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { backend, setWorkOrdering } from "./backend";
import { memory } from "./backend/memory";
import { handlers } from "./backend/memory/handlers";
import { afterEdits, type Command } from "./backend/table";
import type { Preamble } from "./bindings/Preamble";
import { WorkSync } from "./sync";

/** Something that holds a call until it's let go. */
function gate() {
  let open!: () => void;
  const shut = new Promise<void>((resolve) => (open = resolve));
  return { shut, open };
}

/** A wait that never ends: a command that waited for it would never be sent. */
const never = () => new Promise<void>(() => {});

/**
 * The open Work "Rain", its editor tracked by a WorkSync, and the in-memory Vault's `edit` (held
 * by a gate when a test says so). The backend waits for this Work's queue, as the tabs make it.
 */
function rain(start: string) {
  memory.vault.texts.Rain = start;
  memory.vault.open.push("Rain");
  const control = { holdEdit: null as Promise<void> | null, failNext: null as string | null };
  memory.handle("edit", async (args, vault) => {
    const hold = control.holdEdit;
    control.holdEdit = null;
    await hold;
    if (control.failNext) {
      const message = control.failNext;
      control.failNext = null;
      throw message;
    }
    return handlers.edit!(args, vault);
  });
  const events = { state: vi.fn(), burstClosed: vi.fn(), highlights: vi.fn(), tints: vi.fn(), grew: vi.fn(), preambleChanged: vi.fn(), error: vi.fn() };
  const view = {
    state: EditorState.create({ doc: start }),
    dispatch(spec: TransactionSpec) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      sync.track(tr);
    },
  };
  const sync = new WorkSync("Rain", view as unknown as EditorView, events);
  const type = (at: number, text: string) => view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.type" });
  return { sync, type, control, events };
}

/** Waits for whatever is ready to happen next (answers already on their way). */
const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

/** The Rain's text in the Vault each time `name` arrived, and the commands before it. */
function watch<K extends Command>(name: K, answer: (args: never) => unknown) {
  const seen: string[] = [];
  memory.handle(name, ((args: never, vault: typeof memory.vault) => {
    seen.push(vault.texts.Rain);
    return answer(args);
  }) as never);
  return seen;
}

const preamble: Preamble = { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "line", raw: "" };

describe("a command ordered after a Work's edits", () => {
  it.each([
    ["make_milestone", () => backend.make_milestone({ id: "Rain", name: "Draft 2" }), (args: never) => handlers.make_milestone!(args, memory.vault)],
    ["set_preamble", () => backend.set_preamble({ id: "Rain", preamble }), (args: never) => handlers.set_preamble!(args, memory.vault)],
    ["annotate", () => backend.annotate({ id: "Rain", at: 0, from: 0, to: 4, body: "Which rain?" }), () => "an1"],
  ] as const)("%s arrives after typing still on its way, and typing queued behind it", async (name, send, answer) => {
    const { sync, type, control } = rain("The rain had stopped.");
    setWorkOrdering((id) => (id === sync.id ? sync.idle() : Promise.resolve()));
    const seen = watch(name, answer);
    const held = gate();
    control.holdEdit = held.shut;
    type(4, "cold "); // on its way, held
    type(9, "grey "); // queued behind it
    const sent = send();
    await pause();
    expect(seen, "sent before the typing arrived").toEqual([]);
    held.open();
    await sent;
    expect(seen).toEqual(["The cold grey rain had stopped."]);
    // Both batches of typing went first (the History grew, so the highlights were asked for too).
    const before = memory.log.slice(0, memory.log.findIndex((entry) => entry.cmd === name));
    const typed = before.filter((entry) => entry.cmd === "edit" && JSON.stringify(entry.args).includes('"op":"type"'));
    expect(typed).toHaveLength(2);
  });

  it("names a Milestone that includes everything typed before it", async () => {
    const { sync, type, control } = rain("");
    setWorkOrdering((id) => (id === sync.id ? sync.idle() : Promise.resolve()));
    const seen = watch("make_milestone", (args) => handlers.make_milestone!(args, memory.vault));
    const held = gate();
    control.holdEdit = held.shut;
    type(0, "It rained.");
    type(10, " Then it stopped.");
    const named = backend.make_milestone({ id: "Rain", name: "Draft 1" });
    held.open();
    await named;
    expect(seen).toEqual(["It rained. Then it stopped."]);
    expect(memory.vault.milestones.Rain.map((m) => m.name)).toEqual(["Draft 1"]);
  });

  it("waits for every Work it names", async () => {
    const asked: string[] = [];
    setWorkOrdering(async (id) => void asked.push(id));
    await backend.check_inclusion({ id: "Collection", work: "Rain" });
    expect(asked).toEqual(["Collection", "Rain"]);
  });

  it("goes at once when nothing says how to wait (as in other tests)", async () => {
    rain("The rain had stopped.");
    const sent = backend.make_milestone({ id: "Rain", name: "Draft 1" });
    expect(memory.log.map((entry) => entry.cmd)).toEqual(["make_milestone"]);
    await sent;
  });
});

describe("what never waits for a Work's edits", () => {
  it("WorkSync's own edit and work_text: the edits are how they get there", async () => {
    const { sync, type, control, events } = rain("The rain had stopped.");
    const wait = vi.fn(never);
    setWorkOrdering(wait);
    type(4, "cold ");
    await sync.idle(); // would never resolve if `edit` waited
    expect(memory.vault.texts.Rain).toBe("The cold rain had stopped.");
    // A batch that fails makes the editor take the History's text (work_text).
    control.failNext = "Locked.";
    type(0, "X");
    await sync.idle();
    expect(events.error).toHaveBeenCalledWith("Locked.");
    expect(memory.calls("work_text")).toHaveLength(1);
    expect(wait).not.toHaveBeenCalled();
    expect(Object.keys(afterEdits)).not.toContain("edit");
    expect(Object.keys(afterEdits)).not.toContain("work_text");
  });

  it("a read for showing something, such as the Milestones or the History", async () => {
    rain("The rain had stopped.");
    const wait = vi.fn(never);
    setWorkOrdering(wait);
    await expect(backend.get_milestones({ id: "Rain" })).resolves.toEqual([]);
    await backend.get_history({ id: "Rain", limit: 10, filtered: false });
    expect(wait).not.toHaveBeenCalled();
  });
});
