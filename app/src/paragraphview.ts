// The editor's part in where a Work's Paragraphs end (ADR 0024, paragraphs.ts): which way the
// Work in this editor has it, for its Mods; and at every line ending, a little space after each
// Paragraph and a mark beside each blank line that is a Gap. Kept apart from prose.ts and
// paragraphs.ts, which the Prose stats worker reads without an editor.
//
// The marks follow the rule in paragraphs.ts, and the cases in tests/fixtures/paragraphs.txt.
// They run on every keystroke, on old phones too, so they never read the whole text: the text is
// kept read line by line (`readLine`, paragraphs.ts), each line starting inside what the line
// before left open (code, a string, a block comment, raw text or maths), and an edit reads again
// only the lines it touched, plus the lines after them that now start inside something else.
// Whether a blank line is inside a content block (a Story element's or Footnote's text, so no
// Gap) comes from the brackets that count, so opening one reads no line but its own. The marks
// are worked out for the lines in view.
//
// It also keeps the Work's text as it reads for every Mod (`proseOf`, prose.ts): one `Prose` per
// version of the text, read only when a Mod first asks, with the Paragraph setting this editor has.

import { Compartment, type EditorState, type Extension, Facet, RangeSetBuilder, type StateEffect, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  contentStart, isBlankLine, isProse, type LineBracket, type LineRead, type OpenBracket, type Paragraphs, readLine, sameBracket,
  sameLineState, startsBlock, TEXT_START,
} from "./paragraphs";
import { readProse, type Prose } from "./prose";

/** Do the Paragraphs of the Work in this editor end at every line ending? (The last one given wins.) */
export const atEveryLineFacet = Facet.define<boolean, boolean>({
  combine: (values) => values[values.length - 1] ?? false,
});

export const atEveryLine = (state: EditorState) => state.facet(atEveryLineFacet);

// ---- The text as it reads, for the Mods ----

/** One version of the text's `Prose`, read on first request; the one before, until then, so it can take over what's still the same. */
class LazyProse {
  private prose: Prose | null = null;
  constructor(private readonly doc: Text, readonly paragraphs: Paragraphs, private previous: Prose | null) {}

  get(): Prose {
    if (!this.prose) {
      this.prose = readProse(this.doc.toString(), this.paragraphs, this.previous ?? undefined);
      this.previous = null;
    }
    return this.prose;
  }

  /** The latest `Prose` read: this one's, or the one before it. */
  latest(): Prose | null {
    return this.prose ?? this.previous;
  }
}

const settingOf = (state: EditorState): Paragraphs => (atEveryLine(state) ? "line" : "blank");

const proseField = StateField.define<LazyProse>({
  create: (state) => new LazyProse(state.doc, settingOf(state), null),
  update(prose, tr) {
    const paragraphs = settingOf(tr.state);
    if (!tr.docChanged && paragraphs === prose.paragraphs) return prose;
    return new LazyProse(tr.state.doc, paragraphs, prose.latest());
  },
});

/** The Work's text in this editor as it reads: the same for every Mod that asks in one version of it. Needs `paragraphs()`. */
export const proseOf = (state: EditorState): Prose => state.field(proseField).get();

/** `proseOf(state)`, read only when it's called: for a view of the text that may never be asked for (`readerProseOf`). */
export function proseLater(state: EditorState): () => Prose {
  const lazy = state.field(proseField);
  return () => lazy.get();
}

// ---- The text, line by line ----

/** The text's lines as the editor read them (`readLine`, paragraphs.ts), and which ones the latest edit read again. */
class Lines {
  constructor(readonly lines: readonly LineRead[], readonly read: readonly number[]) {}
}

/** Keeps the brackets open along the text up to date with each line's: `open` after them. */
function applyBrackets(open: OpenBracket[], brackets: readonly LineBracket[]) {
  for (const b of brackets) {
    if (b.k === "close") open.pop();
    else open.push(b);
  }
}

/** Would `line`'s `]`s close other brackets than they did, with `open` open before it? */
function closesOthers(line: LineRead, open: readonly OpenBracket[]): boolean {
  if (line.reach === 0) return false;
  const k = Math.min(line.reach, open.length);
  if (k !== line.closed.length) return true;
  for (let i = 0; i < k; i++) if (!sameBracket(open[open.length - 1 - i], line.closed[i])) return true;
  return false;
}

