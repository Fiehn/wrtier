// The editor's part in where a Work's Paragraphs end (ADR 0024, paragraphs.ts): which way the
// Work in this editor has it, for its Mods; and at every line ending, a little space after each
// Paragraph and a mark beside each blank line that is a Gap. Kept apart from prose.ts and
// paragraphs.ts, which the Prose stats worker reads without an editor.
//
// It runs on every keystroke, on old phones too, so it never reads the whole text: the marks are
// worked out for the lines in view, and whether a blank line is inside brackets (a Story
// element's or Footnote's text, so no Gap) comes from where the text's brackets are, which is
// kept up to date by reading again only the lines an edit touched.
//
// It also keeps the Work's text as it reads for every Mod (`proseOf`, prose.ts): one `Prose` per
// version of the text, read only when a Mod first asks, with the Paragraph setting this editor has.

import { type EditorState, type Extension, Facet, MapMode, RangeSetBuilder, StateField, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { continues, isProse, type Paragraphs } from "./paragraphs";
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

// ---- Where the brackets are ----

/** An unescaped `[` (`open`) or `]` in the text. */
type Bracket = { at: number; open: boolean };

/** The brackets in `text`, which starts at `base` in the Work's text (and at a line's start). */
function bracketsIn(text: string, base: number): Bracket[] {
  const out: Bracket[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\") i++;
    else if (c === "[") out.push({ at: base + i, open: true });
    else if (c === "]") out.push({ at: base + i, open: false });
  }
  return out;
}

/** The text's brackets, in order. An edit reads again only the lines it touched; the rest are moved along. */
const bracketsField = StateField.define<Bracket[]>({
  create: (state) => bracketsIn(state.doc.toString(), 0),
  update(brackets, tr) {
    if (!tr.docChanged) return brackets;
    const doc = tr.state.doc;
    let lo = Infinity;
    let hi = -Infinity;
    tr.changes.iterChangedRanges((_fromA, _toA, fromB, toB) => {
      lo = Math.min(lo, doc.lineAt(fromB).from);
      hi = Math.max(hi, doc.lineAt(toB).to);
    });
    const before: Bracket[] = [];
    const after: Bracket[] = [];
    for (const b of brackets) {
      const at = tr.changes.mapPos(b.at, 1, MapMode.TrackDel);
      if (at === null) continue; // deleted
      if (at < lo) before.push({ at, open: b.open });
      else if (at >= hi) after.push({ at, open: b.open });
    }
    return [...before, ...bracketsIn(doc.sliceString(lo, hi), lo), ...after];
  },
});

/** How deep inside brackets a place is, asked about in order along the text (the editor's own count: unlike paragraphs.ts, a `[` in a comment or raw text counts). */
function depthCounter(brackets: Bracket[]) {
  let k = 0;
  let depth = 0;
  return (at: number) => {
    for (; k < brackets.length && brackets[k].at < at; k++) {
      if (brackets[k].open) depth++;
      else if (depth > 0) depth--;
    }
    return depth;
  };
}

// ---- The marks ----

/** A line that ends a Paragraph: a little space after it. */
const paragraphEnd = Decoration.line({ class: "cm-paragraph-end" });
/** A blank line that is a Gap: marked in the margin. */
const gapLine = Decoration.line({ class: "cm-gap", attributes: { title: "A Gap: the Look decides how it prints" } });

const isBlank = (doc: Text, n: number) => doc.line(n).text.trim() === "";

/**
 * Is the run of blank lines `first`..`last` (line numbers) a Gap (as paragraphs.ts finds them)? It
 * must have a line of prose on each side that doesn't go on after `\`, outside any brackets.
 */
function isGap(doc: Text, first: number, last: number, depthAt: (at: number) => number): boolean {
  if (first === 1 || last === doc.lines) return false;
  const before = doc.line(first - 1);
  const after = doc.line(last + 1);
  return isProse(before.text) && !continues(before.text) && isProse(after.text) && depthAt(before.to) === 0;
}

/**
 * The lines in view that end a Paragraph (not blank, not going on after `\`, and not just
 * before a blank line, which sets them apart already), and the blank lines that are Gaps.
 */
function decorate(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  const doc = view.state.doc;
  const depthAt = depthCounter(view.state.field(bracketsField));
  /** The run of blank lines last looked at, and whether it is a Gap. */
  let run: { first: number; last: number; gap: boolean } | null = null;
  for (const { from, to } of view.visibleRanges) {
    for (let pos = from; pos <= to;) {
      const line = doc.lineAt(pos);
      if (line.text.trim() === "") {
        if (!run || line.number > run.last) {
          let first = line.number;
          while (first > 1 && isBlank(doc, first - 1)) first--;
          let last = line.number;
          while (last < doc.lines && isBlank(doc, last + 1)) last++;
          run = { first, last, gap: isGap(doc, first, last, depthAt) };
        }
        if (run.gap) builder.add(line.from, line.from, gapLine);
      } else if (line.number < doc.lines && !continues(line.text) && !isBlank(doc, line.number + 1)) {
        builder.add(line.from, line.from, paragraphEnd);
      }
      pos = line.to + 1;
    }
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
  return atLine ? [atEveryLineFacet.of(true), proseField, bracketsField, paragraphPlugin] : [atEveryLineFacet.of(false), proseField];
}

/** For the tests: the lines (numbers) the editor marks as Gaps, looking at all of `state`'s text. */
export function gapLinesOf(state: EditorState): number[] {
  const doc = state.doc;
  const depthAt = depthCounter(state.field(bracketsField));
  const out: number[] = [];
  for (let n = 1; n <= doc.lines; n++) {
    if (!isBlank(doc, n)) continue;
    let last = n;
    while (last < doc.lines && isBlank(doc, last + 1)) last++;
    if (isGap(doc, n, last, depthAt)) for (let k = n; k <= last; k++) out.push(k);
    n = last;
  }
  return out;
}
