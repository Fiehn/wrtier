import { describe, expect, it } from "vitest";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { gapLinesOf, paragraphs, proseOf } from "./paragraphview";
import { readProse } from "./prose";

/** The blank lines the core (prose.ts) finds Gaps in, reading all of the text afresh. */
function freshGapLines(doc: Text): number[] {
  const out: number[] = [];
  let before: number | null = null;
  for (const p of readProse(doc.toString(), "line").passages()) {
    if (p.kind === "note") continue;
    if (p.gapBefore && before !== null) {
      for (let n = doc.lineAt(before).number + 1; n < doc.lineAt(p.from).number; n++) out.push(n);
    }
    before = p.to;
  }
  return out;
}

describe("the editor's Gap marks", () => {
  it("are the blank lines that are Gaps", () => {
    const state = EditorState.create({ doc: "= Rain\n\nOne.\n\nTwo.\n\n\nThree.\n#scene-break()\n\nFour.", extensions: paragraphs(true) });
    expect(gapLinesOf(state)).toEqual([4, 6, 7]);
  });

  // The texts are ones where the editor's bracket counter and the parser agree; a `[` in a comment
  // or raw text is where they don't (a Gap there is the core's, not the editor's marks').
  it("stay right edit after edit, though only the lines an edit touches are read again", () => {
    let state = EditorState.create({ doc: "One.\n\nTwo.\n\nThree.\n\nFour.", extensions: paragraphs(true) });
    const edits: { from: number; to?: number; insert: string }[] = [
      { from: 0, insert: "#epigraph[\n" },             // every blank line after it is in brackets now
      { from: 0, to: 11, insert: "" },                 // and not any more
      { from: 5, insert: "#footnote[A note,\n\nwith a blank line] " }, // a Gap-less blank line in a Footnote
      { from: 0, insert: "\\[escaped\n" },             // an escaped bracket counts for nothing
      { from: 3, to: 4, insert: "]" },                  // a stray closing bracket
    ];
    for (const edit of edits) {
      state = state.update({ changes: edit }).state;
      expect(gapLinesOf(state), state.doc.toString()).toEqual(freshGapLines(state.doc));
    }
  });
});

describe("the Work's text as it reads, for the Mods", () => {
  it("is one Prose for every Mod asking in one version of the text", () => {
    const state = EditorState.create({ doc: "One.\n\nTwo.", extensions: paragraphs(false) });
    expect(proseOf(state)).toBe(proseOf(state));
    // A transaction that changes neither the text nor the Paragraph setting keeps it.
    const moved = state.update({ selection: { anchor: 2 } }).state;
    expect(proseOf(moved)).toBe(proseOf(state));
  });

  it("is read again when the Paragraph setting changes", () => {
    const setting = new Compartment();
    const state = EditorState.create({ doc: "One.\nTwo.", extensions: setting.of(paragraphs(false)) });
    const before = proseOf(state);
    expect(before.passages().map((p) => p.key)).toEqual(["One.\nTwo."]);
    const after = proseOf(state.update({ effects: setting.reconfigure(paragraphs(true)) }).state);
    expect(after).not.toBe(before);
    expect(after.passages().map((p) => p.key)).toEqual(["One.", "Two."]);
  });

  it("reads again only the Paragraph an edit touched", () => {
    const state = EditorState.create({ doc: "One here.\n\nTwo here.#footnote[A note.]\n\nThree here.", extensions: paragraphs(false) });
    const before = proseOf(state).passages();
    const reads = before.map((p) => p.read());
    const edited = state.update({ changes: { from: 0, to: 3, insert: "First" } }).state;
    const after = proseOf(edited).passages();
    expect(after.map((p) => p.key)).toEqual(["First here.", "Two here.#footnote[A note.]", "A note.", "Three here."]);
    expect(after[0].read()).not.toBe(reads[0]);
    for (let i = 1; i < after.length; i++) expect(after[i].read(), after[i].key).toBe(reads[i]);
    // Their Words are where the passages are now.
    expect(after[3].words().map((w) => edited.doc.sliceString(w.from, w.to))).toEqual(["Three", "here"]);
  });
});