const sameBrackets = (a: readonly LineBracket[], b: readonly LineBracket[]) =>
  a.length === b.length && a.every((x, i) => sameBracket(x, b[i]));

const bracketsOf = (lines: readonly LineRead[]) => lines.flatMap((l) => l.brackets);

/**
 * The text read line by line. An edit reads again the lines it touched, then each line after
 * them that now starts inside something else (a raw block or block comment opened or closed, say)
 * until one starts as it did. Brackets carry no further: which content blocks a line is in comes
 * from the brackets open before it, worked out when asked. Only if the brackets that count
 * changed is a later line whose `]` closes one opened before it read again, if it would now
 * close another.
 */
const linesField = StateField.define<Lines>({
  create(state) {
    const lines: LineRead[] = [];
    const open: OpenBracket[] = [];
    let start = TEXT_START;
    for (const text of state.doc.iterLines()) {
      const line = readLine(text, start, open);
      lines.push(line);
      start = line.end;
    }
    return new Lines(lines, lines.map((_, i) => i + 1));
  },
  update(value, tr) {
    if (!tr.docChanged) return value;
    const doc = tr.state.doc;
    const was = tr.startState.doc;
    let lo = Infinity;
    let hi = -Infinity;
    let hiWas = -Infinity;
    tr.changes.iterChangedRanges((_fromA, toA, fromB, toB) => {
      lo = Math.min(lo, doc.lineAt(fromB).number);
      hi = Math.max(hi, doc.lineAt(toB).number);
      hiWas = Math.max(hiWas, was.lineAt(toA).number);
    });
    const old = value.lines;
    /** Line `n` after the lines touched is line `n - shift` before the edit. */
    const shift = hi - hiWas;
    let lines = old.slice(0, lo - 1);
    const open: OpenBracket[] = [];
    for (const line of lines) applyBrackets(open, line.brackets);
    let start = lo === 1 ? TEXT_START : lines[lo - 2].end;
    const read: number[] = [];
    /** Have the brackets that count changed, so those open after here may be others? */
    let changed = false;
    for (let n = lo; n <= doc.lines; n++) {
      const before = n > hi ? old[n - 1 - shift] : null;
      if (before && sameLineState(start, before.start) && !(changed && closesOthers(before, open))) {
        if (!changed) {
          lines = lines.concat(old.slice(n - 1 - shift));
          break;
        }
        lines.push(before);
        applyBrackets(open, before.brackets);
        start = before.end;
        continue;
      }
      const line = readLine(doc.line(n).text, start, open);
      lines.push(line);
      read.push(n);
      start = line.end;
      if (n === hi) changed ||= !sameBrackets(bracketsOf(old.slice(lo - 1, hiWas)), bracketsOf(lines.slice(lo - 1)));
      else if (before) changed ||= !sameBrackets(before.brackets, line.brackets);
    }
    return new Lines(lines, read);
  },
});

// ---- The marks ----

/** A line that ends a Paragraph: a little space after it. */
const paragraphEnd = Decoration.line({ class: "cm-paragraph-end" });
/** A blank line that is a Gap: marked in the margin. */
const gapLine = Decoration.line({ class: "cm-gap", attributes: { title: "A Gap: the Look decides how it prints" } });

/**
 * The column of the content after line `n`, past blank lines and comments, as Typst's parser
 * ends the list items no further in; at the text's end, the column there.
 */
function columnAfter(doc: Text, n: number): number {
  for (; n <= doc.lines; n++) {
    const text = doc.line(n).text;
    const at = contentStart(text);
    if (at < text.length) return at;
  }
  return doc.line(doc.lines).length;
}

/**
 * Does line `n`'s line ending end a Paragraph, the first of its run of line endings (as
 * paragraphs.ts `blocksOf` finds them, at every line ending)? And if it does, is the run of blank
 * lines after it, up to line `next`, a Gap? `open`: the brackets open at that line ending.
 */
