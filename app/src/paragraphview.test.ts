import { describe, expect, it } from "vitest";
import { Compartment, EditorState, type Text } from "@codemirror/state";
import { linesReadIn, marksOf, paragraphs, proseOf } from "./paragraphview";
import { blocksOf } from "./paragraphs";
import { annotate, cases, END, GAP } from "./paragraphcases";
import { novel } from "./novel";
import { readProse } from "./prose";
import { INCLUSION, inclusions, readerAt, setInclusions } from "./inclusions";
import { readerProse, readerProseOf } from "./readerprose";
import type { InclusionView } from "./bindings/InclusionView";
import type { NoteShown } from "./bindings/NoteShown";

/** The editor's marks over all of `text`, written as the case file writes them: a Paragraph end's on its line ending, a Gap's if the blank lines after it are marked as one. */
function marksAsCases(text: string): string {
  const state = EditorState.create({ doc: text, extensions: paragraphs(true) });
  const { ends, gaps } = marksOf(state);
  return annotate(text, ends.map((n) => [state.doc.line(n).to, gaps.includes(n + 1) ? GAP : END] as const));
}

/** The blank lines the case file marks as Gaps: those after each `§` line ending. */
function gapLinesIn(annotated: string): number[] {
  const lines = annotated.split("\n");
  const out: number[] = [];
  lines.forEach((line, i) => {
    if (!line.endsWith(GAP)) return;
    for (let n = i + 1; n < lines.length && lines[n].trim() === ""; n++) out.push(n + 1);
  });
  return out;
}

describe("the editor's marks run the case file", () => {
  for (const { title, sections } of cases()) {
    const section = sections.find((s) => s.paragraphs === "line");
    if (!section) continue;
    it(title, () => {
      const name = `=== ${title}\n--- line`;
      expect(marksAsCases(section.text), `${name}: the Paragraph-end marks`).toBe(section.annotated);
      const state = EditorState.create({ doc: section.text, extensions: paragraphs(true) });
      expect(marksOf(state).gaps, `${name}: the Gap marks`).toEqual(gapLinesIn(section.annotated));
    });
  }
});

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

/** The lines whose line ending the core (paragraphs.ts) finds ends a Paragraph, reading all of the text afresh. */
const freshEndLines = (doc: Text) => blocksOf(doc.toString(), "line").ends.map((e) => doc.lineAt(e.at).number);

/** `state`'s marks are what reading all of its text afresh gives, in the editor and in the core. */
function expectFresh(state: EditorState) {
  const name = JSON.stringify(state.doc.toString());
  const marks = marksOf(state);
  expect(marks, name).toEqual(marksOf(EditorState.create({ doc: state.doc, extensions: paragraphs(true) })));
  expect(marks.gaps, `${name}: the Gaps`).toEqual(freshGapLines(state.doc));
  expect(marks.ends, `${name}: the Paragraph ends`).toEqual(freshEndLines(state.doc));
}

describe("the editor's Gap marks", () => {
  it("are the blank lines that are Gaps", () => {
    const state = EditorState.create({ doc: "= Rain\n\nOne.\n\nTwo.\n\n\nThree.\n#scene-break()\n\nFour.", extensions: paragraphs(true) });
    expect(marksOf(state).gaps).toEqual([4, 6, 7]);
  });

  it("aren't hidden by a [ in a comment, raw text, a string or a raw block", () => {
    for (const before of ["// see [", "One /* [ */ two.", "One `[` two.", 'One #"[" two.', "```\n[\n```", '#let s = "[\n"', "$ [ $"]) {
      const state = EditorState.create({ doc: `${before}\nOne.\n\nTwo.`, extensions: paragraphs(true) });
      expect(marksOf(state).gaps, before).toEqual([state.doc.lines - 1]);
    }
  });

  it("stay right edit after edit, though only the lines an edit touches are read again", () => {
    let state = EditorState.create({ doc: "One.\n\nTwo.\n\nThree.\n\nFour.", extensions: paragraphs(true) });
    const edits: { from: number; to?: number; insert: string }[] = [
      { from: 0, insert: "#epigraph[\n" },             // every blank line after it is in brackets now
      { from: 0, to: 11, insert: "" },                 // and not any more
      { from: 5, insert: "#footnote[A note,\n\nwith a blank line] " }, // a Gap-less blank line in a Footnote
      { from: 0, insert: "\\[escaped\n" },             // an escaped bracket counts for nothing
      { from: 3, to: 4, insert: "]" },                  // a stray closing bracket
      { from: 0, insert: "// see [\n" },               // a bracket in a comment counts for nothing
      { from: 0, insert: "`[` " },                      // nor one in raw text
      { from: 0, insert: "```\n" },                    // a raw block to the end of the text
      { from: 0, to: 4, insert: "" },                   // and not any more
      { from: 0, insert: "/* [\n\n" },                 // a block comment to the end of the text
      { from: 0, to: 2, insert: "" },                   // and not any more
      { from: 0, insert: '#let s = "[\n\n' },          // a string to the end of the text
      { from: 9, to: 10, insert: "" },                  // and not any more
      { from: 0, insert: "#set text(\n" },             // code to the end of the text
      { from: 0, insert: "#f(a, [\n" },                // a content block inside code
      { from: 0, insert: "- an item\n  " },            // in a list item
    ];
    for (const edit of edits) {
      state = state.update({ changes: edit }).state;
      expectFresh(state);
    }
  });
});

