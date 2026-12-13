import { describe, expect, it } from "vitest";
import { EditorState, type Text } from "@codemirror/state";
import { gapLinesOf, paragraphs } from "./paragraphview";
import { gapsOf } from "./paragraphs";

/** The blank lines `gapsOf` finds Gaps in, reading all of the text afresh. */
function freshGapLines(doc: Text): number[] {
  const out: number[] = [];
  for (const g of gapsOf(doc.toString())) {
    for (let n = doc.lineAt(g.at).number + 1; n < doc.lineAt(g.end).number; n++) out.push(n);
    // The Paragraph after it may start on a line that holds only its indent: count that one too if blank.
    const last = doc.lineAt(g.end);
    if (last.text.trim() === "") out.push(last.number);
  }
  return out;
}

describe("the editor's Gap marks", () => {
  it("are the blank lines that are Gaps", () => {
    const state = EditorState.create({ doc: "= Rain\n\nOne.\n\nTwo.\n\n\nThree.\n#scene-break()\n\nFour.", extensions: paragraphs(true) });
    expect(gapLinesOf(state)).toEqual([4, 6, 7]);
  });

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
