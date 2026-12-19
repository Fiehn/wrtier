import { describe, expect, it } from "vitest";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import { type Decoration, EditorView } from "@codemirror/view";
import { countsOf, dismissedRanges, dismiss, markAt, marks, marksOf, setDismissed, setFound, withSuggestions, type Mark } from "./marks";

const mark = (from: number, to: number, level: Mark["level"] = "rule", rule = "comma-before-tag"): Mark =>
  ({ mod: "dialogue", rule, level, from, to, why: "", suggestions: [{ label: "", edits: [{ from, to, insert: "," }] }] });

const start = (doc = '"Hi." she said. "Yes." he said.') =>
  EditorState.create({ doc, extensions: marks({ dismiss: () => {} }) });

/** A view with just what the Marks' actions use: the state and dispatch (no DOM, like the tests' editor). */
const viewOf = (initial: EditorState) => {
  let state = initial;
  const view = {
    get state() { return state; },
    dispatch(spec: TransactionSpec) { state = state.update(spec).state; },
  } as unknown as EditorView;
  return { view, state: () => state };
};

/** What the editor is told to draw: the marked ranges and their classes. */
const decorationsOf = (state: EditorState): { from: number; to: number; cls: string }[] => {
  const out: { from: number; to: number; cls: string }[] = [];
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === "function") continue;
    set.between(0, state.doc.length, (from, to, value) => {
      out.push({ from, to, cls: (value as Decoration).spec.class });
    });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to || a.cls.localeCompare(b.cls));
};

