import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { applyMove, chaptersIn as chaptersWithProse, includedEntries, itemAt, mapThrough, neighbourDest, planMove, wordsWithoutTitles, type IncludedEntry } from "./chapters";
import type { InclusionView } from "./bindings/InclusionView";
import type { NoteShown } from "./bindings/NoteShown";
import { INCLUSION, inclusions, setInclusions } from "./inclusions";
import { paragraphs, proseOf } from "./paragraphview";
import { readProse } from "./prose";
import { readerProse, readerProseOf } from "./readerprose";

/** The Chapters of a text whose Paragraphs end at a blank line. */
const chaptersIn = (text: string, included: IncludedEntry[] = []) => chaptersWithProse(text, readProse(text, "blank"), included);

describe("finding the Chapters", () => {
  const text = "A dedication.\n= One\nThe rain had _stopped_.\n#part[Part Two]\n= Two: *Gulls*\nGulls circled the harbour.\n== Smaller\nStill two.";

  it("lists Chapters and Parts with their words, leaving out what comes before them", () => {
    expect(chaptersIn(text).map(({ kind, title, words }) => [kind, title, words])).toEqual([
      ["chapter", "One", 4],
      ["part", "Part Two", 0],
      ["chapter", "Two: Gulls", 7],
    ]);
  });

  it("counts each Chapter's Words in the whole Work's reading, without its title, so they add up", () => {
    const work = "= One\nThe rain#footnote[It had\nrained.] stopped $x + y$.\n#part[Two]\n= Two: *Gulls*\nGulls `code` circled.\n== Smaller\nStill.";
    const prose = readProse(work, "blank");
    const items = chaptersWithProse(work, prose);
    // The Footnote's Words are its Chapter's; the maths and raw text have none; a subheading's are its Chapter's.
    expect(items.map(({ title, words }) => [title, words])).toEqual([["One", 6], ["Two", 0], ["Two: Gulls", 4]]);
    // With the titles (One; the Part's Two; Two Gulls), the Work's total.
    expect(prose.counts().words).toBe(6 + 0 + 4 + 1 + 1 + 2);
  });

  it("knows which one a position is in", () => {
    const items = chaptersIn(text);
    expect(itemAt(items, 0)).toBe(-1);
    expect(itemAt(items, text.indexOf("rain"))).toBe(0);
    expect(itemAt(items, text.length)).toBe(2);
  });
});

/** Every arrangement worth trying: front matter or not, a Part or not, a final line break or not. */
function texts(): string[] {
  const out: string[] = [];
  for (const front of ["", "Title page.\n"]) {
    for (const part of [false, true]) {
      for (const n of [1, 2, 3]) {
        const chapters = Array.from({ length: n }, (_, i) => `= C${i}\nWords of ${i}.\n`);
        if (part && n > 1) chapters.splice(1, 0, "#part[Two]\n");
        const body = front + chapters.join("");
        out.push(body, body.slice(0, -1)); // with and without the last line break
      }
    }
  }
  return out;
}

const lines = (text: string) => text.split("\n").filter((l) => l !== "").sort();
const order = (text: string) => chaptersIn(text).map((i) => i.title);

describe("moving a Chapter", () => {
  it("puts it where it was dropped, keeps every line whole, and types nothing", () => {
    for (const text of texts()) {
      const items = chaptersIn(text);
      items.forEach((item, a) => {
        if (item.kind !== "chapter") return;
        const dests = [...items.map((i) => i.from), text.length];
        dests.forEach((dest, d) => {
          const moves = planMove(text, item.from, item.to, dest);
          let after = text;
          let heading = item.from;
          for (const m of moves) {
            expect(m.at < m.from || m.at > m.to).toBe(true); // a real Move, never onto itself
            after = applyMove(after, m);
            heading = mapThrough(heading, m);
          }
          const expected = items.map((i) => i.title);
          if (moves.length > 0) {
            expected.splice(a, 1);
            expected.splice(d > a ? d - 1 : d, 0, item.title);
          }
          const what = JSON.stringify({ text, a, dest });
          expect(order(after), what).toEqual(expected);
          expect(lines(after), what).toEqual(lines(text));
          expect(after.endsWith("\n"), what).toBe(text.endsWith("\n"));
          expect(after.startsWith(`= ${item.title}`, heading), what).toBe(true);
          expect(moves.length, what).toBeLessThanOrEqual(2);
          if (d === a || d === a + 1) expect(moves, what).toEqual([]);
        });
      });
    }
  });

  it("goes up or down past one neighbour, a Part included", () => {
    const text = "= A\na\n#part[P]\n= B\nb\n= C\nc";
    const items = chaptersIn(text);
    expect(neighbourDest(items, 0, -1, text.length)).toBeNull();
    expect(neighbourDest(items, 0, 1, text.length)).toBe(items[2].from); // after the Part
    expect(neighbourDest(items, 2, -1, text.length)).toBe(items[1].from); // before the Part
    expect(neighbourDest(items, 3, 1, text.length)).toBeNull();
    expect(neighbourDest(items, 2, 1, text.length)).toBe(text.length);
    expect(neighbourDest(items, 1, 1, text.length)).toBeNull(); // a Part doesn't move
  });
});

