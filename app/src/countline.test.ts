// The word count Mod's figures: the Work as a reader sees it (`readerProseOf`: Inclusions in their
// place), a selection counted in editor positions, an Inclusion whole when its character is in it.

import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { countsLine } from "./counts";
import type { NoteShown } from "./bindings/NoteShown";
import { INCLUSION, inclusions, setInclusions } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";
import { paragraphs } from "./paragraphview";
import { readerProse, readerProseOf, type ReaderProse } from "./readerprose";

const rain = (at: number, text = "The rain had stopped.", annotations: NoteShown[] = []): InclusionView => ({
  at, work: "Rain", label: "Rain", chapter: null, text, missing: null, language: "en", paragraphs: "blank", whole: true, starts: 0, comments: [], split: null, styles: [], annotations, stamp: 1,
});

const note = (id: string, at: number, body: string, mine: boolean): NoteShown => ({
  id, owner: mine ? "me" : "truant", ownerLabel: mine ? "Book" : "Truant", mine, at, ranges: [[at - 4, at]], body, quote: "word", notes: [],
});

function counted(doc: string, views: InclusionView[] = []): ReaderProse {
  let state = EditorState.create({ doc, extensions: [paragraphs(false), inclusions(), readerProse()] });
  state = state.update({ effects: setInclusions.of(views) }).state;
  return readerProseOf(state);
}

describe("the count line", () => {
  it("counts a Work's Inclusions as if their text were written here, and says how much is included", () => {
    const doc = `My words.\n${INCLUSION}\nMore.`;
    const work = counted(doc, [rain(10)]);
    expect(countsLine(work.counts(), null, work.included)).toBe("7 words (4 included) · 3 sentences · 35 characters");
    // A selection that doesn't take the Inclusion's character counts only what it takes; one that does, its text.
    expect(work.counts(0, 9).words).toBe(2);
    expect(work.counts(0, 10).words).toBe(2);
    expect(work.counts(9, 11).words).toBe(4);
    expect(work.counts(10, 11).words).toBe(4);
    expect(work.counts(11, doc.length).words).toBe(1);
  });

  it("counts a selection starting inside `#footnote[` or `$…$` as that stretch reads in place", () => {
    const doc = "She waited#footnote[A Danish idiom.] for $x + y$ hours.";
    const work = counted(doc);
    expect(work.counts(doc.indexOf("note["), doc.length)).toEqual(work.counts(doc.indexOf("A Danish"), doc.length));
    expect(work.counts(doc.indexOf("note["), doc.length).words).toBe(5); // A Danish idiom for hours
    expect(work.counts(doc.indexOf("+ y"), doc.length)).toEqual(work.counts(doc.indexOf(" hours"), doc.length));
    expect(work.counts(doc.indexOf("+ y"), doc.length).words).toBe(1);
  });

  it("counts the words in Footnotes, and an Annotation as the Work's own words if it made it, as included if not", () => {
    const doc = `Mine.#footnote[One note.]\n${INCLUSION}`;
    const work = counted(doc, [rain(26, "Their text.", [note("a", 5, "Two words", true), note("t", 11, "Three more words", false)])]);
    expect(work.counts().words).toBe(1 + 2 + 2 + 2 + 3);
    expect(work.counts().footnoteWords).toBe(2 + 2 + 3);
    expect(work.included).toBe(2 + 3); // "Their text." and the other Work's Annotation
    // Selecting the Inclusion's character selects its text and every Annotation printed on it.
    expect(work.counts(26, 27)).toMatchObject({ words: 2 + 2 + 3, footnoteWords: 2 + 3 });
    expect(work.counts(0, 26)).toMatchObject({ words: 1 + 2, footnoteWords: 2 });
  });

  it("counts nothing for an Inclusion that's missing or not yet known", () => {
    const doc = `Mine.\n${INCLUSION}\nAnd ${INCLUSION}`;
    const gone = { ...rain(6), missing: "It was deleted." };
    for (const work of [counted(doc, [gone]), counted(doc)]) {
      expect(work.counts()).toMatchObject({ words: 2, sentences: 2 });
      expect(work.included).toBe(0);
      expect(work.of(6)).toBeNull();
    }
  });

  it("gives one Inclusion's reading by its character, its own text apart from the Annotations printed on it", () => {
    const doc = `My words.\n${INCLUSION}\nMore.`;
    const work = counted(doc, [rain(10, "The rain had stopped.", [note("a", 8, "Two words", true)])]);
    const rainy = work.of(10);
    expect(rainy?.prose.counts()).toMatchObject({ words: 4 + 2, footnoteWords: 2 });
    expect(rainy?.prose.counts(0, rainy.end).words).toBe(4);
    expect(rainy?.included).toBe(4);
    expect(work.of(0)).toBeNull();
  });
});
