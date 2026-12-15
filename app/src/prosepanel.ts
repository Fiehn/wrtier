// The Prose stats tab (GLOSSARY.md): offered in the side panel while the Work in front has the
// Prose stats Mod. It shows, for the whole Work, the Chapter the cursor is in, or the selection:
// the words used most, the Echoes, the Repeated phrases and the sentences (prosestats.ts).
//
// Picking a word, an Echo, a phrase or an opening highlights each of its places in the editor
// (prosemod.ts), the one it's at more strongly, and ‹ › go from one to the next; the editor
// scrolls there, leaving the cursor where it was, so the selection being looked at stays. "3 of
// 61" puts the cursor there. A place in an Inclusion's text is on its character, which says so.
//
// Drawn again a moment after the Work settles (settling.ts), and only while the tab is shown:
// hidden, it catches up when shown. While something is picked, its list keeps its order (counts
// change, places don't jump); the list is sorted again when something else is picked. Which stretch it covers, whether common words show and
// which sections are open are this Device's (local storage).

import type { EditorView } from "@codemirror/view";
import { EditorView as View } from "@codemirror/view";
import { entriesIn, itemAt, type IncludedEntry } from "./chapters";
import { isEnglish } from "./dialoguemod";
import { dismissedRanges } from "./marks";
import type { ModSettings } from "./bindings/ModSettings";
import { hasHighlight, setHighlight, statsFor } from "./prosemod";
import { hideSetting, hiddenWords, isWordLike, placeAt, placeSpan, PROSE, windowOf, type Echo, type Place, type Stats } from "./prosestats";

export type Scope = "work" | "chapter" | "selection";

export type ProsePanelHooks = {
  /** The Work in front's editor, and its ID, if a Work is in front. */
  view(): EditorView | null;
  work(): string | null;
  /** Its language (from its Preamble) and its Mods' settings. */
  language(): string;
  settings(): ModSettings;
  /** Sets one of its settings for the Work in front ("" unsets it). */
  setSetting(key: string, value: string): void;
  /** Its Inclusions, as the Chapter list counts them. */
  includedOf(): IncludedEntry[];
};

type ListName = "words" | "echoes" | "phrases" | "openings";
type Picked = { list: ListName; key: string; at: number; form?: string };

/** How long after the Work settles it's worked out again (on top of the settling's own pause). */
const AFTER_SETTLED_MS = 500;
const CURSOR_MS = 300;
const PAGE = 40;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(text: string, className: string, run: () => void, title?: string): HTMLButtonElement {
  const b = el("button", className, text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", run);
  return b;
}

const n = (x: number) => x.toLocaleString();

function remembered(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // not remembered, then: no harm done
  }
}

/** The Echoes less their places dismissed in the editor (an Echo needs two left). */
function undismissed(stats: Stats, view: EditorView): Echo[] {
  const gone = dismissedRanges(view.state, `${PROSE}/echo`);
  if (gone.length === 0) return stats.echoes;
  return stats.echoes
    .map((e) => ({ ...e, at: e.at.filter((i) => {
      const p = placeAt(stats, i);
      return p.included || !gone.some(([a, b]) => a < p.to && b > p.from);
    }) }))
    .filter((e) => e.at.length >= 2);
}

export class ProsePanel {
  private visible = false;
  private scope: Scope;
  private showCommon: boolean;
  private stats: Stats | null = null;
  /** What the stats are of: "Work", "Chapter: …", "Selection". */
  private covers = "";
  private note = "";
  private picked: Picked | null = null;
  /** The order of the list something is picked in, as it was when it was picked. */
  private frozen: { list: ListName; keys: string[] } | null = null;
  private shown: Record<ListName, number> = { words: PAGE, echoes: PAGE, phrases: PAGE, openings: PAGE };
  private timer: number | undefined;
  private cursorTimer: number | undefined;
  /** The stretch the stats were worked out for (the Chapter, or the selection), to see whether a cursor move changes it. */
  private range = "";
  private runs = 0;
  /** The last text selected, while the stats are of the selection. */
  private lastSelection: { from: number; to: number } | null = null;

  constructor(private readonly root: HTMLElement, private readonly hooks: ProsePanelHooks) {
    const scope = remembered("prose-scope");
    this.scope = scope === "chapter" || scope === "selection" ? scope : "work";
    this.showCommon = remembered("prose-common") === "shown";
  }