describe("Inclusions in the Chapter list", () => {
  it("are entries of their own, with their words and what's written after them", () => {
    const text = "= One\nMine.\n￼\nA note of mine.\n= Two\nEnd.";
    const items = chaptersIn(text, [{ at: 12, title: "The Navidson Record", words: 9 }]);
    expect(items.map(({ title, words, included, from, to }) => [title, words, !!included, from, to])).toEqual([
      ["One", 1, false, 0, 12],
      ["The Navidson Record", 9 + 4, true, 12, 30],
      ["Two", 1, false, 30, text.length],
    ]);
    // An included Work's (or Chapter's) Words, as its entry counts them: without its Chapters' titles.
    const included = "Intro.\n= One\nTwo words.\n== Sub\nMore $x$.";
    expect(wordsWithoutTitles(included, readProse(included, "blank"))).toBe(5); // Intro Two words Sub More
    // A character Rust said nothing about (yet) is just a line.
    expect(chaptersIn(text).map((i) => i.title)).toEqual(["One", "Two"]);
  });
});

describe("Inclusions as a Work's editor counts them for the Chapter list", () => {
  const note = (id: string, at: number, body: string, mine: boolean): NoteShown => ({
    id, owner: mine ? "me" : "truant", ownerLabel: mine ? "Book" : "Truant", mine, at, ranges: [[at - 4, at]], body, quote: "word", notes: [],
  });
  const view = (at: number, over: Partial<InclusionView>): InclusionView => ({
    at, work: "Zampanò", label: "Zampanò", chapter: null, text: "", missing: null, language: "en", paragraphs: "blank", whole: true, starts: 0, comments: [], split: null, styles: [], annotations: [], stamp: 1, ...over,
  });
  const doc = `= Mine\n\nTwo words.\n${INCLUSION}\nAfter it.\n${INCLUSION}\n${INCLUSION}\n`;
  const record = view(19, {
    label: "Zampanò: The Navidson Record", chapter: "The Navidson Record", whole: false,
    text: "= The Navidson Record\n\nIt measured a quarter inch more inside than out.",
    annotations: [note("a", 30, "A note of mine.", true), note("t", 40, "Theirs, three words.", false)],
  });
  const whole = view(31, {
    text: "Before any Chapter.\n\n= Exploration A\n\nThe hallway was not there before.\n\n= The Navidson Record\n\nA quarter inch.",
    annotations: [note("t", 10, "Not counted here.", false)],
  });
  const missing = view(33, { label: "Gone", missing: "Gone is in the trash." });

  function opened(atLine = false): EditorState {
    const state = EditorState.create({ doc, extensions: [paragraphs(atLine), inclusions(), readerProse()] });
    return state.update({ effects: setInclusions.of([record, whole, missing]) }).state;
  }

  /** The Chapter list as it's drawn: the Work's own Chapters and its Inclusions, with their Words. */
  const drawn = (state: EditorState) => chaptersWithProse(state.doc.toString(), proseOf(state), includedEntries(state));

  it("are its Inclusions shown, an included Chapter's Words without its title, a whole Work's Chapters under it, and no Annotation", () => {
    for (const atLine of [false, true]) {
      const state = opened(atLine);
      expect(includedEntries(state)).toEqual([
        { at: 19, title: "The Navidson Record", words: 9 },
        {
          at: 31, title: "Zampanò", words: 3 + 6 + 3,
          chapters: [{ title: "Exploration A", words: 6 }, { title: "The Navidson Record", words: 3 }],
        },
      ]);
      expect(drawn(state).map(({ title, words }) => [title, words])).toEqual([["Mine", 2], ["The Navidson Record", 9 + 2], ["Zampanò", 12]]);
    }
  });

  it("are drawn again, in the same version or after the Work's own text changed, without reading an Inclusion again", () => {
    const state = opened();
    const first = includedEntries(state);
    const reading = readerProseOf(state).of(31);
    // Drawn twice in one version: what's counted of the included Work is the very same.
    expect(includedEntries(state)[1].chapters).toBe(first[1].chapters);
    // A word typed in the Work's own text: its Inclusions' readings, and what's counted of them, are kept.
    const typed = state.update({ changes: { from: 8, insert: "Three " } }).state;
    const again = includedEntries(typed);
    expect(readerProseOf(typed).of(37)).toBe(reading);
    expect(again[1].chapters).toBe(first[1].chapters);
    expect(again).toEqual(first.map((e) => ({ ...e, at: e.at + 6 })));
    expect(drawn(typed).map(({ title, words }) => [title, words])).toEqual([["Mine", 3], ["The Navidson Record", 11], ["Zampanò", 12]]);
  });
});
