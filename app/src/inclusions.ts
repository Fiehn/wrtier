// Inclusions (ADR 0015): another Work, or one Chapter of it, shown live where its one
// character stands in the text. The editor shows the included text read-only under a bar that
// names it, with "Go to" to open that Work; each one folds to just its bar. The character is
// one unit: the cursor goes before or after it, never inside, and deleting it removes it whole.

import { Facet, MapMode, StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { readerProseOf } from "./readerprose";
import { atEveryLine } from "./paragraphview";
import { asParagraphs, continues, type Paragraphs } from "./paragraphs";
import type { CommentHighlight } from "./bindings/CommentHighlight";
import { isCommand } from "./keys";
import { footnoteSpans, includedNoteCount, includedNotes, type IncludedNote } from "./footnotes";
import { markupSpans } from "./formatted";
import type { Span } from "./markup";
import type { InclusionView } from "./bindings/InclusionView";
import type { NoteShown } from "./bindings/NoteShown";

/** The character that stands for an Inclusion (change.rs `INCLUSION`). */
export const INCLUSION = "￼";

/** The Inclusions as Rust last gave them, for the text as it is now. */
export const setInclusions = StateEffect.define<InclusionView[]>();
/** Folds or unfolds the Inclusion whose character is here. */
const toggleFold = StateEffect.define<number>();
/** Unfolds the Inclusion whose character is here (Find and replace's current match is in it). */
export const unfoldInclusion = StateEffect.define<number>();

/** Find and replace's matches in one Inclusion's text (UTF-16, in its text or its Raw view line). */
export type IncludedFind = {
  ranges: [number, number][];
  current: [number, number] | null;
  /** Annotations (their IDs) with matches in their text, and the one with the current match. */
  notes?: string[];
  currentNote?: string | null;
};

/** Find and replace's matches in each Inclusion, by its character (find.ts provides them). */
export const includedFinds = Facet.define<Map<number, IncludedFind>, Map<number, IncludedFind>>({
  combine: (values) => values[0] ?? new Map(),
  compare: (a, b) => a.size === b.size && [...a].every(([at, f]) => sameFinds(f, b.get(at))),
});

/**
 * In the Reading panel (reading.ts): Inclusions are only read there, so their bar has no
 * "Styles" and no note about a split Chapter, and "Go to" reads the included Work there.
 */
export const readOnlyInclusions = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });

/**
 * The Inclusions shown: each as Rust last gave it (`views`), kept as it is while typing only moves
 * it, and where its character is now (`at`, one for each). `folded`: where the folded ones' are.
 */
type Shown = { views: InclusionView[]; at: number[]; folded: number[] };

/** Is an Inclusion's character at `at`? */
const fits = (doc: Text, at: number | null): at is number => at !== null && at < doc.length && doc.sliceString(at, at + 1) === INCLUSION;

const shownField = StateField.define<Shown>({
  create: () => ({ views: [], at: [], folded: [] }),
  update(value, tr) {
    let { views, at, folded } = value;
    if (tr.docChanged) {
      // Typing elsewhere moves them along; one whose character was deleted goes.
      const moved = at.map((p) => tr.changes.mapPos(p, 1, MapMode.TrackAfter));
      if (!moved.every((p) => fits(tr.newDoc, p))) {
        views = views.filter((_, i) => fits(tr.newDoc, moved[i]));
        at = moved.filter((p) => fits(tr.newDoc, p));
      } else if (moved.some((p, i) => p !== at[i])) at = moved as number[];
      const foldedNow = folded.map((p) => tr.changes.mapPos(p, 1));
      if (foldedNow.some((p, i) => p !== folded[i])) folded = foldedNow;
    }
    for (const e of tr.effects) {
      if (e.is(setInclusions)) {
        views = e.value.filter((v) => fits(tr.newDoc, v.at));
        at = views.map((v) => v.at);
      }
      if (e.is(toggleFold)) folded = folded.includes(e.value) ? folded.filter((p) => p !== e.value) : [...folded, e.value];
      if (e.is(unfoldInclusion) && folded.includes(e.value)) folded = folded.filter((p) => p !== e.value);
    }
    return views === value.views && at === value.at && folded === value.folded ? value : { views, at, folded };
  },
});

