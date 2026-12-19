import { describe, expect, it } from "vitest";
import { Compartment, EditorState, StateEffect } from "@codemirror/state";
import { bracketsForTests, decorationsIn, pairsForTests, pairsIn, spansForTests } from "./formatted";
import { parseMarkup, type Span } from "./markup";
import { elementsFacet, type ElementInfo } from "./elements";
import { fromHistory } from "./sync";
import type { FootnoteSpan } from "./footnotes";

const elements: ElementInfo[] = [
  { name: "block-text", title: "Block text", shownAs: "block", inWork: true },
  { name: "epigraph", title: "Epigraph", shownAs: "block", inWork: true },
];

function editor(doc: string) {
  return EditorState.create({ doc, extensions: [elementsFacet.of(elements), ...bracketsForTests] });
}

/** Deletes `from`..`to` as the Author would (Backspace, Delete, or a selection). */
function del(state: EditorState, from: number, to: number, userEvent = "delete.backward") {
  return state.update({ changes: { from, to }, selection: { anchor: from }, userEvent }).state;
}

type Drawn = { from: number; to: number; cls?: string; widget?: any };

/** The decorations made for `visible`, as their ranges. */
function drawn(state: EditorState, visible: { from: number; to: number }[]): Drawn[] {
  const out: Drawn[] = [];
  const decorations = decorationsIn(state, visible).decorations;
  for (let it = decorations.iter(0); it.value; it.next()) {
    const spec = it.value.spec as { class?: string; widget?: any };
    out.push({ from: it.from, to: it.to, cls: spec.class, widget: spec.widget });
  }
  return out;
}

