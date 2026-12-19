// The Formatted view: Typst markup hidden and shown as formatting, except where the cursor is.
// `*` and `_` show again while the cursor is inside that stretch of text; a heading's `=` signs
// while the cursor is on its line. Only how the text looks changes: the text, its positions and
// everything sent to the History stay exactly as in the Raw view.

import { type ChangeSpec, EditorState, type Extension, Facet, MapMode, type Text, StateEffect, StateField, Transaction } from "@codemirror/state";
import { fromHistory } from "./sync";
import { Decoration, type DecorationSet, EditorView, hoverTooltip, keymap, ViewPlugin, type ViewUpdate, WidgetType } from "@codemirror/view";
import { Prec, RangeSet } from "@codemirror/state";
import { parseMarkup, type Span } from "./markup";
import { callAt, type Call, ElementChip, elementsFacet, type ElementInfo } from "./elements";
import { withKey } from "./keys";
import { footnoteText, includedNoteCount, numberFootnotes, type FootnoteSpan } from "./footnotes";
import { inclusionsOf } from "./inclusions";
import { atEveryLine } from "./paragraphview";

/** Where the paragraph around `from`..`to` starts and ends (blank lines separate paragraphs). */
export function paragraphAround(doc: Text, from: number, to: number): [number, number] {
  let start = doc.lineAt(from);
  while (start.number > 1) {
    const before = doc.line(start.number - 1);
    if (before.text.trim() === "") break;
    start = before;
  }
  let end = doc.lineAt(to);
  while (end.number < doc.lines) {
    const after = doc.line(end.number + 1);
    if (after.text.trim() === "") break;
    end = after;
  }
  return [start.from, end.to];
}

/** A span's positions moved along with an edit elsewhere in the text. */
function mapSpan(span: Span, map: (pos: number) => number): Span {
  const moved = { ...span, from: map(span.from), to: map(span.to) } as Span;
  if ("mark" in moved) moved.mark = [map(moved.mark[0]), map(moved.mark[1])];
  if ("open" in moved) {
    moved.open = [map(moved.open[0]), map(moved.open[1])];
    moved.close = [map(moved.close[0]), map(moved.close[1])];
  }
  return moved;
}

/**
 * The markup in the whole text, kept up to date by parsing again only the paragraphs an edit
 * touched; all of it again when where the Work's Paragraphs end changes (paragraphview.ts).
 */
const spansField = StateField.define<Span[]>({
  create: (state) => parseMarkup(state.doc.toString(), 0, atEveryLine(state)),
  update(spans, tr) {
    const atLine = atEveryLine(tr.state);
    if (atLine !== atEveryLine(tr.startState)) return parseMarkup(tr.state.doc.toString(), 0, atLine);
    if (!tr.docChanged) return spans;
    let from = Infinity;
    let to = -Infinity;
    let firstA = Infinity;
    let lastA = -Infinity;
    tr.changes.iterChangedRanges((fromA, toA, fromB, toB) => {
      from = Math.min(from, fromB);
      to = Math.max(to, toB);
      firstA = Math.min(firstA, fromA);
      lastA = Math.max(lastA, toA);
    });
    const doc = tr.state.doc;
    const [start, end] = paragraphAround(doc, from, to);
    // Everything between the first change and the last is parsed again. Spans before it stay
    // where they are, and those after it move by how much the text grew: worked out directly,
    // since mapping each one through a transaction with thousands of changes (a Replace all)
    // would take seconds.
    const delta = tr.changes.newLength - tr.changes.length;
    // Already in order: what ends before `start`, what was read again in start..end, and
    // what begins after `end` (`spans` and `parseMarkup` are both sorted).
    const before: Span[] = [];
    const after: Span[] = [];
    for (const s of spans) {
      if (s.to < firstA) {
        if (s.to < start) before.push(s);
      } else if (s.from > lastA) {
        const moved = delta === 0 ? s : mapSpan(s, (pos) => pos + delta);
        if (moved.from > end) after.push(moved);
      }
    }
    return before.concat(parseMarkup(doc.sliceString(start, end), start, atLine), after);
  },
});