  setVisible(visible: boolean) {
    const was = this.visible;
    this.visible = visible;
    if (visible && !was) void this.refresh();
    if (!visible) this.unhighlight();
  }

  /** Another Work came to the front. */
  workChanged() {
    this.picked = null;
    this.frozen = null;
    this.stats = null;
    this.lastSelection = null;
    this.shown = { words: PAGE, echoes: PAGE, phrases: PAGE, openings: PAGE };
    if (this.visible) void this.refresh();
  }

  /** The Work in front settled after a change: worked out again a moment later. */
  settled() {
    if (!this.visible) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.refresh(), AFTER_SETTLED_MS);
  }

  /** The cursor or selection moved: the Chapter or the selection may be another one now. */
  cursorMoved() {
    if (!this.visible || this.scope === "work") return;
    clearTimeout(this.cursorTimer);
    this.cursorTimer = window.setTimeout(() => {
      if (this.rangeKey() !== this.range) void this.refresh();
    }, CURSOR_MS);
  }

  /** Its settings changed (a Hidden word, the Echoes' window). */
  settingsChanged() {
    if (this.visible) void this.refresh();
  }

  /** The stretch of the editor's text the stats are of, and what it's called; null if there's none (no selection). */
  private target(view: EditorView): { from: number; to: number; covers: string } | null {
    const { state } = view;
    if (this.scope === "selection") {
      const { from, to } = state.selection.main;
      if (from !== to) {
        this.lastSelection = { from, to };
        return { from, to, covers: "The selection" };
      }
      // Clicked away (or put the cursor on a place from here): the selection it was of stays.
      const last = this.lastSelection;
      if (!last || last.to > state.doc.length) return null;
      return { ...last, covers: "The text last selected" };
    }
    if (this.scope === "chapter") {
      const items = entriesIn(state.doc.toString(), this.hooks.includedOf());
      if (items.length === 0) return { from: 0, to: state.doc.length, covers: "The Work (it has no Chapters)" };
      const i = itemAt(items, state.selection.main.head);
      if (i === -1) return { from: 0, to: items[0].from, covers: "Before the first Chapter" };
      const item = items[i];
      return { from: item.from, to: item.to, covers: `${item.kind === "part" ? "Part" : "Chapter"}: ${item.title}` };
    }
    return { from: 0, to: state.doc.length, covers: "The whole Work" };
  }

  private rangeKey(): string {
    const view = this.hooks.view();
    const t = view && this.target(view);
    return t ? `${t.from}-${t.to}` : "";
  }

  /** Works the stats out again and draws them. */
  async refresh() {
    clearTimeout(this.timer);
    if (!this.visible) return;
    const view = this.hooks.view();
    if (!view || !this.hooks.work()) {
      this.stats = null;
      this.root.replaceChildren(el("p", "muted", "Open a Work to see its Prose stats."));
      return;
    }
    const run = ++this.runs;
    const language = this.hooks.language();
    const settings = this.hooks.settings();
    const target = this.target(view);
    this.range = target ? `${target.from}-${target.to}` : "";
    if (!target) {
      this.stats = null;
      this.covers = "The selection";
      this.note = "Select some text to see its stats.";
      this.draw(view);
      return;
    }
    const doc = view.state.doc;
    // Taking a while (the first time, Harper reads every word): it says so.
    const slow = window.setTimeout(() => {
      if (run !== this.runs) return;
      this.note = isEnglish(language) ? "Reading the words with Harper… The first time, a long Work takes a few seconds." : "Reading the words…";
      this.draw(view);
    }, 400);
    let stats: Stats;
    try {
      stats = await statsFor(view.state, language, settings.work, this.showCommon, target.from, target.to);
    } catch (e) {
      if (run !== this.runs) return;
      this.root.replaceChildren(el("p", "dialog-error", `The Prose stats couldn't be worked out: ${String(e)}`));
      return;
    } finally {
      clearTimeout(slow);
    }
    // Typed or moved on meanwhile: the next run draws (typing ends in the Work settling again).
    if (run !== this.runs || this.hooks.view() !== view || view.state.doc !== doc) return;
    this.stats = { ...stats, echoes: undismissed(stats, view) };
    this.covers = target.covers;
    this.note = stats.common === "none"
      ? `There's no list of common words for this Work's language (${language}), so none are left out. Downloading its Dictionary (or updating it) in Settings brings one.`
      : "";
    this.draw(view);
  }

  // ---- Drawing ----

  private draw(view: EditorView) {
    const scroll = this.root.scrollTop;
    const parts: HTMLElement[] = [this.head(view)];
    if (this.note) parts.push(el("p", "muted prose-note", this.note));
    const stats = this.stats;
    if (stats) {
      parts.push(this.wordsSection(view, stats), this.echoesSection(view, stats), this.phrasesSection(view, stats), this.sentencesSection(view, stats));
      const hidden = this.hiddenLine();
      if (hidden) parts.push(hidden);
    }
    this.root.replaceChildren(...parts);
    this.root.scrollTop = scroll;
    this.highlight(view);
  }

  private head(view: EditorView): HTMLElement {
    const head = el("div", "prose-head");
    const scopes = el("div", "prose-scopes");
    scopes.setAttribute("role", "radiogroup");
    scopes.setAttribute("aria-label", "What the stats are of");
    const options: [Scope, string, string][] = [
      ["work", "Work", "The whole Work"],
      ["chapter", "Chapter", "The Chapter the cursor is in"],
      ["selection", "Selection", "The text selected"],
    ];
    for (const [scope, label, title] of options) {
      const b = button(label, "prose-scope", () => {
        if (this.scope === scope) return;
        this.scope = scope;
        remember("prose-scope", scope);
        this.pick(null, view);
        void this.refresh();
      }, title);
      b.setAttribute("role", "radio");
      b.setAttribute("aria-checked", String(this.scope === scope));
      scopes.append(b);
    }
    const common = el("label", "check prose-common");
    const box = el("input");
    box.type = "checkbox";
    box.checked = this.showCommon;
    box.addEventListener("change", () => {
      this.showCommon = box.checked;
      remember("prose-common", box.checked ? "shown" : "hidden");
      void this.refresh();
    });
    common.title = "Show common words (“the”, “she”, “was”) in the list of words used most";
    common.append(box, " Common words");
    head.append(scopes, common);
    const covers = el("p", "prose-covers");
    covers.textContent = this.stats ? `${this.covers}: ${n(this.stats.sentences.count)} sentences` : this.covers;
    const wrap = el("div");
    wrap.append(head, covers);
    return wrap;
  }

  /** A section, open or closed as this Device last left it. */
  private section(id: string, title: string, count: number | null): HTMLDetailsElement {
    const d = el("details", "prose-section");
    d.open = remembered(`prose-open-${id}`) !== "closed";
    d.addEventListener("toggle", () => remember(`prose-open-${id}`, d.open ? "open" : "closed"));
    const summary = el("summary");
    summary.append(title);
    if (count !== null) summary.append(" ", el("span", "prose-count", n(count)));
    d.append(summary);
    return d;
  }

  /** `items` in their order, or (while one of them is picked) in the order they had when it was picked. */
  private ordered<T>(list: ListName, items: T[], keyOf: (t: T) => string): T[] {
    if (!this.frozen || this.frozen.list !== list || this.picked?.list !== list) return items;
    const at = new Map(this.frozen.keys.map((k, i) => [k, i]));
    return [...items].sort((a, b) => (at.get(keyOf(a)) ?? Infinity) - (at.get(keyOf(b)) ?? Infinity));
  }

  private more(list: ListName, total: number, view: EditorView): HTMLElement | null {
    if (total <= this.shown[list]) return null;
    return button(`Show ${n(Math.min(PAGE, total - this.shown[list]))} more`, "prose-more", () => {
      this.shown[list] += PAGE;
      this.draw(view);
    });
  }

  private wordsSection(view: EditorView, stats: Stats): HTMLElement {
    const d = this.section("words", stats.english ? "Words used most" : "Words used most (each spelling)", stats.words.length);
    const words = this.ordered("words", stats.words, (w) => w.family);
    if (words.length === 0) d.append(el("p", "muted", "No words."));
    const top = stats.words[0]?.count ?? 1;
    const list = el("ol", "prose-list");
    for (const w of words.slice(0, this.shown.words)) {
      const li = el("li", "prose-item");
      const picked = this.picked?.list === "words" && this.picked.key === w.family;
      const row = this.row(w.family, w.count, top, picked, () => this.pick({ list: "words", key: w.family, at: 0 }, view));
      if (w.included > 0) row.title = `${n(w.included)} of them in Inclusions' text`;
      li.append(row);
      if (picked) {
        const detail = el("div", "prose-detail");
        if (w.forms.length > 1) {
          const forms = el("p", "prose-forms");
          for (const [form, count] of w.forms) {
            const on = this.picked?.form === form;
            const b = button(`${form} ${n(count)}`, `prose-form${on ? " on" : ""}`, () => this.pick({ list: "words", key: w.family, at: 0, form: on ? undefined : form }, view, true), on ? "Every form again" : `Only “${form}”`);
            forms.append(b);
          }
          detail.append(forms);
        }
        detail.append(this.stepper(view, this.placesOf(stats)), this.hideButton(w.family));
        li.append(detail);
      }
      list.append(li);
    }
    d.append(list);
    const more = this.more("words", words.length, view);
    if (more) d.append(more);
    return d;
  }

  private echoesSection(view: EditorView, stats: Stats): HTMLElement {
    const d = this.section("echoes", "Echoes", stats.echoes.length);
    d.append(el("p", "muted prose-explain", `The same ${stats.english ? "word, in any of its forms," : "word"} again within ${n(windowOf(this.hooks.settings().work))} words, in reading order.`));
    const echoes = this.ordered("echoes", stats.echoes, (e) => e.key);
    if (echoes.length === 0) d.append(el("p", "muted", "No Echoes."));
    const list = el("ol", "prose-list");
    for (const e of echoes.slice(0, this.shown.echoes)) {
      const li = el("li", "prose-item");
      const picked = this.picked?.list === "echoes" && this.picked.key === e.key;
      const row = button("", `prose-echo${picked ? " picked" : ""}`, () => this.pick({ list: "echoes", key: e.key, at: 0 }, view));
      row.setAttribute("aria-expanded", String(picked));
      row.append(this.echoContext(view, stats, e), el("span", "prose-times", e.at.length > 2 ? `×${e.at.length}` : `${e.gap} apart`));
      li.append(row);
      if (picked) {
        const detail = el("div", "prose-detail");
        detail.append(this.stepper(view, this.placesOf(stats)), this.hideButton(e.family));
        li.append(detail);
      }
      list.append(li);
    }
    d.append(list);
    const more = this.more("echoes", echoes.length, view);
    if (more) d.append(more);
    return d;
  }

  /** The text from an Echo's first place to its second, its words marked, the middle cut short. */
  private echoContext(view: EditorView, stats: Stats, e: Echo): HTMLElement {
    const span = el("span", "prose-context");
    const doc = view.state.doc;
    const [a, b] = [placeAt(stats, e.at[0]), placeAt(stats, e.at[1])];
    if (a.included || b.included || b.from < a.to) {
      span.append(el("mark", "prose-hit", e.forms.join(" … ")), a.included ? ` (in ${a.included})` : "");
      return span;
    }
    const before = doc.sliceString(Math.max(0, a.from - 24), a.from).replace(/^\S*\s/, "…").replace(/\s+/g, " ");
    let middle = doc.sliceString(a.to, b.from).replace(/\s+/g, " ");
    if (middle.length > 70) middle = `${middle.slice(0, 32).replace(/\s\S*$/, "")} … ${middle.slice(-32).replace(/^\S*\s/, "")}`;
    const after = doc.sliceString(b.to, Math.min(doc.length, b.to + 24)).replace(/\s\S*$/, "…").replace(/\s+/g, " ");
    span.append(before, el("mark", "prose-hit", doc.sliceString(a.from, a.to)), middle, el("mark", "prose-hit", doc.sliceString(b.from, b.to)), after);
    return span;
  }

  private phrasesSection(view: EditorView, stats: Stats): HTMLElement {
    const d = this.section("phrases", "Repeated phrases", stats.phrases.length);
    const phrases = this.ordered("phrases", stats.phrases, (p) => p.text);
    if (phrases.length === 0) d.append(el("p", "muted", "No phrase is used three times."));
    const top = stats.phrases[0]?.count ?? 1;
    const list = el("ol", "prose-list");
    for (const p of phrases.slice(0, this.shown.phrases)) {
      const li = el("li", "prose-item");
      const picked = this.picked?.list === "phrases" && this.picked.key === p.text;
      li.append(this.row(p.text, p.count, top, picked, () => this.pick({ list: "phrases", key: p.text, at: 0 }, view)));
      if (picked) {
        const detail = el("div", "prose-detail");
        detail.append(this.stepper(view, this.placesOf(stats)));
        li.append(detail);
      }
      list.append(li);
    }
    d.append(list);
    const more = this.more("phrases", phrases.length, view);
    if (more) d.append(more);
    return d;
  }

  private sentencesSection(view: EditorView, stats: Stats): HTMLElement {
    const s = stats.sentences;
    const d = this.section("sentences", "Sentences", s.count);
    if (s.count === 0) {
      d.append(el("p", "muted", "No sentences."));
      return d;
    }
    const average = s.average === null ? "" : s.average.toLocaleString(undefined, { maximumFractionDigits: 1 });
    d.append(el("p", "prose-explain", `${average} words long on average.`));

    const most = Math.max(1, ...s.buckets.map((b) => b.count));
    const chart = el("table", "prose-chart");
    chart.setAttribute("aria-label", "How many sentences are how many words long");
    for (const b of s.buckets) {
      const tr = el("tr");
      const bar = el("span", "prose-bar");
      bar.style.width = `${(b.count / most) * 100}%`;
      const cell = el("td", "prose-bar-cell");
      cell.append(bar);
      tr.append(el("th", "", `${b.label} words`), cell, el("td", "prose-num", n(b.count)));
      chart.append(tr);
    }
    d.append(chart);

    if (s.longest.length > 0) {
      d.append(el("h4", "prose-sub", "Longest"));
      const list = el("ol", "prose-list");
      for (const l of s.longest) {
        const li = el("li", "prose-item");
        const b = button("", "prose-sentence", () => this.goTo(view, l.place, true), l.place.included ? `In ${l.place.included}` : "Select it in the text");
        b.append(el("span", "prose-times", `${n(l.words)} words`), " ", l.text);
        li.append(b);
        list.append(li);
      }
      d.append(list);
    }

    if (s.openings.length > 0) {
      d.append(el("h4", "prose-sub", "Opening words"));
      const list = el("ol", "prose-list");
      const top = s.openings[0].count;
      for (const o of this.ordered("openings", s.openings, (x) => x.family)) {
        const li = el("li", "prose-item");
        const picked = this.picked?.list === "openings" && this.picked.key === o.family;
        const row = this.row(o.family, o.count, top, picked, () => this.pick({ list: "openings", key: o.family, at: 0 }, view));
        row.querySelector(".prose-num")!.textContent = `${Math.round(o.share * 100)}%`;
        row.title = `${n(o.count)} of ${n(s.count)} sentences start with it`;
        li.append(row);
        if (picked) {
          const detail = el("div", "prose-detail");
          detail.append(this.stepper(view, this.placesOf(stats)));
          li.append(detail);
        }
        list.append(li);
      }
      d.append(list);
    }
    return d;
  }

  /** "Hidden in this Work: …", each taken back by clicking it; nothing if there are none. */
  private hiddenLine(): HTMLElement | null {
    const hidden = hiddenWords(this.hooks.settings().work).sort((a, b) => a.localeCompare(b));
    if (hidden.length === 0) return null;
    const p = el("p", "prose-hidden muted");
    p.append("Hidden in this Work: ");
    for (const w of hidden) p.append(button(`${w} ×`, "mod-verb", () => this.hooks.setSetting(...hideSetting(w, false)), `Show “${w}” again`));
    return p;
  }

  /** A row of a list: what it is, a bar as long as its count is against the top one's, and the count. */
  private row(label: string, count: number, top: number, picked: boolean, run: () => void): HTMLButtonElement {
    const b = button("", `prose-row${picked ? " picked" : ""}`, run);
    b.setAttribute("aria-expanded", String(picked));
    const bar = el("span", "prose-row-bar");
    bar.style.width = `${Math.max(2, (count / top) * 100)}%`;
    b.append(bar, el("span", "prose-label", label), el("span", "prose-num", n(count)));
    return b;
  }

  private hideButton(family: string): HTMLElement {
    if (!isWordLike(family)) return el("span");
    return button(`Hide “${family}” in this Work`, "prose-hide", () => {
      this.picked = null;
      this.hooks.setSetting(...hideSetting(family, true));
    }, "Leave it out of these lists in this Work (it's still counted by the word count)");
  }

  // ---- Picking, and going from place to place ----

  /** The places of what's picked, in reading order. */
  private placesOf(stats: Stats): Place[] {
    const p = this.picked;
    if (!p) return [];
    const at = (list: number[] | undefined) => (list ?? []).map((i) => placeAt(stats, i));
    if (p.list === "words") {
      const w = stats.words.find((x) => x.family === p.key);
      if (!w) return [];
      const places = at(w.at);
      if (!p.form) return places;
      // Only one form: the places whose text is that form.
      const doc = this.hooks.view()?.state.doc;
      return places.filter((pl) => !pl.included && doc && doc.sliceString(pl.from, pl.to).replace(/’/g, "'").replace(/[*_]/g, "").toLowerCase().replace(/^'+|'+$/g, "") === p.form!.toLowerCase());
    }
    if (p.list === "echoes") return at(stats.echoes.find((e) => e.key === p.key)?.at);
    if (p.list === "phrases") return (stats.phrases.find((x) => x.text === p.key)?.at ?? []).map(([a, b]) => placeSpan(stats, a, b));
    return at(stats.sentences.openings.find((o) => o.family === p.key)?.at);
  }

  /** Picks something (or nothing, or picks it again to put it away), shows its first place, and draws again. */
  private pick(next: Picked | null, view: EditorView, keepOpen = false) {
    const same = next && this.picked && next.list === this.picked.list && next.key === this.picked.key && next.form === this.picked.form;
    if (same && !keepOpen) next = null;
    if (!next || next.list !== this.picked?.list || next.key !== this.picked?.key) {
      // Sorted again when something else is picked; kept as it is while this one is.
      const keys = !next || !this.stats ? [] : this.naturalKeys(next.list, this.stats);
      this.frozen = next ? { list: next.list, keys } : null;
    }
    this.picked = next;
    if (this.stats) {
      const places = this.placesOf(this.stats);
      if (next && places.length > 0) this.goTo(view, places[0], false);
    }
    this.draw(view);
  }

  private naturalKeys(list: ListName, stats: Stats): string[] {
    if (list === "words") return stats.words.map((w) => w.family);
    if (list === "echoes") return stats.echoes.map((e) => e.key);
    if (list === "phrases") return stats.phrases.map((p) => p.text);
    return stats.sentences.openings.map((o) => o.family);
  }

  /** ‹ 3 of 61 ›: goes from one place to the next; the count puts the cursor there. */
  private stepper(view: EditorView, places: Place[]): HTMLElement {
    const row = el("div", "prose-stepper");
    if (places.length === 0) return row;
    const p = this.picked!;
    p.at = Math.min(p.at, places.length - 1);
    const step = (by: number) => {
      p.at = (p.at + by + places.length) % places.length;
      this.goTo(view, places[p.at], false);
      this.draw(view);
    };
    const here = places[p.at];
    const where = button(`${n(p.at + 1)} of ${n(places.length)}`, "prose-where", () => this.goTo(view, here, true), here.included ? `In ${here.included}: put the cursor on it` : "Put the cursor here");
    row.append(button("‹", "prose-step", () => step(-1), "The one before"), where, button("›", "prose-step", () => step(1), "The next one"));
    if (here.included) row.append(el("span", "muted prose-in", `In ${here.included}`));
    return row;
  }

  /**
   * Shows a place in the editor; `cursor`: the cursor goes there too, and the editor takes the
   * focus. The word is selected, unless the stats are of the selection, which would then be it.
   */
  private goTo(view: EditorView, place: Place, cursor: boolean) {
    const at = Math.min(place.from, view.state.doc.length);
    if (cursor) {
      const head = this.scope === "selection" ? at : Math.min(place.to, view.state.doc.length);
      view.dispatch({ selection: { anchor: at, head }, effects: View.scrollIntoView(at, { y: "center" }) });
      view.focus();
    } else {
      view.dispatch({ effects: View.scrollIntoView(at, { y: "center" }) });
    }
  }

  /** The editor highlights every place of what's picked, the one it's at more strongly. */
  private highlight(view: EditorView) {
    if (!hasHighlight(view.state)) return;
    const places = this.stats && this.picked ? this.placesOf(this.stats) : [];
    const ranges = places.map((p): [number, number] => [p.from, p.to]);
    view.dispatch({ effects: setHighlight.of(ranges.length ? { ranges, current: this.picked!.at } : null) });
  }

  private unhighlight() {
    const view = this.hooks.view();
    if (view && hasHighlight(view.state)) view.dispatch({ effects: setHighlight.of(null) });
  }
}