describe("a Story element's brackets in the Formatted view", () => {
  it("can't be deleted on their own", () => {
    let s = editor("#block-text[Dear Anna,]");
    s = del(s, 11, 12); // Backspace at the start of its text
    expect(s.doc.toString()).toBe("#block-text[Dear Anna,]");
    s = del(s, 21, 23, "delete.selection"); // ",]" selected
    expect(s.doc.toString()).toBe("#block-text[Dear Anna]");
  });

  it("go with the command when it's deleted, at once or letter by letter", () => {
    expect(del(editor("A #block-text[Dear Anna] B"), 2, 13, "delete.selection").doc.toString()).toBe("A Dear Anna B");
    let s = editor("#epigraph[Long.]");
    for (let at = 9; at > 0; at--) s = del(s, at - 1, at); // backspacing the command away
    expect(s.doc.toString()).toBe("Long.");
  });

  it("stay while the command is only renamed", () => {
    let s = editor("#epigraph[Long.]");
    s = s.update({ changes: { from: 1, to: 9, insert: "block-text" }, userEvent: "input.type" }).state;
    expect(s.doc.toString()).toBe("#block-text[Long.]");
  });

  it("leave typing over a selection alone, apart from the bracket", () => {
    let s = editor("#epigraph[Long.] After.");
    // ". Aft" and the hidden "]" between them, typed over with "!":
    s = s.update({ changes: { from: 14, to: 20, insert: "!" }, userEvent: "input.type" }).state;
    expect(s.doc.toString()).toBe("#epigraph[Long!]er.");
  });

  it("survive switching to the Raw view and back, again and again", () => {
    const view = new Compartment();
    let s = EditorState.create({ doc: "#epigraph[Long.]", extensions: [elementsFacet.of(elements), view.of(bracketsForTests)] });
    for (let i = 0; i < 3; i++) {
      s = s.update({ effects: view.reconfigure([]) }).state; // the Raw view
      s = s.update({ effects: view.reconfigure(bracketsForTests) }).state; // the Formatted view again
    }
    s = del(s, 9, 10); // and its brackets are still kept
    expect(s.doc.toString()).toBe("#epigraph[Long.]");
  });

  it("never change what comes from the History", () => {
    let s = editor("#epigraph[Long.]");
    s = s.update({ changes: { from: 15, to: 16 }, annotations: fromHistory.of(true) }).state;
    expect(s.doc.toString()).toBe("#epigraph[Long.");
  });

  it("stay hidden and protected while the command is half renamed and then half deleted", () => {
    let s = editor("#epigraph[Long.]");
    // Rename the command: the pair is remembered at its new place.
    s = s.update({ changes: { from: 1, to: 9, insert: "block-text" }, userEvent: "input.type" }).state;
    expect(pairsIn(s)).toEqual([{ hash: 0, open: 11, close: 17 }]);
    // Half delete the command, keeping its `#`: the pair is still remembered.
    s = s.update({ changes: { from: 2, to: 8 }, userEvent: "delete.backward" }).state;
    expect(s.doc.toString()).toBe("#bext[Long.]");
    expect(pairsIn(s)).toEqual([{ hash: 0, open: 5, close: 11 }]);
    // Neither bracket can be deleted on its own, while the command is half gone.
    const held = s.doc.toString();
    s = del(s, 5, 6); // the `[`
    expect(s.doc.toString()).toBe(held);
    s = del(s, 11, 12); // the `]`
    expect(s.doc.toString()).toBe(held);
    expect(pairsIn(s)).toEqual([{ hash: 0, open: 5, close: 11 }]);
  });

  it("go with the command's #, taking both brackets", () => {
    let s = editor("#epigraph[Long.]");
    s = del(s, 0, 1); // the `#`
    expect(s.doc.toString()).toBe("epigraphLong.");
    expect(pairsIn(s)).toEqual([]);
  });

  it("follow a Footnote's brackets through typing before and inside it", () => {
    let s = editor("Word#footnote[Its note.] after");
    expect(pairsIn(s)).toEqual([{ hash: 4, open: 13, close: 23 }]);
    s = s.update({ changes: { from: 0, insert: "So " } }).state;
    expect(pairsIn(s)).toEqual([{ hash: 7, open: 16, close: 26 }]);
    s = s.update({ changes: { from: 20, insert: "x" } }).state; // inside its note text
    expect(pairsIn(s)).toEqual([{ hash: 7, open: 16, close: 27 }]);
  });

  it("leave the pairs as the very same value on a cursor move or an effects-only transaction", () => {
    const effect = StateEffect.define<null>();
    let s = editor("#epigraph[Long.] After.");
    s = s.update({ changes: { from: 0, insert: "A " } }).state; // a text change gives the field its pairs
    const pairs = s.field(pairsForTests);
    expect(pairs).toEqual([{ hash: 2, open: 11, close: 17 }]);
    const read = pairsIn(s);
    expect(read).toEqual(pairs);
    s = s.update({ selection: { anchor: 4 } }).state;
    expect(s.field(pairsForTests)).toBe(pairs);
    expect(pairsIn(s)).toBe(read);
    s = s.update({ effects: effect.of(null) }).state;
    expect(s.field(pairsForTests)).toBe(pairs);
    expect(pairsIn(s)).toBe(read);
  });

  it("recognises a Story element's brackets when the Work gains that element, with the text unchanged", () => {
    const which = new Compartment();
    let s = EditorState.create({
      doc: "#epigraph[Long.]",
      extensions: [which.of(elementsFacet.of([])), ...bracketsForTests],
    });
    expect(pairsIn(s)).toEqual([]); // read with the element unknown: warms the spans' cache
    s = s.update({ effects: which.reconfigure(elementsFacet.of(elements)) }).state;
    expect(pairsIn(s)).toEqual([{ hash: 0, open: 9, close: 15 }]);
  });
});

describe("the Formatted view's spans", () => {
  it("parsing only the edited paragraph always gives what parsing everything gives", () => {
    // A fixed-seed run of random edits: typing markup, deleting, joining and splitting paragraphs.
    const pieces = ["*", "_", "`", "= ", "\n", "\n\n", "#quote[", "]", "--", "word ", "\\", "// note", "😊", "$", "<a>", "@a "];
    let state = EditorState.create({ doc: "= One\nIt was *dark*.\n\n_Two_ -- #quote[three]\n\nfour `raw`", extensions: [spansForTests] });
    let seed = 7;
    const next = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % Math.max(n, 1);
    };
    for (let step = 0; step < 400; step++) {
      const len = state.doc.length;
      const from = next(len + 1);
      const to = Math.min(len, from + (next(3) === 0 ? next(6) : 0));
      const insert = next(4) === 0 ? "" : pieces[next(pieces.length)];
      state = state.update({ changes: { from, to, insert } }).state;
      expect(state.field(spansForTests), `after step ${step}: ${JSON.stringify(state.doc.toString())}`)
        .toEqual(parseMarkup(state.doc.toString()));
    }
  });
});