// ---- A Story element's brackets: hidden, kept, and removed with its command ----

/** Where a Story element's `#`, `[` and `]` are. */
export type Pair = { hash: number; open: number; close: number };

const NO_PAIRS: Pair[] = [];

/** A span whose decorations can reach past the line it starts on, and how far they reach. */
type LongSpan = { span: Span; reach: number };

/** What the Formatted view works out once for a set of spans (and the Story elements the Work has). */
type SpanInfo = {
  elements: ElementInfo[];
  pairs: Pair[];
  /** Every Footnote, in the order they start. */
  footnotes: FootnoteSpan[];
  /** Spans that can reach into a visible range from a line before it. */
  long: LongSpan[];
  /** A Story element's `[` and `]`, in order, for hiding in view. */
  brackets: number[];
  bracketSet: Set<number>;
  /** The Story element call each code span starts, where it is one. */
  calls: Map<number, Call>;
};

const recognised = new WeakMap<Span[], SpanInfo>();

/** What the Formatted view knows about a state's spans; worked out once per spans array. */
function infoOf(state: EditorState): SpanInfo | null {
  // (A state without the Formatted view, such as the Raw view's just before switching back:
  // there's no markup to read in it.)
  const spans = state.field(spansField, false);
  if (!spans) return null;
  const elements = state.facet(elementsFacet);
  const known = recognised.get(spans);
  if (known && known.elements === elements) return known;
  const pairs: Pair[] = [];
  const footnotes: FootnoteSpan[] = [];
  const long: LongSpan[] = [];
  const calls = new Map<number, Call>();
  const doc = state.doc;
  for (const span of spans) {
    let reach = span.to;
    // A Footnote's brackets are kept the same way (formatted.ts shows them itself).
    if (span.kind === "footnote") {
      footnotes.push(span);
      pairs.push({ hash: span.open[0], open: span.open[1] - 1, close: span.close[0] });
    } else if (span.kind === "code") {
      const call = callAt(doc, span.from, span.to, elements);
      if (call) {
        calls.set(span.from, call);
        if (call.close) pairs.push({ hash: call.from, open: call.head[1] - 1, close: call.close[0] });
        if (call.close && call.info.shownAs === "block" && call.info.inWork) reach = Math.max(reach, doc.lineAt(call.close[0]).to);
      }
    }
    if (reach > doc.lineAt(span.from).to) long.push({ span, reach });
  }
  footnotes.sort((a, b) => a.from - b.from);
  const notes = new Set(footnotes.map((f) => f.open[1] - 1));
  const brackets = pairs.filter((p) => !notes.has(p.open)).flatMap((p) => [p.open, p.close]).sort((a, b) => a - b);
  const info: SpanInfo = {
    elements,
    pairs: pairs.length === 0 ? NO_PAIRS : pairs,
    footnotes,
    long,
    brackets,
    bracketSet: new Set(brackets),
    calls,
  };
  recognised.set(spans, info);
  return info;
}

/** The Story elements with a body written in the text now, as Pairs. */
function recognized(state: EditorState): Pair[] {
  return infoOf(state)?.pairs ?? NO_PAIRS;
}

/** Was the character at `pos` deleted by these changes? */
const deleted = (tr: Transaction, pos: number) => tr.changes.mapPos(pos, 1, MapMode.TrackAfter) === null;

/**
 * The brackets of every Story element, followed through edits. Remembered even while its
 * command is half renamed or half deleted (`#block-te[`), so the brackets stay hidden and are
 * removed with the command's `#`. A pair is let go when any of its three characters goes or
 * the command stops looking like one.
 */
