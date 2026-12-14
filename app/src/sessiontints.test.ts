import { beforeEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

import { memory } from "./backend/memory";
import { setTints, tintAt, tintLabel, tintsForTests } from "./sessiontints";
import { WorkSync } from "./sync";
import type { Tint } from "./bindings/Tint";
import type { WorkState } from "./bindings/WorkState";

const tint = (rank: number, ranges: [number, number][]): Tint => ({ ranges, rank, device: "Laptop", timeMs: new Date(2026, 10, 9, 14, 2).getTime() });

describe("Colour text by Session in the editor", () => {
  it("says who wrote the text, and when", () => {
    const now = new Date(2026, 10, 9, 18, 0).getTime();
    const label = tintLabel("Laptop", new Date(2026, 10, 9, 14, 2).getTime(), now);
    expect(label).toMatch(/^Laptop · today 14.02$/);
    expect(tintLabel("Phone", new Date(2026, 10, 8, 9, 30).getTime(), now)).toMatch(/^Phone · yesterday /);
  });

  it("tints each Session's text and moves the tints along with the typing", () => {
    let s = EditorState.create({ doc: "abcdef", extensions: [tintsForTests] })
      .update({ effects: setTints.of([tint(0, [[3, 6]]), tint(1, [[0, 3]])]) }).state;
    s = s.update({ changes: { from: 0, insert: "XY" } }).state; // "XYabcdef"
    expect(tintAt(s as unknown as EditorView["state"], 2)).toMatch(/^Laptop · /); // "a"
    expect(tintAt(s as unknown as EditorView["state"], 0)).toBeNull(); // typed since: untinted until Rust's next answer
    const classes: string[] = [];
    s.field(tintsForTests).between(0, s.doc.length, (_from, _to, value) => {
      classes.push(value.spec.class as string);
    });
    expect(classes).toEqual(["cm-tint cm-tint-1", "cm-tint cm-tint-0"]);
    s = s.update({ effects: setTints.of([]) }).state; // switched off
    expect(s.field(tintsForTests).size).toBe(0);
  });
});

describe("asking Rust for the tints", () => {
  /** What each batch sent to Rust asked for. */
  const batches = () => memory.calls("edit").map((call) => call.ops.map((o) => o.op));
  let history: number;

  const state = (tints: Tint[] | null = null): WorkState => ({
    len: 6, patches: [], burst: null, saveError: null, textFileProblem: null, recoveryProblem: null, outside: 0,
    tookIn: null, syncProblem: null, moved: null, styleNotice: null, changes: history, notices: 0, preambleChanges: 0, highlights: null, tints, dismissed: null,
  });

  beforeEach(() => {
    history = 5;
    memory.handle("edit", ({ ops }) => state(ops.some((o) => o.op === "tints") ? [tint(0, [[0, 6]])] : null));
  });

  it("never asks while the switch is off, and asks whenever the History grows while it's on", async () => {
    const view = { state: EditorState.create({ doc: "abcdef" }), dispatch: () => {} } as unknown as EditorView;
    const got: Tint[][] = [];
    const sync = new WorkSync("Rain", view, { state: () => {}, burstClosed: () => {}, highlights: () => {}, tints: (t) => got.push(t), grew: () => {}, preambleChanged: () => {}, error: (m) => { throw new Error(m); } });

    sync.status(state()); // the History grew: the highlights are asked for, the tints aren't
    await sync.idle();
    expect(batches()).toEqual([["highlights"]]);

    sync.setTinting(true);
    await sync.idle();
    expect(batches()[1]).toEqual(["tints"]);
    expect(got).toEqual([[tint(0, [[0, 6]])]]);

    history = 6;
    sync.status(state());
    await sync.idle();
    expect(batches().slice(2).flat()).toEqual(["highlights", "tints"]);

    sync.setTinting(false);
    expect(got[got.length - 1]).toEqual([]); // cleared
    const before = batches().length;
    history = 7;
    sync.status(state());
    await sync.idle();
    expect(batches().slice(before).flat()).toEqual(["highlights"]);
  });

  it("are asked for only while the editor shows Marks, and a dismissal goes in order with the typing", async () => {
    const view = { state: EditorState.create({ doc: "abcdef" }), dispatch: () => {} } as unknown as EditorView;
    const got: unknown[] = [];
    const sync = new WorkSync("Rain", view, { state: () => {}, burstClosed: () => {}, highlights: () => {}, tints: () => {}, dismissed: (d) => got.push(d), grew: () => {}, preambleChanged: () => {}, error: (m) => { throw new Error(m); } });
    await sync.idle();
    expect(batches().flat()).not.toContain("dismissed");
    sync.setMarking(true);
    await sync.idle();
    expect(batches().flat()).toContain("dismissed");
    sync.dismiss(1, 3, "dialogue/comma-before-tag");
    await sync.idle();
    expect(batches()[batches().length - 1]).toEqual(["dismiss", "dismissed"]);
  });
});