describe("reading the text again after an edit", () => {
  /** A long text: Paragraphs, with a blank line after every second one. */
  const long = Array.from({ length: 1000 }, (_, i) => (i % 3 === 2 ? "" : `Line ${i + 1} of prose.`));
  const at = (state: EditorState, line: number) => state.doc.line(line).from;

  it("reads only the line an edit inside one Paragraph touched", () => {
    const state = EditorState.create({ doc: long.join("\n"), extensions: paragraphs(true) });
    expect(linesReadIn(state)).toHaveLength(1000);
    const typed = state.update({ changes: { from: at(state, 500) + 4, insert: "x" } }).state;
    expect(linesReadIn(typed)).toEqual([500]);
    const split = typed.update({ changes: { from: at(typed, 500) + 4, insert: "\n" } }).state;
    expect(linesReadIn(split)).toEqual([500, 501]);
    expectFresh(split);
  });

  it("reads a raw block opened as far as it reaches, and no further", () => {
    const lines = long.slice();
    lines[519] = "// ``` closes a raw block opened above";
    const state = EditorState.create({ doc: lines.join("\n"), extensions: paragraphs(true) });
    const opened = state.update({ changes: { from: at(state, 500), insert: "```" } }).state;
    expect(linesReadIn(opened)).toEqual(Array.from({ length: 21 }, (_, i) => 500 + i));
    expect(marksOf(opened).gaps.filter((n) => n > 500 && n < 520)).toEqual([]);
    expectFresh(opened);
  });

  it("gives the marks reading all of the text afresh gives, edit after random edit", () => {
    const snippets = ["[", "]", "#f[", "#footnote[", "#f(", ")", "`", "```", "/*", "*/", "//", '"', '#"', "#let s = ", "#{", "}", ";", "$",
      "@ref[", "\\", "\\\n", "\n", "\n\n", "\n  ", "\n// c\n", "\n- a\n", "\n]\n", "One.", "two ", "- ", "+ ", "1. ", "= ", "  ", "\t"];
    let seed = 1;
    const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
    for (let run = 0; run < 100; run++) {
      let state = EditorState.create({ doc: "One.\n\nTwo.\n\nThree.", extensions: paragraphs(true) });
      for (let step = 0; step < 30; step++) {
        const from = random(state.doc.length + 1);
        const to = random(4) === 0 ? Math.min(from + random(6), state.doc.length) : from;
        state = state.update({ changes: { from, to, insert: to > from && random(2) ? "" : snippets[random(snippets.length)] } }).state;
        expectFresh(state);
      }
    }
  });

  it("reads only the line where a Story element's text opens, though no blank line after it is a Gap any more", () => {
    const state = EditorState.create({ doc: long.join("\n"), extensions: paragraphs(true) });
    const opened = state.update({ changes: { from: at(state, 500), insert: "#epigraph[" } }).state;
    expect(linesReadIn(opened)).toEqual([500]);
    expect(marksOf(opened).gaps.filter((n) => n > 500)).toEqual([]);
    const closed = opened.update({ changes: { from: at(opened, 800), insert: "]" } }).state;
    expect(linesReadIn(closed)).toEqual([800]);
    expect(marksOf(closed).gaps.filter((n) => n > 500 && n < 800)).toEqual([]);
    expect(marksOf(closed).gaps.filter((n) => n > 800)).not.toEqual([]);
    expectFresh(closed);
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

describe("a generated novel", () => {
  // About 130k Words in Chapters, with Gaps and Footnotes (nested too), Paragraphs ending at every
  // line ending, and two Inclusions with Annotations on them: a novella whose Paragraphs end at
  // every line ending too, and a story whose Paragraphs end at blank lines. The timings are only
  // logged, for development: they're never asserted.
  const text = novel({ inclusions: 2 });
  const note = (id: string, body: string, mine: boolean, notes: NoteShown[] = []): NoteShown => ({
    id, owner: mine ? "me" : "editors", ownerLabel: mine ? "Novel" : "Editors", mine, at: 0, ranges: [], body, quote: "", notes,
  });
  /** An included Work of about `words` Words; at blank lines, its Paragraphs end at blank lines. */
  const included = (at: number, work: string, words: number, setting: "line" | "blank", annotations: NoteShown[]): InclusionView => {
    const written = novel({ words, wordsPerChapter: 2_000, seed: at });
    return {
      at, work, label: work, chapter: null, text: setting === "line" ? written : written.replace(/\n+/g, "\n\n"),
      missing: null, language: "en", paragraphs: setting, whole: true, starts: 0, comments: [], split: null, styles: [], annotations, stamp: 1,
    };
  };
  const views = [...text.matchAll(new RegExp(INCLUSION, "g"))].map((m, i) => i === 0
    ? included(m.index, "Novella", 8_000, "line", [note("a", "The novel's own note on it.", true), note("e", "Another Work's note.", false, [note("b", "A note on that note.", true)])])
    : included(m.index, "Story", 3_000, "blank", [note("c", "Theirs, here.", false)]));

  it("reads again, after one typed character, only the passage it touched, and counts as a reading from scratch does", () => {
    const times: string[] = [];
    const timed = <T>(name: string, run: () => T): T => {
      const t = performance.now();
      const out = run();
      times.push(`${name} ${(performance.now() - t).toFixed(1)} ms`);
      return out;
    };
    const opened = timed("the editor opened", () => EditorState.create({ doc: text, extensions: [paragraphs(true), inclusions(), readerProse()] }));
    const state = opened.update({ effects: setInclusions.of(views) }).state;
    expect(views).toHaveLength(2);
    const prose = timed("split into passages", () => proseOf(state));
    const counts = timed("read and counted from scratch", () => prose.counts());
    expect(counts.words).toBeGreaterThan(120_000);
    expect(counts.words).toBeLessThan(140_000);
    expect(counts.footnoteWords).toBeGreaterThan(0);
    expect(prose.passages().some((p) => p.gapBefore)).toBe(true);
    const before = prose.passages();
    const reads = before.map((p) => p.read());

    // Type a character inside the first Word of a Paragraph about halfway through.
    const edited = before.findIndex((p, i) => p.kind === "paragraph" && i > before.length / 2);
    const typed = timed("one character typed", () => state.update({ changes: { from: before[edited].from + 1, insert: "x" } }).state);
    const after = timed("split again", () => proseOf(typed));
    const countsAfter = timed("read and counted after the edit", () => after.counts());

    const passages = after.passages();
    expect(passages).toHaveLength(before.length);
    expect(passages[edited].key).not.toBe(before[edited].key);
    expect(passages[edited].read()).not.toBe(reads[edited]);
    for (let i = 0; i < passages.length; i++) {
      if (i !== edited) expect(passages[i].read(), `passage ${i}`).toBe(reads[i]);
    }

    const scratch = timed("the edited text split afresh, without an editor", () => readProse(typed.doc.toString(), "line"));
    expect(timed("read and counted afresh", () => scratch.counts())).toEqual(countsAfter);
    // A selection around the edit, starting and ending inside a Paragraph.
    const [a, b] = [passages[edited - 3].from + 2, passages[edited + 3].to - 2];
    expect(timed("a selection counted", () => after.counts(a, b))).toEqual(scratch.counts(a, b));
    // The Words, built only now that they're asked for.
    expect(timed("the Words built", () => after.words())).toHaveLength(countsAfter.words);
    console.log(`A generated novel of ${countsAfter.words} Words in ${passages.length} passages: ${times.join("; ")}.`);
  }, 60_000);

  it("as a reader sees it, reads no Inclusion again after one typed character, and counts as a reading of the reader text from scratch does", () => {
    const times: string[] = [];
    const timed = <T>(name: string, run: () => T): T => {
      const t = performance.now();
      const out = run();
      times.push(`${name} ${(performance.now() - t).toFixed(1)} ms`);
      return out;
    };
    const opened = EditorState.create({ doc: text, extensions: [paragraphs(true), inclusions(), readerProse()] });
    const state = opened.update({ effects: setInclusions.of(views) }).state;
    const reader = readerProseOf(state);
    const counts = timed("the Work and its Inclusions read and counted from scratch", () => reader.counts());
    const readings = views.map((v) => reader.of(v.at));
    expect(readings.every((r) => r !== null)).toBe(true);
    expect(counts.words).toBeGreaterThan(130_000);

    // Type a character in the Work's own text, between the two Inclusions.
    const at = text.indexOf("\n", (views[0].at + views[1].at) / 2) + 1;
    const typed = state.update({ changes: { from: at, insert: "x" } }).state;
    const after = readerProseOf(typed);
    const countsAfter = timed("counted after the edit", () => after.counts());
    const includedAfter = timed("the included Words counted after the edit", () => after.included);
    expect(after.of(views[0].at)).toBe(readings[0]);
    expect(after.of(views[1].at + 1)).toBe(readings[1]);

    // The same as a reading of the reader text (each Inclusion written out) from scratch.
    const spliced = timed("the reader text spliced", () => after.reader());
    const scratch = timed("the reader text read afresh", () => readProse(spliced.text, "line"));
    expect(timed("counted afresh", () => scratch.counts())).toEqual(countsAfter);
    expect(includedAfter).toBe(spliced.pieces.filter((p) => p.inclusion && !p.mine).reduce((n, p) => n + scratch.counts(p.from, p.to).words, 0));
    // A selection over the first Inclusion's character, starting and ending inside Paragraphs.
    const [a, b] = [views[0].at - 40, views[0].at + 40];
    expect(timed("a selection over an Inclusion counted", () => after.counts(a, b))).toEqual(scratch.counts(readerAt(spliced, a), readerAt(spliced, b)));
    console.log(`A generated novel as a reader sees it, ${countsAfter.words} Words, ${includedAfter} of them included: ${times.join("; ")}.`);
  }, 60_000);
});