const pairsField = StateField.define<Pair[]>({
  create: () => [],
  update(pairs, tr) {
    if (!tr.docChanged) return pairs;
    const all = [...pairs, ...recognized(tr.startState)];
    const doc = tr.newDoc;
    const kept: Pair[] = [];
    const seen = new Set<number>();
    for (const p of all) {
      if (deleted(tr, p.hash) || deleted(tr, p.open) || deleted(tr, p.close)) continue;
      const hash = tr.changes.mapPos(p.hash, 1);
      const open = tr.changes.mapPos(p.open, 1);
      const close = tr.changes.mapPos(p.close, 1);
      const ok = doc.sliceString(hash, hash + 1) === "#" && doc.sliceString(open, open + 1) === "["
        && doc.sliceString(close, close + 1) === "]" && /^[a-z0-9-]*$/.test(doc.sliceString(hash + 1, open));
      if (ok && !seen.has(open)) {
        seen.add(open);
        kept.push({ hash, open, close });
      }
    }
    return kept;
  },
});

const merged = new WeakMap<Pair[], WeakMap<Pair[], Pair[]>>();

/** Every Story element's brackets in a state: the ones followed, and any just written. */
export function pairsIn(state: EditorState): Pair[] {
  const kept = state.field(pairsField, false) ?? NO_PAIRS;
  const fresh = recognized(state);
  let byFresh = merged.get(kept);
  if (!byFresh) merged.set(kept, byFresh = new WeakMap());
  const known = byFresh.get(fresh);
  if (known) return known;
  const seen = new Set(kept.map((p) => p.open));
  const pairs = [...kept];
  for (const p of fresh) {
    if (seen.has(p.open)) continue;
    seen.add(p.open);
    pairs.push(p);
  }
  byFresh.set(fresh, pairs);
  return pairs;
}

/**
 * The Author's typing and deleting never takes a Story element's bracket on its own, and
 * deleting its command's `#` takes both brackets with it (the text inside stays). Changes from
 * the History, undo, cuts, pastes and Moves pass untouched: they have their own rules.
 */
const keepBrackets = EditorState.transactionFilter.of((tr) => {
  if (!tr.docChanged || tr.annotation(fromHistory)) return tr;
  const typed = tr.isUserEvent("input") && !tr.isUserEvent("input.paste") && !tr.isUserEvent("input.drop");
  const removed = tr.isUserEvent("delete") && !tr.isUserEvent("delete.cut");
  if (!typed && !removed) return tr;
  const keep = new Set<number>();
  const also: number[] = [];
  for (const p of pairsIn(tr.startState)) {
    if (deleted(tr, p.hash)) {
      for (const b of [p.open, p.close]) if (!deleted(tr, b)) also.push(b);
    } else {
      for (const b of [p.open, p.close]) if (deleted(tr, b)) keep.add(b);
    }
  }
  if (keep.size === 0 && also.length === 0) return tr;
  // The same changes, with the kept brackets cut out of what they delete.
  const specs: ChangeSpec[] = [];
  tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => {
    let start = fromA;
    let text = inserted.toString();
    for (const k of [...keep].filter((k) => k >= fromA && k < toA).sort((a, b) => a - b)) {
      if (k > start || text) specs.push({ from: start, to: k, insert: text });
      text = "";
      start = k + 1;
    }
    if (toA > start || text) specs.push({ from: start, to: toA, insert: text });
  });
  for (const b of also) specs.push({ from: b, to: b + 1 });
  const changes = tr.startState.changes(specs);
  return {
    changes,
    selection: { anchor: changes.mapPos(tr.startState.selection.main.from, 1) },
    userEvent: tr.annotation(Transaction.userEvent),
    scrollIntoView: true,
  };
});

/** Shows a dash or an ellipsis in place of `--`, `---` or `...`. */
class Glyph extends WidgetType {
  constructor(readonly glyph: string) {
    super();
  }
  eq(other: Glyph) {
    return other.glyph === this.glyph;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-tp-glyph";
    el.textContent = this.glyph;
    return el;
  }
}

/**
 * A Footnote's marker: the whole Footnote folded into its number, or, while the cursor is in it,
 * the number before its text. The number is the editor's (footnotes.ts), not the printed one.
 */