describe("the Formatted view's decorations", () => {
  it("reveals markup at the cursor and hides it elsewhere, at the start, middle and end of a long Work", () => {
    const filler = "Filler line with plain words.\n".repeat(1500);
    const doc = "= Heading\nStart *bold* words.\n" + filler + "Middle _emph_ words.\n" + filler + "End `raw` words.";
    const all = parseMarkup(doc);
    type Delimited = Extract<Span, { kind: "strong" | "emph" | "raw" }>;
    const spans = (["strong", "emph", "raw"] as const).map((kind) => {
      const found = all.find((s): s is Delimited => s.kind === kind);
      expect(found, kind).toBeDefined();
      return found!;
    });
    const initial = editor(doc);
    for (const span of spans) {
      const line = initial.doc.lineAt(span.from);
      const visible = [{ from: line.from, to: line.to }];
      const delimiters = [span.open, span.close];
      // Away from the markup: its delimiters are hidden.
      let s = editor(doc);
      const away = drawn(s, visible);
      for (const [a, b] of delimiters) {
        expect(away.some((d) => d.from === a && d.to === b && d.cls === undefined && d.widget === undefined),
          `${span.kind}: hidden ${a}..${b}`).toBe(true);
      }
      // At the cursor inside it: its delimiters show as markup.
      s = s.update({ selection: { anchor: Math.floor((span.from + span.to) / 2) } }).state;
      const near = drawn(s, visible);
      for (const [a, b] of delimiters) {
        expect(near.some((d) => d.from === a && d.to === b && d.cls === "cm-tp-delimiter"),
          `${span.kind}: revealed ${a}..${b}`).toBe(true);
        expect(near.some((d) => d.from === a && d.to === b && d.cls === undefined && d.widget === undefined),
          `${span.kind}: not hidden ${a}..${b}`).toBe(false);
      }
    }
  });

  it("draws a Footnote that starts before the visible range and reaches into it", () => {
    const doc = "Before.\n#footnote[First line of the note\nSecond line with *bold* words.]\nAfter.";
    const note = parseMarkup(doc).find((s): s is FootnoteSpan => s.kind === "footnote")!;
    const line = editor(doc).doc.lineAt(doc.indexOf("Second line"));
    const visible = [{ from: line.from, to: line.to }];
    let s = editor(doc);
    const folded = drawn(s, visible);
    expect(folded.some((d) => d.from === note.from && d.to === note.to && d.widget?.folded === true && d.widget?.number === 1)).toBe(true);
    expect(folded.some((d) => d.cls === "cm-tp-strong")).toBe(false); // nothing inside a folded Footnote is drawn
    // With the cursor in the part that is on screen: it opens, and the markup inside it shows.
    s = s.update({ selection: { anchor: doc.indexOf("Second line") } }).state;
    const open = drawn(s, visible);
    expect(open.some((d) => d.from === note.from && d.to === note.to)).toBe(false);
    expect(open.some((d) => d.from === note.open[1] && d.to === note.close[0] && d.cls === "cm-tp-footnote")).toBe(true);
    expect(open.some((d) => d.cls === "cm-tp-strong")).toBe(true);
  });

  it("keeps Footnotes folded as the cursor moves around them", () => {
    const doc = "A#footnote[First note.] between #footnote[Second note.] tail #footnote[Third note.] end.";
    const notes = parseMarkup(doc).filter((s): s is FootnoteSpan => s.kind === "footnote");
    expect(notes).toHaveLength(3);
    const all = [{ from: 0, to: doc.length }];
    const flags = (s: EditorState) => drawn(s, all)
      .filter((d) => d.widget && typeof d.widget.folded === "boolean")
      .map((d) => [d.widget.number, d.widget.folded])
      .sort((a, b) => a[0] - b[0]);
    let s = editor(doc);
    expect(flags(s)).toEqual([[1, true], [2, true], [3, true]]);
    // Between the first and second: all stay folded.
    s = s.update({ selection: { anchor: doc.indexOf(" between") + 4 } }).state;
    expect(flags(s)).toEqual([[1, true], [2, true], [3, true]]);
    // Inside the second: only it opens.
    s = s.update({ selection: { anchor: notes[1].from + 3 } }).state;
    expect(flags(s)).toEqual([[1, true], [2, false], [3, true]]);
    // Past the third: they are all folded again.
    s = s.update({ selection: { anchor: doc.indexOf(" end.") + 2 } }).state;
    expect(flags(s)).toEqual([[1, true], [2, true], [3, true]]);
  });

  it("decorates the lines of a block Story element whose head is before the visible range", () => {
    const doc = "#block-text[First line\nSecond line\nThird line]";
    const s = editor(doc);
    const middle = s.doc.line(2);
    const decos = drawn(s, [{ from: middle.from, to: middle.to }]);
    expect(decos.some((d) => d.from === middle.from && d.cls === "cm-tp-block")).toBe(true);
  });
});