/** Two Find states in one Inclusion: the same? */
function sameFinds(a: IncludedFind | null | undefined, b: IncludedFind | null | undefined): boolean {
  if (!a || !b) return !a === !b;
  const pairs = (x: [number, number][], y: [number, number][]) => x.length === y.length && x.every((r, i) => r[0] === y[i][0] && r[1] === y[i][1]);
  const notes = (x: string[] = [], y: string[] = []) => x.length === y.length && x.every((n, i) => n === y[i]);
  return pairs(a.ranges, b.ranges) && pairs(a.current ? [a.current] : [], b.current ? [b.current] : [])
    && notes(a.notes, b.notes) && (a.currentNote ?? null) === (b.currentNote ?? null);
}

/**
 * An Inclusion's block. Typing moves it along rather than drawing it again, so it never keeps
 * where its character is (`v.at` is where it was when Rust gave it): its DOM asks the editor.
 */
class IncludedText extends WidgetType {
  /**
   * `base`: how many notes print before this Inclusion's (its first is numbered `base + 1`).
   * `atLine`: the Work's Paragraph setting, which its Words are counted with.
   */
  constructor(readonly v: InclusionView, readonly folded: boolean, readonly finds: IncludedFind | null, readonly base: number, readonly atLine: boolean) {
    super();
  }

  /** The same stamp, the same Inclusion shown (inclusionspoll.ts). */
  eq(other: IncludedText) {
    return this.v.stamp === other.v.stamp && this.folded === other.folded && this.base === other.base && this.atLine === other.atLine && sameFinds(this.finds, other.finds);
  }

  toDOM(view: EditorView) {
    const v = this.v;
    const readOnly = view.state.facet(readOnlyInclusions);
    const box = document.createElement("div");
    // Where its character is now.
    const here = () => view.posAtDOM(box);
    box.className = "cm-inclusion" + (v.missing ? " missing" : "") + (this.folded ? " folded" : "");
    box.contentEditable = "false";
    // Focusable, so pressing the mouse in it moves the focus here rather than into the editor:
    // the editor then leaves the selection alone, and the included text can be selected (to
    // copy it, or comment on it).
    box.tabIndex = -1;
    // The editor's keys don't reach here (it isn't focused): Add Comment's does, on the selection.
    box.addEventListener("keydown", (e) => {
      // Insert footnote's key, on included text: an Annotation (ADR 0020).
      const name = isCommand(e, "addComment") ? "wrtier-add-comment" : isCommand(e, "footnote") ? "wrtier-annotate" : null;
      if (!name) return;
      e.preventDefault();
      box.dispatchEvent(new CustomEvent(name, { bubbles: true }));
    });
    const bar = document.createElement("div");
    bar.className = "cm-inclusion-bar";
    const fold = document.createElement("button");
    fold.type = "button";
    fold.className = "cm-inclusion-fold";
    fold.textContent = this.folded ? "▸" : "▾";
    fold.title = this.folded ? "Show the included text" : "Fold to this line";
    fold.addEventListener("mousedown", (e) => e.preventDefault());
    fold.addEventListener("click", () => view.dispatch({ effects: toggleFold.of(here()) }));
    const label = document.createElement("span");
    label.className = "cm-inclusion-label";
    label.textContent = v.label;
    label.title = v.whole ? "Included Work: shown as it is now, read-only" : "Included Chapter: shown as it is now, read-only";
    bar.append(fold, label);
    if (!v.missing) {
      const words = document.createElement("span");
      words.className = "cm-inclusion-words";
      // Its own text's Words, as the Work reads it (readerprose.ts), not the Annotations printed on it.
      const at = placeOf(view.state, this);
      const reading = at === null ? null : readerProseOf(view.state).of(at);
      const n = reading ? reading.prose.counts(0, reading.end).words : 0;
      words.textContent = `${n.toLocaleString()} ${n === 1 ? "word" : "words"}`;
      bar.append(words);
    }
    // Styles for this Inclusion only (Courier for one narrator…), picked from the library.
    const styles = document.createElement("button");
    styles.type = "button";
    styles.className = "cm-inclusion-styles";
    styles.textContent = v.styles.length ? `Styles (${v.styles.length})` : "Styles";
    styles.title = v.styles.length ? `Its own Styles: ${v.styles.join(", ")}` : "Give it Styles of its own, on top of the Work's Look";
    styles.addEventListener("mousedown", (e) => e.preventDefault());
    styles.addEventListener("click", (e) => {
      box.dispatchEvent(new CustomEvent("wrtier-inclusion-styles", { bubbles: true, detail: { at: here(), styles: v.styles, x: e.clientX, y: e.clientY } }));
    });
    if (!readOnly) bar.append(styles);
    if (v.work) {
      const go = document.createElement("button");
      go.type = "button";
      go.className = "cm-inclusion-go";
      go.textContent = "Go to";
      go.title = readOnly ? `Read ${v.work} here` : `Open ${v.work} to change this text`;
      go.addEventListener("mousedown", (e) => e.preventDefault());
      go.addEventListener("click", () => {
        box.dispatchEvent(new CustomEvent("wrtier-open-work", { bubbles: true, detail: { work: v.work, at: v.starts } }));
      });
      bar.append(go);
    }
    box.append(bar);
    if (v.split && !readOnly) box.append(this.splitNote(view, v, v.split));
    if (v.missing) {
      const why = document.createElement("p");
      why.className = "cm-inclusion-missing";
      why.textContent = v.missing;
      box.append(why);
    } else if (!this.folded) {
      const text = document.createElement("div");
      text.className = "cm-inclusion-text";
      if (v.language) text.lang = v.language;
      text.append(...readable(v.text, v.comments, this.finds, { base: this.base, notes: includedNotes(v.text, v.annotations) }, v.paragraphs === "line"));
      // A highlight clicked: its Comments, in the Comments panel. An Annotation's number: it, to
      // change (this Work's own) or read.
      text.addEventListener("click", (e) => {
        const mark = (e.target as Element).closest<HTMLElement>("[data-annotation]");
        if (mark) {
          box.dispatchEvent(new CustomEvent("wrtier-annotation", { bubbles: true, detail: { at: here(), id: mark.dataset.annotation, owner: mark.dataset.owner } }));
          return;
        }
        const ids: string[] = [];
        for (let el = e.target as Element | null; el && el !== text; el = el.parentElement) {
          if (el instanceof HTMLElement && el.dataset.comment) ids.push(el.dataset.comment);
        }
        if (ids.length > 0) box.dispatchEvent(new CustomEvent("wrtier-open-comments", { bubbles: true, detail: ids }));
      });
      box.append(text);
    }
    // The space around the box is the wrapper's padding, never a margin: the editor measures a
    // block without its margins, and every line below would then be placed (numbered, clicked)
    // that much too high.
    const block = document.createElement("div");
    block.className = "cm-inclusion-block";
    block.contentEditable = "false";
    block.append(box);
    return block;
  }