class FootnoteMark extends WidgetType {
  constructor(readonly number: number, readonly folded: boolean) {
    super();
  }
  eq(other: FootnoteMark) {
    return other.number === this.number && other.folded === this.folded;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = this.folded ? "cm-tp-footnote-mark" : "cm-tp-footnote-mark cm-tp-footnote-open";
    el.textContent = String(this.number);
    el.setAttribute("aria-label", `Footnote ${this.number}`);
    return el;
  }
  ignoreEvent() {
    return false;
  }
}

/** Where an open Footnote's text ends (its `]`, never shown). */
class FootnoteEnd extends WidgetType {
  eq() {
    return true;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-tp-footnote-end";
    el.setAttribute("aria-hidden", "true");
    return el;
  }
}
const footnoteEnd = Decoration.replace({ widget: new FootnoteEnd() });
const footnoteBody = Decoration.mark({ class: "cm-tp-footnote" });

/** Stretches of text to show even inside a folded Footnote (Find's current match): the Footnote opens. */
export const keepOpen = Facet.define<[number, number][], [number, number][]>({ combine: (values) => values.flat() });

type InclusionViews = ReturnType<typeof inclusionsOf>;
const NO_INCLUSIONS: InclusionViews = [];
const numbersByFootnotes = new WeakMap<FootnoteSpan[], WeakMap<InclusionViews, Map<number, number>>>();

/** The editor's number for each of the Work's Footnotes (by where it starts), counting its Inclusions'. */
function footnoteNumbers(state: EditorState, footnotes: FootnoteSpan[]): Map<number, number> {
  const views = inclusionsOf(state);
  const key = views.length === 0 ? NO_INCLUSIONS : views;
  let byViews = numbersByFootnotes.get(footnotes);
  if (!byViews) numbersByFootnotes.set(footnotes, byViews = new WeakMap());
  const known = byViews.get(key);
  if (known) return known;
  const others = key.map((v) => ({ at: v.at, count: includedNoteCount(v) }));
  const numbers = numberFootnotes(footnotes, others);
  byViews.set(key, numbers);
  return numbers;
}

const hide = Decoration.replace({});
const mark = (cls: string) => Decoration.mark({ class: cls });
const styles = {
  strong: mark("cm-tp-strong"),
  emph: mark("cm-tp-emph"),
  raw: mark("cm-tp-raw"),
  comment: mark("cm-tp-comment"),
  code: mark("cm-tp-code"),
  label: mark("cm-tp-label"),
  math: mark("cm-tp-math"),
  link: mark("cm-tp-link"),
  list: mark("cm-tp-list"),
  linebreak: mark("cm-tp-linebreak"),
  delimiter: mark("cm-tp-delimiter"),
};
const headingLines = [1, 2, 3, 4, 5, 6].map((level) => Decoration.line({ class: `cm-tp-h cm-tp-h${level}` }));
/** A line inside a block Story element (an epigraph, a letter). */
const blockLine = Decoration.line({ class: "cm-tp-block" });