function markAt(doc: Text, lines: readonly LineRead[], n: number, open: readonly OpenBracket[]): { gap: boolean; next: number } | null {
  if (n >= doc.lines) return null;
  const line = lines[n - 1];
  const text = doc.line(n).text;
  if (!line.markup || (n > 1 && isBlankLine(text))) return null;
  let next = n + 1;
  while (next <= doc.lines && isBlankLine(doc.line(next).text)) next++;
  const newlines = Math.min(next, doc.lines) - n;
  const after = next <= doc.lines ? doc.line(next).text : "";
  const column = columnAfter(doc, next);
  let items = line.items.length;
  while (items > 0 && column <= line.items[items - 1]) items--;
  const block = ((line.heading || items < line.items.length) && !line.afterComment) || startsBlock(after);
  if (newlines === 1 && !block && line.afterBreak) return null;
  const gap = newlines > 1 && !line.afterBreak && items === 0 && !open.some((b) => b.k === "block")
    && isProse(text) && isProse(after);
  return { gap, next };
}

/** The marks on lines `from`..`to` (numbers): the lines whose line ending ends a Paragraph, and the blank lines that are Gaps. */
function marksIn(state: EditorState, from: number, to: number): { ends: number[]; gaps: number[] } {
  const doc = state.doc;
  const { lines } = state.field(linesField);
  // A blank line's Gap is the line's before its run of blank lines.
  let first = from;
  while (first > 1 && isBlankLine(doc.line(first).text)) first--;
  const open: OpenBracket[] = [];
  for (let n = 1; n < first; n++) applyBrackets(open, lines[n - 1].brackets);
  const ends: number[] = [];
  const gaps: number[] = [];
  for (let n = first; n <= to; n++) {
    applyBrackets(open, lines[n - 1].brackets);
    const mark = markAt(doc, lines, n, open);
    if (!mark) continue;
    if (n >= from) ends.push(n);
    if (mark.gap) for (let k = Math.max(n + 1, from); k < mark.next && k <= to; k++) gaps.push(k);
  }
  return { ends, gaps };
}

/** The marks on the lines in view: a little space after each Paragraph, and a mark beside each blank line that is a Gap. */
function decorate(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  let done = 0;
  for (const { from, to } of view.visibleRanges) {
    const first = Math.max(doc.lineAt(from).number, done + 1);
    const last = doc.lineAt(to).number;
    if (first > last) continue;
    const { ends, gaps } = marksIn(view.state, first, last);
    // Ends and Gaps are never on the same line: merge them in order.
    for (let e = 0, g = 0; e < ends.length || g < gaps.length;) {
      if (g >= gaps.length || (e < ends.length && ends[e] < gaps[g])) builder.add(doc.line(ends[e]).from, doc.line(ends[e++]).from, paragraphEnd);
      else builder.add(doc.line(gaps[g]).from, doc.line(gaps[g++]).from, gapLine);
    }
    done = last;
  }
  return builder.finish();
}

const paragraphPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = decorate(view);
  }
  update(u: ViewUpdate) {
    if (u.docChanged || u.viewportChanged) this.decorations = decorate(u.view);
  }
}, { decorations: (v) => v.decorations });

/**
 * For a Work's editor: where its Paragraphs end, its text as it reads for the Mods (`proseOf`),
 * and at every line ending, a little space after each Paragraph, so a wrapped one reads apart from
 * the next, and a mark beside each blank line that is a Gap. The marks are the editor's own: they
 * add nothing to the text and never reach the pages.
 */
export function paragraphs(atLine: boolean): Extension {
  return atLine ? [atEveryLineFacet.of(true), proseField, linesField, paragraphPlugin] : [atEveryLineFacet.of(false), proseField];
}

/** Where an editor's Paragraph setting is, so it can change while the editor is open. */
const settingCompartment = new Compartment();

/** `paragraphs(atLine)` in an editor whose Paragraph setting can change while it's open (`paragraphSettingEffects`). */
export const changingParagraphs = (atLine: boolean): Extension => settingCompartment.of(paragraphs(atLine));

/** What makes an editor set up with `changingParagraphs` end its Paragraphs `atLine`: nothing if it does already. */
export const paragraphSettingEffects = (state: EditorState, atLine: boolean): StateEffect<unknown>[] =>
  atEveryLine(state) === atLine ? [] : [settingCompartment.reconfigure(paragraphs(atLine))];

/** For the tests: the editor's marks over all of `state`'s text, as line numbers: the lines whose line ending ends a Paragraph, and the blank lines that are Gaps. */
export function marksOf(state: EditorState): { ends: number[]; gaps: number[] } {
  return marksIn(state, 1, state.doc.lines);
}

/** For the tests: the lines (numbers) the latest edit read again (all of them, for a new text). */
export const linesReadIn = (state: EditorState): readonly number[] => state.field(linesField).read;