  /** "Zampanò has a new Chapter after this one, not included", with what to do about it. */
  private splitNote(view: EditorView, v: InclusionView, split: { title: string; at: number }): HTMLElement {
    const note = document.createElement("div");
    note.className = "cm-inclusion-split";
    const text = document.createElement("span");
    text.textContent = `${v.label.split(": ")[0]} has a new Chapter after this one, not included: “${split.title}”.`;
    note.append(text);
    const act = (label: string, include: boolean) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", () => {
        note.dispatchEvent(new CustomEvent("wrtier-split", { bubbles: true, detail: { at: view.posAtDOM(note), work: v.work, chapter: include ? split.at : null } }));
      });
      note.append(b);
    };
    if (v.work) act("Include it here too", true);
    act("Dismiss", false);
    return note;
  }

  // Clicks inside it are its own (buttons, selecting text to copy), not the editor's.
  ignoreEvent() {
    return true;
  }
}

/** A Typst string literal. */
function typstString(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n")}"`;
}

/**
 * How the Raw view writes an Inclusion: one line, `#inclusion("Zampanò", chapter: "The Navidson
 * Record")`. The names are for reading; what it includes is the Work's hidden ID. One that can't
 * be shown says why after it, as a comment.
 */
export function rawLine(v: InclusionView): string {
  const name = v.work?.split("/").pop() ?? (v.label.split(": ")[0] || "?");
  const args = [typstString(name)];
  if (v.chapter) args.push(`chapter: ${typstString(v.chapter)}`);
  if (v.styles.length) args.push(`styles: (${v.styles.map(typstString).join(", ")}${v.styles.length === 1 ? "," : ""})`);
  const line = `#inclusion(${args.join(", ")})`;
  return v.missing ? `${line} // ${v.missing}` : line;
}

/** An Inclusion in the Raw view: its one uneditable line. */
class RawInclusion extends WidgetType {
  constructor(readonly v: InclusionView, readonly finds: IncludedFind | null) {
    super();
  }

  eq(other: RawInclusion) {
    return this.v.stamp === other.v.stamp && sameFinds(this.finds, other.finds);
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-inclusion-raw" + (this.v.missing ? " missing" : "");
    span.append(...marked(rawLine(this.v), 0, findHighlights(this.finds)));
    span.title = "An Inclusion: shown in full in the Formatted view and on the pages. Change its text in the Work it includes.";
    return span;
  }

  // The cursor goes before or after it, as around any character.
  ignoreEvent() {
    return false;
  }
}

/** The Raw view is on: each Inclusion shows as its one `#inclusion(…)` line instead of the block. */
export const rawInclusions = Facet.define<boolean, boolean>({ combine: (values) => values.some(Boolean) });

/** A highlight in included text: where (UTF-16, in the included text), and a Comment's (whose), a Find match, or what an Annotation covers. */
type Highlight = { from: number; to: number } & ({ id: string; colour: string; resolved: boolean } | { find: "match" | "current" } | { annotation: string; mine: boolean });

/**
 * A note's number in included text: put in at `from` (an Annotation's, after what it covers),
 * or over `from..to` (a Footnote written there, whose text is kept, hidden, so places in the
 * text still count right).
 */
type NoteMark = { from: number; to: number; node: () => HTMLElement };

/** The notes printed in some included text, numbered from `base + 1`, as marks and highlights. */
function noteMarks(notes: { base: number; notes: IncludedNote[] }, finds: IncludedFind | null = null): { marks: NoteMark[]; highlights: Highlight[] } {
  const marks: NoteMark[] = [];
  const highlights: Highlight[] = [];
  let outer = -1; // the end of the last Footnote marked: those inside it are under its mark
  notes.notes.forEach((n, i) => {
    const number = notes.base + i + 1;
    if (n.kind === "footnote") {
      if (n.span.from < outer) return;
      outer = n.span.to;
      marks.push({ from: n.span.from, to: n.span.to, node: () => {
        const el = document.createElement("span");
        el.className = "cm-incl-note";
        el.dataset.n = String(number);
        el.title = `${number}. ${n.text}`;
        return el;
      } });
      return;
    }
    const a = n.note;
    if (!n.on) for (const [from, to] of a.ranges) highlights.push({ from, to, annotation: a.id, mine: a.mine });
    marks.push({ from: a.at, to: a.at, node: () => {
      const el = document.createElement("span");
      const found = finds?.notes?.includes(a.id) ? (finds.currentNote === a.id ? " cm-find-match cm-find-current" : " cm-find-match") : "";
      el.className = `cm-incl-note cm-incl-annotation${a.mine ? " mine" : ""}${found}`;
      el.dataset.n = String(number);
      el.dataset.annotation = a.id;
      el.dataset.owner = a.owner;
      const whose = a.mine ? "This Work's Annotation" : `${a.ownerLabel || "Another Work"}'s Annotation`;
      el.title = `${number}. ${whose}${n.on ? " on another" : ""}: ${a.body}`;
      return el;
    } });
  });
  return { marks, highlights };
}

/** Find and replace's matches as highlights. */
function findHighlights(finds: IncludedFind | null): Highlight[] {
  if (!finds) return [];
  const current = finds.current;
  return finds.ranges.map(([from, to]) => ({ from, to, find: current && current[0] === from && current[1] === to ? "current" as const : "match" as const }));
}

/** `text` (which starts at `start` in the included text) with the highlights over it, and the notes' numbers. */
function marked(text: string, start: number, highlights: Highlight[], marks: NoteMark[] = []): (Node | string)[] {
  const end = start + text.length;
  const cuts = new Set([start, end]);
  for (const h of highlights) {
    if (h.to > start && h.from < end) {
      cuts.add(Math.max(h.from, start));
      cuts.add(Math.min(h.to, end));
    }
  }
  const here = marks.filter((m) => (m.from === m.to ? m.from >= start && m.from <= end : m.to > start && m.from < end));
  for (const m of here) {
    cuts.add(Math.max(m.from, start));
    cuts.add(Math.min(m.to, end));
  }
  const points = [...cuts].sort((a, b) => a - b);
  const out: (Node | string)[] = [];
  // Numbers put in at a place come before the text from there.
  const putIn = (at: number) => {
    for (const m of here) if (m.from === at && (m.to === m.from || at === Math.max(m.from, start))) out.push(m.node());
  };
  for (let i = 0; i + 1 < points.length; i++) {
    const [a, b] = [points[i], points[i + 1]];
    putIn(a);
    const piece = text.slice(a - start, b - start);
    // Inside a Footnote shown as its number: kept, hidden.
    if (here.some((m) => m.to > m.from && m.from <= a && m.to >= b)) {
      const hidden = document.createElement("span");
      hidden.className = "cm-incl-hidden";
      hidden.textContent = piece;
      out.push(hidden);
      continue;
    }
    const over = highlights.filter((h) => h.from <= a && h.to >= b);
    if (over.length === 0) {
      out.push(piece);
      continue;
    }
    // Nested, one per Comment, so overlapping highlights darken as they do in the editor.
    let node: Node = document.createTextNode(piece);
    for (const h of over) {
      const span = document.createElement("span");
      if ("find" in h) {
        span.className = h.find === "current" ? "cm-find-match cm-find-current" : "cm-find-match";
      } else if ("annotation" in h) {
        span.className = h.mine ? "cm-annotated mine" : "cm-annotated";
      } else {
        span.className = `cm-comment cm-comment-${h.colour}${h.resolved ? " cm-comment-resolved" : ""}`;
        span.dataset.comment = h.id;
      }
      span.append(node);
      node = span;
    }
    out.push(node);
  }
  for (const m of here) if (m.from === m.to && m.from === end && end !== start) out.push(m.node());
  return out;
}

/**
 * Included text as it reads: its headings as headings (their `=` marks off, one size per
 * level), the rest as written, with its Comments highlighted. Paragraphs are runs of lines
 * between blank lines, or with `atLine` (the included Work's setting, paragraphs.ts) each line,
 * but for one going on after `\`. Each block says where its text starts in `text`
 * (`data-from`), so a selection in it can be traced back.
 */
export function readable(text: string, comments: CommentHighlight[] = [], finds: IncludedFind | null = null, notes: { base: number; notes: IncludedNote[] } = { base: 0, notes: [] }, atLine = false): HTMLElement[] {
  const { marks, highlights: annotated } = noteMarks(notes, finds);
  const highlights: Highlight[] = [
    ...annotated,
    ...comments.flatMap((m) => m.ranges.map(([from, to]) => ({ from, to, id: m.id, colour: m.colour, resolved: m.resolved }))),
    ...findHighlights(finds),
  ];
  const out: HTMLElement[] = [];
  let paragraph: { from: number; lines: string[] } | null = null;
  const flush = () => {
    if (!paragraph) return;
    const p = document.createElement("p");
    p.dataset.from = String(paragraph.from);
    p.append(...marked(paragraph.lines.join("\n"), paragraph.from, highlights, marks));
    out.push(p);
    paragraph = null;
  };
  let at = 0;
  for (const line of text.split("\n")) {
    const heading = /^(=+\s+)(.*)$/.exec(line);
    if (heading) {
      flush();
      const h = document.createElement("div");
      h.className = `cm-inclusion-heading level-${Math.min(heading[1].trim().length, 3)}`;
      const from = at + heading[1].length;
      h.dataset.from = String(from);
      h.append(...marked(heading[2], from, highlights, marks));
      out.push(h);
    } else if (line.trim() === "") {
      flush();
    } else {
      if (paragraph) paragraph.lines.push(line);
      else paragraph = { from: at, lines: [line] };
      if (atLine && !continues(line)) flush();
    }
    at += line.length + 1;
  }
  flush();
  return out;
}

/**
 * The text selected inside an Inclusion's text in `view`, if that's where the selection is:
 * the Inclusion's character (`at`), and where the selection is in its text (UTF-16).
 */
export function includedSelection(view: EditorView): { at: number; from: number; to: number; quote: string } | null {
  const selection = view.dom.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const place = (node: Node, offset: number): { box: HTMLElement; pos: number } | null => {
    const element = node instanceof HTMLElement ? node : node.parentElement;
    const block = element?.closest<HTMLElement>("[data-from]");
    const box = block?.closest<HTMLElement>(".cm-inclusion");
    if (!block || !box || !view.dom.contains(box)) return null;
    const before = document.createRange();
    before.selectNodeContents(block);
    before.setEnd(node, offset);
    return { box, pos: Number(block.dataset.from) + before.toString().length };
  };
  const start = place(range.startContainer, range.startOffset);
  const end = place(range.endContainer, range.endOffset);
  if (!start || !end || start.box !== end.box || start.pos >= end.pos) return null;
  return { at: view.posAtDOM(start.box), from: start.pos, to: end.pos, quote: range.toString() };
}

/** Where the Work's own Footnotes start, in order: from the markup the Formatted view keeps (none without it). */
const footnoteStarts = new WeakMap<Span[], number[]>();
function ownFootnotes(state: EditorState): number[] {
  const spans = markupSpans(state);
  if (!spans) return [];
  let starts = footnoteStarts.get(spans);
  if (!starts) footnoteStarts.set(spans, (starts = footnoteSpans(spans).map((f) => f.from)));
  return starts;
}

/**
 * How the Inclusions are laid out, three numbers each, in the order of their characters: on a line
 * of its own (1) or not, folded (1) or not, and the number its notes start after. None in the Raw
 * view, where each is just its line.
 */
function layoutOf(state: EditorState, order: number[]): number[] {
  if (order.length === 0 || state.facet(rawInclusions)) return [];
  const { views, at, folded } = state.field(shownField);
  const doc = state.doc;
  // The notes' numbers run on through the Work: its own Footnotes and earlier Inclusions' notes.
  const own = ownFootnotes(state);
  const layout: number[] = [];
  let before = 0;
  let k = 0;
  for (const i of order) {
    const p = at[i];
    while (k < own.length && own[k] < p) k++;
    const line = doc.lineAt(p);
    layout.push(line.from === p && line.to === p + 1 ? 1 : 0, folded.includes(p) ? 1 : 0, before + k);
    before += includedNoteCount(views[i]);
  }
  return layout;
}

/** The Inclusions' decorations, and how they're laid out (`layoutOf`). */
type Drawn = { deco: DecorationSet; layout: number[] };

function draw(state: EditorState, order: number[], layout: number[]): Drawn {
  const { views, at } = state.field(shownField);
  const raw = state.facet(rawInclusions);
  const finds = state.facet(includedFinds);
  const atLine = atEveryLine(state);
  const ranges = order.map((i, j) => {
    const [v, p] = [views[i], at[i]];
    if (raw) return Decoration.replace({ widget: new RawInclusion(v, finds.get(p) ?? null) }).range(p, p + 1);
    const [alone, folded, base] = layout.slice(3 * j, 3 * j + 3);
    // On a line of its own (as Rust puts it): a block. Anywhere else (typed oddly in another
    // editor): inline, so the rest of the line still shows.
    return Decoration.replace({ widget: new IncludedText(v, folded === 1, finds.get(p) ?? null, base, atLine), block: alone === 1 }).range(p, p + 1);
  });
  return { deco: Decoration.set(ranges), layout };
}

/** The Inclusions in the order of their characters (indexes into the field's lists). */
function inOrder(state: EditorState): number[] {
  const { views, at } = state.field(shownField);
  return views.map((_, i) => i).sort((a, b) => at[a] - at[b]);
}

const decorationField = StateField.define<Drawn>({
  create(state) {
    const order = inOrder(state);
    return draw(state, order, layoutOf(state, order));
  },
  update(drawn, tr) {
    const [before, now] = [tr.startState, tr.state];
    const shown = now.field(shownField);
    const same = shown.views === before.field(shownField).views && !tr.reconfigured && now.facet(includedFinds) === before.facet(includedFinds);
    if (same && !tr.docChanged && shown.folded === before.field(shownField).folded) return drawn;
    const order = inOrder(now);
    const layout = layoutOf(now, order);
    // Only moved along by typing (the same Inclusions, laid out the same): the decorations are
    // mapped, and no widget is made again. Otherwise new ones are compared with those drawn
    // (`eq`), and only those that changed are drawn again.
    if (same && layout.length === drawn.layout.length && layout.every((n, i) => n === drawn.layout[i])) {
      return { deco: drawn.deco.map(tr.changes), layout };
    }
    return draw(now, order, layout);
  },
  provide: (field) => [EditorView.decorations.from(field, (drawn) => drawn.deco), EditorView.atomicRanges.of((view) => view.state.field(field).deco)],
});

/** Where the Inclusion `widget` is drawn now. */
function placeOf(state: EditorState, widget: WidgetType): number | null {
  for (const iter = state.field(decorationField).deco.iter(); iter.value; iter.next()) {
    if (iter.value.spec.widget === widget) return iter.from;
  }
  return null;
}

/** Shows a Work's Inclusions in its editor. */
export function inclusions(): Extension {
  return [shownField, decorationField];
}

/** What a Work dragged from the Vault browser carries: its ID in the Vault. */
const WORK_DRAG = "application/x-wrtier-work";

/**
 * The Work being dragged from the Vault browser, noted here too: WebKit doesn't always hand a
 * drag's own data type on to where it's dropped. Kept a moment past the drag's end, since
 * WebKitGTK reports the end before the drop (see dragging.ts).
 */
let draggedWork: string | null = null;
let forgetDrag: number | undefined;

/**
 * A Work's pill in the Vault browser started being dragged: it can be dropped in a Work's text
 * (a copy: it's included) or on a folder in the Vault browser (a move).
 */
export function startWorkDrag(event: DragEvent, work: string) {
  draggedWork = work;
  window.clearTimeout(forgetDrag);
  event.dataTransfer?.setData(WORK_DRAG, work);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "copyMove";
}

/** The Work (its ID) being dragged from the Vault browser in this drag, if one is. */
export function workBeingDragged(event: DragEvent): string | null {
  return (event.dataTransfer?.types.includes(WORK_DRAG) ? event.dataTransfer.getData(WORK_DRAG) : "") || draggedWork;
}

/** The drag ended (dropped, or let go elsewhere). */
export function endWorkDrag() {
  window.clearTimeout(forgetDrag);
  forgetDrag = window.setTimeout(() => (draggedWork = null), 1000);
}

/**
 * A Work dragged from the Vault browser and dropped in the text: `dropped` is told which Work
 * (its ID) and where in the text it was dropped, to include it there. Other drops are left alone.
 */
export function workDrops(dropped: (work: string, pos: number) => void): Extension {
  const workOf = (e: DragEvent) => (e.dataTransfer?.types.includes(WORK_DRAG) ? e.dataTransfer.getData(WORK_DRAG) : "") || draggedWork;
  return EditorView.domEventHandlers({
    dragstart() {
      draggedWork = null; // text dragged in the editor, not a Work
      return false;
    },
    dragover(event) {
      if (!draggedWork &&!event.dataTransfer?.types.includes(WORK_DRAG)) return false;
      event.preventDefault(); // it may be dropped here
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      return false; // the drop cursor still follows the mouse
    },
    drop(event, view) {
      const work = workOf(event);
      if (!work) return false;
      event.preventDefault();
      draggedWork = null;
      dropped(work, view.posAtCoords({ x: event.clientX, y: event.clientY }, false));
      return true;
    },
  });
}

/** The Inclusions shown, each where its character is now, for each value of the field: made when first asked. */
const placed = new WeakMap<Shown, InclusionView[]>();

/** The Inclusions the editor shows now, each where its character is now. */
export function inclusionsOf(state: EditorState): InclusionView[] {
  const shown = state.field(shownField, false);
  if (!shown) return [];
  let views = placed.get(shown);
  if (!views) {
    views = shown.views.every((v, i) => v.at === shown.at[i]) ? shown.views : shown.views.map((v, i) => (v.at === shown.at[i] ? v : { ...v, at: shown.at[i] }));
    placed.set(shown, views);
  }
  return views;
}

/**
 * An Inclusion as the Work including it reads it: its text written so its Paragraphs end as that
 * Work's do (`atLine`), then each Annotation printed on it (nested ones after the one they're on)
 * as the Footnote it prints as. `end`: where its own text ends; `notes`: where each Annotation is,
 * and whether the including Work made it (`mine`).
 */
export function printedInclusion(v: InclusionView, atLine: boolean): { text: string; end: number; notes: { from: number; to: number; mine: boolean }[] } {
  let text = asParagraphs(v.text, v.paragraphs === "line", atLine);
  const end = text.length;
  const notes: { from: number; to: number; mine: boolean }[] = [];
  const walk = (list: NoteShown[]) => {
    for (const n of list) {
      const printed = `\n#footnote[${n.body}]`;
      notes.push({ from: text.length, to: text.length + printed.length, mine: n.mine });
      text += printed;
      walk(n.notes);
    }
  };
  walk(v.annotations);
  return { text, end, notes };
}

/**
 * A stretch of the reader text (`readerOf`): the Work's own text, starting at `at` in the editor,
 * or text an Inclusion shows (`inclusion`), whose character is at `at`. `mine`: an Annotation the
 * Work made on the Inclusion, whose words are its own rather than included ones.
 */
export type ReaderPiece = { from: number; to: number; at: number; inclusion: { work: string | null; label: string } | null; mine?: boolean };

/** The reader text, with where each stretch of it is in the editor, and where its Paragraphs end (paragraphs.ts). */
export type Reader = { text: string; pieces: ReaderPiece[]; paragraphs: Paragraphs };

/**
 * Some of the editor's text as a reader sees it (what the counts and Prose stats read), piece by
 * piece: each Inclusion's character replaced by its text, and the Annotations printed on it after
 * it, as the Footnotes they print as.
 */
export function readerOf(state: EditorState, from = 0, to = state.doc.length): Reader {
  return readerOfText(state.doc, inclusionsOf(state), atEveryLine(state), from, to);
}

/** `readerOf` for a text with Inclusions `shown`, its Paragraphs ending at every line ending if `atLine`. */
export function readerOfText(doc: Text, shown: readonly InclusionView[], atLine: boolean, from = 0, to = doc.length): Reader {
  const views = shown.filter((v) => v.at >= from && v.at < to && !v.missing).sort((a, b) => a.at - b.at);
  let text = "";
  const pieces: ReaderPiece[] = [];
  const own = (a: number, b: number) => {
    // An Inclusion's character not shown (missing, or not yet known) is left out.
    let at = a;
    for (const part of doc.sliceString(a, b).split(INCLUSION)) {
      if (part) pieces.push({ from: text.length, to: text.length + part.length, at, inclusion: null });
      text += part;
      at += part.length + 1;
    }
  };
  const put = (s: string, v: InclusionView, mine = false) => {
    if (s) pieces.push({ from: text.length, to: text.length + s.length, at: v.at, inclusion: { work: v.work, label: v.label }, ...(mine ? { mine } : {}) });
    text += s;
  };
  let at = from;
  for (const v of views) {
    own(at, v.at);
    const printed = printedInclusion(v, atLine);
    put(printed.text.slice(0, printed.end), v);
    for (const n of printed.notes) put(printed.text.slice(n.from, n.to), v, n.mine);
    at = v.at + 1;
  }
  own(at, to);
  return { text, pieces, paragraphs: atLine ? "line" : "blank" };
}

/**
 * Where a place in the editor is in the reader text (the other way to Prose stats' `placeOf`): the
 * reader text of the first character at or after it. An Inclusion's character stands for its
 * text and the Annotations on it, so selecting the character selects them all.
 */
export function readerAt(reader: Reader, pos: number): number {
  for (const p of reader.pieces) {
    if (p.inclusion) {
      if (pos <= p.at) return p.from;
    } else if (pos < p.at + (p.to - p.from)) return p.from + Math.max(0, pos - p.at);
  }
  return reader.text.length;
}

/**
 * Where to put a new Inclusion so it's on a line of its own, near `pos`: the text to insert, where
 * to insert it, and where its character ends up.
 */
export function placeInclusion(doc: Text, pos: number): { from: number; insert: string; at: number } {
  const line = doc.lineAt(pos);
  if (line.from === line.to) return { from: pos, insert: INCLUSION, at: pos };
  if (pos === line.from) return { from: pos, insert: INCLUSION + "\n", at: pos };
  return { from: line.to, insert: "\n" + INCLUSION, at: line.to + 1 };
}