/** The index of the first value in a sorted array that is at least `value`. */
function firstAtLeast(sorted: readonly number[], value: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid] < value) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The index of the first span in `spans` (sorted by `from`) whose start is at least `pos`. */
function firstSpanFrom(spans: readonly Span[], pos: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The decorations for `visible` in `state`, given where the cursor and selections are; and the
 * Footnotes' markers, which the cursor steps over whole (`atomic`).
 */
export function decorationsIn(state: EditorState, visible: readonly { from: number; to: number }[]): { decorations: DecorationSet; atomic: DecorationSet } {
  const spans = state.field(spansField);
  const info = infoOf(state)!;
  const ranges = state.selection.ranges;
  const touched = (from: number, to: number) => ranges.some((r) => r.from <= to && r.to >= from);
  const onLine = (pos: number) => {
    const line = state.doc.lineAt(pos);
    return ranges.some((r) => r.from <= line.to && r.to >= line.from);
  };
  const kept = state.facet(keepOpen);
  // Footnotes: folded into their number unless the cursor is in (or right next to) one. Nothing
  // inside a folded one is decorated: it's all under its marker.
  const footnotes = info.footnotes;
  const numbers = footnotes.length ? footnoteNumbers(state, footnotes) : new Map<number, number>();
  const folded: [number, number][] = [];
  const foldedFrom = new Set<number>();
  let cover: [number, number] | null = null;
  for (const f of footnotes) {
    // Footnotes are in order and nest only inside one another: a folded one covers all that start in it.
    if (cover && f.from > cover[1]) cover = null;
    if (cover && f.from >= cover[0] && f.to <= cover[1]) continue;
    if (touched(f.from, f.to) || kept.some(([a, b]) => a > f.open[0] && b < f.to)) continue;
    folded.push([f.from, f.to]);
    foldedFrom.add(f.from);
    cover = [f.from, f.to];
  }
  // `folded` holds Footnotes that do not overlap, in order: the last one starting at or before a place decides it.
  const underFold = (from: number, to: number) => {
    let lo = 0;
    let hi = folded.length - 1;
    let at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (folded[mid][0] <= from) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    if (at === -1) return false;
    const [a, b] = folded[at];
    return to <= b && !(from === a && to === b);
  };
  const decos = [];
  const atomic: ReturnType<typeof footnoteEnd.range>[] = [];
  const paint = (span: Span) => {
    if (underFold(span.from, span.to)) return;
    const near = touched(span.from, span.to);
    switch (span.kind) {
      case "footnote": {
        const number = numbers.get(span.from) ?? 0;
        if (foldedFrom.has(span.from)) {
          const mark = Decoration.replace({ widget: new FootnoteMark(number, true) }).range(span.from, span.to);
          decos.push(mark);
          atomic.push(mark);
          break;
        }
        const head = Decoration.replace({ widget: new FootnoteMark(number, false) }).range(span.open[0], span.open[1]);
        decos.push(head);
        atomic.push(head);
        if (span.close[0] > span.open[1]) decos.push(footnoteBody.range(span.open[1], span.close[0]));
        const end = footnoteEnd.range(span.close[0], span.close[1]);
        decos.push(end);
        atomic.push(end);
        break;
      }
      case "heading": {
        decos.push(headingLines[Math.min(span.level, 6) - 1].range(state.doc.lineAt(span.from).from));
        if (span.mark[1] > span.mark[0]) {
          decos.push((onLine(span.from) ? styles.delimiter : hide).range(span.mark[0], span.mark[1]));
        }
        break;
      }
      case "strong":
      case "emph":
      case "raw": {
        if (span.close[0] > span.open[1]) decos.push(styles[span.kind].range(span.open[1], span.close[0]));
        for (const [a, b] of [span.open, span.close]) {
          if (b > a) decos.push((near ? styles.delimiter : hide).range(a, b));
        }
        break;
      }
      case "escape":
        if (!near) decos.push(hide.range(span.from, span.from + 1));
        break;
      case "glyph":
        if (!near) decos.push(Decoration.replace({ widget: new Glyph(span.glyph) }).range(span.from, span.to));
        break;
      case "code": {
        // A Story element: its command as a chip (as written, and editable, while the cursor
        // is in the element), a block's lines set apart. Its brackets are never shown here:
        // they're hidden below, with every pair's.
        if (span.to - span.from === 1 && info.bracketSet.has(span.from)) break; // a closing `]`: hidden
        const call = info.calls.get(span.from) ?? null;
        if (!call) {
          decos.push(styles.code.range(span.from, span.to));
          break;
        }
        const command = call.close ? call.head[1] - 1 : call.head[1]; // without its `[`
        const end = call.close?.[1] ?? call.head[1];
        if (touched(call.from, end)) {
          decos.push(styles.code.range(call.from, command));
        } else {
          decos.push(Decoration.replace({ widget: new ElementChip(call.info, call.close === null) }).range(call.from, command));
        }
        if (call.info.shownAs === "block" && call.info.inWork && call.close) {
          const first = state.doc.lineAt(call.head[0]).number;
          const last = state.doc.lineAt(call.close[0]).number;
          for (let n = first; n <= last; n++) decos.push(blockLine.range(state.doc.line(n).from));
        }
        break;
      }
      default:
        if (span.to > span.from) decos.push(styles[span.kind].range(span.from, span.to));
    }
  };
  for (const { from: top, to: bottom } of visible) {
    const start = state.doc.lineAt(top).from;
    // The spans that start on or after the first line in view: binary search over the sorted spans.
    for (let i = firstSpanFrom(spans, start); i < spans.length && spans[i].from <= bottom; i++) {
      if (spans[i].to >= top) paint(spans[i]);
    }
    // Those that start on a line before it and reach into it: a short list, checked separately.
    for (const { span, reach } of info.long) {
      if (span.from >= start || reach < top) continue;
      paint(span);
    }
    // Every Story element's `[` and `]` in view: never shown in the Formatted view. (A Footnote's are
    // shown its own way, by its span above.)
    for (let i = firstAtLeast(info.brackets, top); i < info.brackets.length && info.brackets[i] <= bottom; i++) {
      const b = info.brackets[i];
      if (!underFold(b, b + 1)) decos.push(hide.range(b, b + 1));
    }
  }
  return { decorations: Decoration.set(decos, true), atomic: Decoration.set(atomic, true) };
}

/** The decorations for what's on screen in a view. */
function decorate(view: EditorView): { decorations: DecorationSet; atomic: DecorationSet } {
  return decorationsIn(view.state, view.visibleRanges);
}

/**
 * Backspace right after a Footnote, or Delete right before one, selects it whole first; the
 * next press deletes it. (Its brackets are never taken on their own, see `keepBrackets`.)
 */
function selectFootnote(forward: boolean) {
  return (view: EditorView) => {
    const sel = view.state.selection.main;
    const footnotes = infoOf(view.state)?.footnotes;
    if (!sel.empty || !footnotes) return false;
    const f = footnotes.filter((s) => (forward ? s.from === sel.head : s.to === sel.head)).pop();
    if (!f) return false;
    view.dispatch({ selection: { anchor: f.from, head: f.to }, scrollIntoView: true });
    return true;
  };
}
const footnoteKeys = Prec.high(keymap.of([
  { key: "Backspace", run: selectFootnote(false) },
  { key: "Delete", run: selectFootnote(true) },
]));

/** Asks for the decorations to be worked out again (when the pointer is let go). */
const refresh = StateEffect.define<null>();

const formatting = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    /** The Footnotes' markers: the cursor steps over each whole. */
    atomic: DecorationSet = RangeSet.empty;
    /**
     * Is a mouse button (or a finger) down in the text? Then what's shown and hidden stays as
     * it is: markers appearing next to a selection that's being dragged would move the text
     * under the pointer, and the selection would end up somewhere other than meant.
     */
    pressed = false;
    private readonly down = (e: PointerEvent) => {
      if (e.isPrimary && e.button === 0) this.pressed = true;
    };
    private readonly up = () => {
      if (!this.pressed) return;
      this.pressed = false;
      this.view.dispatch({ effects: refresh.of(null) });
    };

    constructor(private readonly view: EditorView) {
      ({ decorations: this.decorations, atomic: this.atomic } = decorate(view));
      view.contentDOM.addEventListener("pointerdown", this.down);
      window.addEventListener("pointerup", this.up);
      window.addEventListener("pointercancel", this.up);
    }

    update(update: ViewUpdate) {
      const refreshed = update.transactions.some((tr) => tr.effects.some((e) => e.is(refresh)));
      const elementsChanged = update.startState.facet(elementsFacet) !== update.state.facet(elementsFacet)
        || atEveryLine(update.startState) !== atEveryLine(update.state);
      // An Inclusion's Footnotes count in the numbering.
      const included = inclusionsOf(update.startState) !== inclusionsOf(update.state)
        || update.startState.facet(keepOpen) !== update.state.facet(keepOpen);
      if (update.docChanged || update.viewportChanged || refreshed || elementsChanged || included || (update.selectionSet && !this.pressed)) {
        ({ decorations: this.decorations, atomic: this.atomic } = decorate(update.view));
      }
    }

    destroy() {
      this.view.contentDOM.removeEventListener("pointerdown", this.down);
      window.removeEventListener("pointerup", this.up);
      window.removeEventListener("pointercancel", this.up);
    }
  },
  {
    decorations: (plugin) => plugin.decorations,
    provide: (plugin) => EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? RangeSet.empty),
  },
);

