import { describe, expect, it } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { INCLUSION, inclusions, inclusionsOf, placeInclusion, rawLine, readerAt, readerOf, setInclusions } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";

const doc = (s: string) => Text.of(s.split("\n"));

const rain = (at: number): InclusionView => ({
  at, work: "Rain", label: "Rain", chapter: null, text: "The rain had stopped.", missing: null, language: "da", paragraphs: "blank", whole: true, starts: 0, comments: [], split: null, styles: [], annotations: [], stamp: 1,
});

function withInclusion(text: string, views: InclusionView[]) {
  const state = EditorState.create({ doc: text, extensions: [inclusions()] });
  return state.update({ effects: setInclusions.of(views) }).state;
}

describe("Inclusions in the editor", () => {
  it("go on a line of their own", () => {
    // An empty line: right there.
    expect(placeInclusion(doc("One.\n\nTwo."), 5)).toEqual({ from: 5, insert: INCLUSION, at: 5 });
    // The start of a line: before it, pushing the line down.
    expect(placeInclusion(doc("One.\nTwo."), 5)).toEqual({ from: 5, insert: INCLUSION + "\n", at: 5 });
    // Inside a line: after it.
    expect(placeInclusion(doc("One.\nTwo."), 2)).toEqual({ from: 4, insert: "\n" + INCLUSION, at: 5 });
  });

  it("read as a reader sees them, and map a place in the editor to that text: an Inclusion's character to its text", () => {
    const state = withInclusion(`My words.\n${INCLUSION}\nMore.`, [rain(10)]);
    const reader = readerOf(state);
    expect(reader.text).toBe("My words.\nThe rain had stopped.\nMore.");
    const at = (pos: number) => readerAt(reader, pos);
    expect([at(0), at(9), at(10), at(11), at(12), at(state.doc.length)]).toEqual([0, 9, 10, 31, 32, reader.text.length]);
    // The Inclusion's character selected: all of its text.
    expect(reader.text.slice(at(10), at(11))).toBe("The rain had stopped.");
    // A character shown as nothing (not known yet) is left out.
    const unknown = readerOf(withInclusion(`A${INCLUSION}B`, []));
    expect(unknown.text).toBe("AB");
    expect([0, 1, 2, 3].map((pos) => readerAt(unknown, pos))).toEqual([0, 1, 1, 2]);
  });

  it("follow typing elsewhere and go when their character is deleted", () => {
    let state = withInclusion(`A\n${INCLUSION}\nB`, [rain(2)]);
    state = state.update({ changes: { from: 0, insert: "Before. " } }).state;
    expect(inclusionsOf(state).map((v) => v.at)).toEqual([10]);
    state = state.update({ changes: { from: 10, to: 11 } }).state;
    expect(inclusionsOf(state)).toEqual([]);
  });

  it("go when their character is deleted, the one right after it staying as it was", () => {
    const sun = { ...rain(3), work: "Sun", label: "Sun", text: "It was sunny.", stamp: 2 };
    let state = withInclusion(`A\n${INCLUSION}${INCLUSION}\nB`, [rain(2), sun]);
    state = state.update({ changes: { from: 2, to: 3 } }).state;
    expect(inclusionsOf(state)).toEqual([{ ...sun, at: 2 }]);
  });

  it("ignore what Rust said about a place that isn't an Inclusion any more", () => {
    const state = withInclusion("No inclusion here.", [rain(3)]);
    expect(inclusionsOf(state)).toEqual([]);
  });
});

describe("an Inclusion in the Raw view", () => {
  it("is one line naming what it includes, its Chapter and its own Styles", () => {
    expect(rawLine({ ...rain(0), work: "Short stories/Rain" })).toBe('#inclusion("Rain")');
    expect(rawLine({ ...rain(0), label: "Rain: The \"Long\" Night", chapter: 'The "Long" Night', whole: false }))
      .toBe('#inclusion("Rain", chapter: "The \\"Long\\" Night")');
    expect(rawLine({ ...rain(0), styles: ["Courier voice"] })).toBe('#inclusion("Rain", styles: ("Courier voice",))');
    expect(rawLine({ ...rain(0), styles: ["A", "B"] })).toBe('#inclusion("Rain", styles: ("A", "B"))');
  });

  it("says why when it can't be shown", () => {
    expect(rawLine({ ...rain(0), missing: "Rain is in the trash." })).toBe('#inclusion("Rain") // Rain is in the trash.');
    expect(rawLine({ ...rain(0), work: null, label: "An Inclusion", missing: "Not in this Vault (yet)." }))
      .toBe('#inclusion("An Inclusion") // Not in this Vault (yet).');
  });
});