describe("Marks in an editor", () => {
  it("are what the Mods found, in reading order, counted by kind", () => {
    const s = start().update({ effects: setFound.of([mark(20, 21, "query"), mark(3, 4)]) }).state;
    expect(marksOf(s).map((m) => m.from)).toEqual([3, 20]);
    expect(countsOf(s)).toEqual({ mistake: 0, rule: 1, query: 1 });
    expect(markAt(s, 3)?.from).toBe(3);
    expect(markAt(s, 10)).toBeNull();
  });

  it("move with text typed before them, and an edit touching one drops it until the Mods look again", () => {
    let s = start().update({ effects: setFound.of([mark(3, 4), mark(20, 21)]) }).state;
    s = s.update({ changes: { from: 0, insert: "So: " } }).state;
    expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[7, 8], [24, 25]]);
    expect(marksOf(s)[0].suggestions[0].edits[0]).toEqual({ from: 7, to: 8, insert: "," });
    s = s.update({ changes: { from: 7, to: 8, insert: "," } }).state;
    expect(marksOf(s).map((m) => m.from)).toEqual([24]);
  });

  it("drops a Mark an edit touches at its edge or inside, keeping the rest mapped", () => {
    const doc = "The cat and dog sat.";
    const found = () => setFound.of([mark(4, 7), mark(12, 15)]);
    let s = start(doc).update({ effects: found() }).state;
    s = s.update({ changes: { from: 4, insert: "b" } }).state; // at the Mark's edge
    expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[13, 16]]);
    let t = start(doc).update({ effects: found() }).state;
    t = t.update({ changes: { from: 5, to: 6 } }).state; // inside the Mark
    expect(marksOf(t).map((m) => [m.from, m.to])).toEqual([[11, 14]]);
  });

  it("draws the Marks shown, mapping their decorations through edits and dropping a touched one", () => {
    let s = start().update({ effects: setFound.of([mark(3, 4), mark(20, 21)]) }).state;
    expect(decorationsOf(s)).toEqual([
      { from: 3, to: 4, cls: "cm-mark cm-mark-rule" },
      { from: 20, to: 21, cls: "cm-mark cm-mark-rule" },
    ]);
    s = s.update({ changes: { from: 0, insert: "So: " } }).state;
    expect(decorationsOf(s)).toEqual([
      { from: 7, to: 8, cls: "cm-mark cm-mark-rule" },
      { from: 24, to: 25, cls: "cm-mark cm-mark-rule" },
    ]);
    s = s.update({ changes: { from: 7, to: 8, insert: "," } }).state;
    expect(decorationsOf(s)).toEqual([{ from: 24, to: 25, cls: "cm-mark cm-mark-rule" }]);
    s = s.update({ effects: setFound.of([mark(24, 25, "query")]) }).state;
    expect(decorationsOf(s)).toEqual([{ from: 24, to: 25, cls: "cm-mark cm-mark-query" }]);
  });

  it("keeps a Mark dismissed by its key through edits before, inside and after it", () => {
    const doc = "The cat sat.";
    let { view, state } = viewOf(start(doc).update({ effects: setFound.of([mark(4, 7)]) }).state);
    dismiss(view, marksOf(state())[0], false);
    expect(marksOf(state())).toEqual([]);
    // Before it: the dismissal moves with the text.
    view.dispatch({ changes: { from: 0, insert: "So " } });
    view.dispatch({ effects: setFound.of([mark(7, 10)]) });
    expect(marksOf(state())).toEqual([]);
    // Inside it: "cxat" is still dismissed on the same characters.
    view.dispatch({ changes: { from: 8, insert: "x" } });
    expect(marksOf(state())).toEqual([]);
    view.dispatch({ effects: setFound.of([mark(7, 11)]) });
    expect(marksOf(state())).toEqual([]);
    // After it: the Dismissed Mark stays on the same characters.
    view.dispatch({ changes: { from: 12, insert: "!" } });
    view.dispatch({ effects: setFound.of([mark(7, 11)]) });
    expect(marksOf(state())).toEqual([]);
  });

  it("dismisses Marks found anew where a Dismissed Mark moved, and only under its key", () => {
    let s = start("The cat sat.").update({
      effects: [setFound.of([mark(4, 7)]), setDismissed.of([{ key: "dialogue/comma-before-tag", ranges: [[4, 7]], whole: true }])],
    }).state;
    expect(marksOf(s)).toEqual([]);
    // Deleting "The " before them moves the Dismissed Mark, and the found Mark, to "cat" at 0–3.
    s = s.update({ changes: { from: 0, to: 4 } }).state;
    expect(marksOf(s)).toEqual([]);
    s = s.update({ effects: setFound.of([mark(0, 3), mark(0, 3, "query", "speaker-change")]) }).state;
    expect(marksOf(s).map((m) => m.rule)).toEqual(["speaker-change"]);
  });

  it("keeps Dismissed Marks' ranges by key, following edits for Prose stats", () => {
    let s = start("The cat sat.").update({
      effects: setDismissed.of([
        { key: "prose/echo", ranges: [[4, 7]], whole: true },
        { key: "dialogue/comma-before-tag", ranges: [[0, 3]], whole: true },
      ]),
    }).state;
    s = s.update({ changes: { from: 0, insert: "So " } }).state;
    expect(dismissedRanges(s, "prose/echo")).toEqual([[7, 10]]);
    expect(dismissedRanges(s, "dialogue/comma-before-tag")).toEqual([[3, 6]]);
    s = s.update({ changes: { from: 8, insert: "x" } }).state;
    expect(dismissedRanges(s, "prose/echo")).toEqual([[7, 11]]);
  });

  it("keeps a Mark's Suggestions when they arrive, and moves its Suggestion edits with the text", async () => {
    const later: Mark = {
      ...mark(3, 4),
      suggestions: [],
      suggest: async () => [{ label: "comma", edits: [{ from: 3, to: 4, insert: "," }] }],
    };
    const { view, state } = viewOf(start().update({ effects: setFound.of([later]) }).state);
    await withSuggestions(view, later);
    expect(marksOf(state())[0].suggestions).toEqual([{ label: "comma", edits: [{ from: 3, to: 4, insert: "," }] }]);
    expect(marksOf(state())[0].suggest).toBeUndefined();
    view.dispatch({ changes: { from: 0, insert: "So: " } });
    expect(marksOf(state())[0].suggestions).toEqual([{ label: "comma", edits: [{ from: 7, to: 8, insert: "," }] }]);
  });

  it("leave out those dismissed, on the same characters for the same rule", () => {
    let s = start().update({ effects: setFound.of([mark(3, 4), mark(20, 21), mark(3, 4, "query", "speaker-change")]) }).state;
    s = s.update({ effects: setDismissed.of([{ key: "dialogue/comma-before-tag", ranges: [[3, 4]], whole: true }]) }).state;
    expect(marksOf(s).map((m) => `${m.rule}@${m.from}`)).toEqual(["speaker-change@3", "comma-before-tag@20"]);
    // The Mods look again: still dismissed.
    s = s.update({ effects: setFound.of([mark(3, 4), mark(20, 21)]) }).state;
    expect(marksOf(s).map((m) => m.from)).toEqual([20]);
    // Text typed before: the dismissal moves with its characters.
    s = s.update({ changes: { from: 0, insert: "So: " } }).state;
    s = s.update({ effects: setFound.of([mark(7, 8), mark(24, 25)]) }).state;
    expect(marksOf(s).map((m) => m.from)).toEqual([24]);
  });

  describe("dismissed exactly (the Spellchecker's)", () => {
    const spelling = (from: number, to: number, rule = "unknown"): Mark =>
      ({ mod: "spellcheck", rule, level: rule === "name" ? "query" : "mistake", from, to, why: "", suggestions: [], dismissAs: "word", dismissExact: true });
    // "olde" is 4..8, "inn" 9..12.
    const doc = "The olde inn.";
    const dismissed = () => setDismissed.of([{ key: "spellcheck/word", ranges: [[4, 8]], whole: true }]);

    it("stay dismissed on exactly those characters, whichever rule they show as, as text moves them along", () => {
      let s = start(doc).update({ effects: [setFound.of([spelling(4, 8), spelling(9, 12)]), dismissed()] }).state;
      expect(marksOf(s).map((m) => m.from)).toEqual([9]);
      // Only some of the same characters: not this dismissal.
      s = s.update({ effects: setFound.of([spelling(4, 7)]) }).state;
      expect(marksOf(s).map((m) => m.from)).toEqual([4]);
      s = s.update({ effects: setFound.of([spelling(4, 8, "name")]) }).state;
      expect(marksOf(s)).toEqual([]);
      s = s.update({ changes: { from: 0, insert: "So: " } }).state;
      s = s.update({ effects: setFound.of([spelling(8, 12)]) }).state;
      expect(marksOf(s)).toEqual([]);
    });

    it("come back once a letter is typed into the word or deleted from it", () => {
      let s = start(doc).update({ effects: dismissed() }).state;
      s = s.update({ changes: { from: 6, insert: "l" } }).state; // "ollde"
      s = s.update({ effects: setFound.of([spelling(4, 9)]) }).state;
      expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[4, 9]]);
      let t = start(doc).update({ effects: dismissed() }).state;
      t = t.update({ changes: { from: 6, to: 7 } }).state; // "ole"
      t = t.update({ effects: setFound.of([spelling(4, 7)]) }).state;
      expect(marksOf(t).map((m) => [m.from, m.to])).toEqual([[4, 7]]);
    });

    it("come back as a Mark found anew after something is typed inside it", () => {
      let s = start(doc).update({ effects: [setFound.of([spelling(4, 8), spelling(9, 12)]), dismissed()] }).state;
      expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[9, 12]]);
      s = s.update({ changes: { from: 6, insert: "l" } }).state; // "ollde inn."
      expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[10, 13]]);
      s = s.update({ effects: setFound.of([spelling(4, 9), spelling(10, 13)]) }).state;
      expect(marksOf(s).map((m) => [m.from, m.to])).toEqual([[4, 9], [10, 13]]);
    });
  });
});