const explained: Partial<Record<Span["kind"], string>> = {
  heading: "Heading: written with = at the start of the line (== for a level 2 heading, and so on).",
  strong: "Strong: written between *stars*",
  emph: "Emphasis: written between _underscores_",
  raw: "Raw text, shown as typed: written between `backticks`.",
  escape: "A character written with a backslash before it, so Typst doesn't read it as markup.",
  glyph: "Typed as -- (en dash), --- (em dash) or ... (ellipsis).",
  linebreak: "A line break: a backslash at the end of a line.",
  code: "Typst code, used as typed.",
  footnote: "A Footnote: written as #footnote[its text]. The number is the editor's; the Page preview shows the printed one.",
  label: "A label or a reference to one.",
  math: "Math, written between $dollar signs$.",
};

/** On desktop, hovering over formatting says how it's written; over a folded Footnote, what it says. */
const tooltips = hoverTooltip((view, pos) => {
  const state = view.state;
  const spans = state.field(spansField);
  const footnotes = infoOf(state)?.footnotes ?? [];
  const note = footnotes.filter((f) => f.from <= pos && pos <= f.to).pop();
  if (note && !state.selection.ranges.some((r) => r.from <= note.to && r.to >= note.from)) {
    return {
      pos: note.from,
      end: note.to,
      above: true,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "cm-tp-tooltip cm-tp-footnote-tooltip";
        const number = footnoteNumbers(state, footnotes).get(note.from) ?? 0;
        const text = footnoteText(state.doc.toString(), note);
        dom.textContent = `${number}. ${text || "(an empty Footnote)"}`;
        return { dom };
      },
    };
  }
  const span = [...spans].reverse().find((s) => s.from <= pos && pos <= s.to && explained[s.kind] && (s.kind !== "footnote" || pos <= s.open[1]));
  if (!span) return null;
  return {
    pos: span.from,
    end: span.to,
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "cm-tp-tooltip";
      // Strong and emphasis name their keys (whatever the Author made them).
      const text = explained[span.kind]!;
      dom.textContent = span.kind === "strong" || span.kind === "emph" ? `${withKey(text, span.kind)}.` : text;
      return { dom };
    },
  };
}, { hoverTime: 600 });

/** The Formatted view, as an editor extension (the Raw view is simply without it). */
export function formattedView(): Extension {
  const desktop = window.matchMedia("(hover: hover)").matches;
  return [spansField, pairsField, keepBrackets, formatting, footnoteKeys, desktop ? tooltips : []];
}

/** The markup in a state's text, if it's in the Formatted view (null in the Raw view). */
export function markupSpans(state: EditorState): Span[] | null {
  return state.field(spansField, false) ?? null;
}

/** What reading a text as the Formatted view shows it needs, without an editor (find.ts `readingOfText`). */
export const readingFields = [spansField, pairsField];

/** For tests: the brackets' field and filter, which need the spans' field before them. */
export const bracketsForTests = [spansField, pairsField, keepBrackets];

/** For tests: the field that holds the followed bracket pairs. */
export const pairsForTests = pairsField;

/** For tests: the field that holds the spans. */
export const spansForTests = spansField;
