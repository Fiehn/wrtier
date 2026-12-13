// The word count Mod's figures: the Work's reader text (Inclusions written out) read once, a
// selection counted in that reading.

import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { CountedWork } from "./countline";
import { countsLine } from "./counts";
import type { AnnotationShown } from "./footnotes";
import { INCLUSION, inclusions, readerOf, setInclusions, type InclusionView } from "./inclusions";

const rain = (at: number, text = "The rain had stopped.", annotations: AnnotationShown[] = []): InclusionView => ({
  at, work: "Rain", label: "Rain", text, missing: null, language: "en", whole: true, starts: 0, comments: [], annotations,
});

const note = (id: string, at: number, body: string, mine: boolean): AnnotationShown => ({
  id, owner: mine ? "me" : "truant", ownerLabel: mine ? "Book" : "Truant", mine, at, ranges: [[at - 4, at]], body, quote: "word", notes: [],
});

function counted(doc: string, views: InclusionView[] = []): CountedWork {
  let state = EditorState.create({ doc, extensions: [inclusions()] });
  state = state.update({ effects: setInclusions.of(views) }).state;
  return new CountedWork(readerOf(state));
}

describe("the count line", () => {
  it("counts a Work's Inclusions as if their text were written here, and says how much is included", () => {
    const doc = `My words.\n${INCLUSION}\nMore.`;
    const work = counted(doc, [rain(10)]);
    expect(countsLine(work.all, null, work.included)).toBe("7 words (4 included) · 3 sentences · 35 characters");
    // A selection that doesn't take the Inclusion counts only what it takes; one that does, its text.
    expect(work.selected(0, 9)?.words).toBe(2);
    expect(work.selected(9, 11)?.words).toBe(4);
    expect(work.selected(4, 4)).toBeNull();
  });

  it("counts no Words in maths, raw text, links or a Story element's arguments", () => {
    const work = counted('The sum $x + y$ is `raw code` at https://example.com and #epigraph(from: "Anan Ito")[Rain fell.]');
    expect(work.all.words).toBe(7); // The sum is at and Rain fell
  });

  it("counts a selection starting inside `#footnote[` or `$…$` as that stretch reads in place", () => {
    const doc = "She waited#footnote[A Danish idiom.] for $x + y$ hours.";
    const work = counted(doc);
    expect(work.selected(doc.indexOf("note["), doc.length)).toEqual(work.selected(doc.indexOf("A Danish"), doc.length));
    expect(work.selected(doc.indexOf("note["), doc.length)?.words).toBe(5); // A Danish idiom for hours
    expect(work.selected(doc.indexOf("+ y"), doc.length)).toEqual(work.selected(doc.indexOf(" hours"), doc.length));
    expect(work.selected(doc.indexOf("+ y"), doc.length)?.words).toBe(1);
  });

  it("counts the words in Footnotes, and an Annotation as the Work's own words if it made it, as included if not", () => {
    const doc = `Mine.#footnote[One note.]\n${INCLUSION}`;
    const work = counted(doc, [rain(26, "Their text.", [note("a", 5, "Two words", true), note("t", 11, "Three more words", false)])]);
    expect(work.all.words).toBe(1 + 2 + 2 + 2 + 3);
    expect(work.all.footnoteWords).toBe(2 + 2 + 3);
    expect(work.included).toBe(2 + 3); // "Their text." and the other Work's Annotation
  });
});
