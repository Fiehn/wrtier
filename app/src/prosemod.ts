// The Prose stats Mod (GLOSSARY.md): its tab in the side panel (prosepanel.ts) shows how the Work
// uses its words and builds its sentences (prosestats.ts). Here: what it asks Rust, its part in
// the Work's editor, and its part of the Mods dialog.
//
// The stats are worked out in a worker (prose.worker.ts, proseengine.ts), or on the page if it
// can't start. In an English Work, Harper (Rust, ADR 0023) says each word's type where it stands,
// which makes a use of it common or not (grammar.rs `word_types`, as for Syntax highlighting),
// and each word's Word family (families.rs). In any other language the common words are the list
// downloaded with its Dictionary (spelling.rs `common_words`), and there are no families. The
// engine keeps what it's told; passages go to Rust in batches, one after another, so the Syntax
// highlighting's questions about what's on screen go between them.
//
// Its part in the editor: the panel's highlight of every place of what's picked, and, if the
// Work switches it on, its Echoes as Queries (Marks without Suggestions; dismissing one says the
// repetition is meant, ADR 0018).
//
// Its settings (vault/marks.rs), as "prose.<name>":
// - "prose.hide.<family>" for one Work: "on", a Hidden word.
// - "prose.echo-window" for one Work (and for new Works): how many words apart is an Echo.
// - "prose.echo-marks" for one Work (and for new Works): "on", Echoes are marked in the editor.

import { invoke } from "@tauri-apps/api/core";
import { StateEffect, StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { isEnglish } from "./dialoguemod";
import { inclusionsOf, readerOf, type InclusionView, type Reader } from "./inclusions";
import { markSources, type Mark } from "./marks";
import type { ModContext, ModSettings } from "./mods";
import { ProseEngine, type Answer, type Need, type Request } from "./proseengine";
import {
  DEFAULT_WINDOW, ECHO_MARKS, hiddenWords, hideSetting, marksEchoes, placeAt, PROSE, WINDOW, windowOf,
  type Stats, type TagWord,
} from "./prosestats";

// ---- What's asked of Rust ----

/** How many passages, and words, go to Rust at once. */
const BATCH = 40;
const WORD_BATCH = 2000;

/** Asks Rust what the engine needs, one batch after another. */
export async function askRust(language: string, need: Need): Promise<Answer> {
  const answer: Answer = { families: [], tags: [] };
  if (need.common !== null) answer.common = await invoke<string[] | null>("common_words", { language: need.common }).catch(() => null);
  for (let i = 0; i < need.words.length; i += WORD_BATCH) {
    const batch = need.words.slice(i, i + WORD_BATCH);
    const families = await invoke<string[] | null>("word_families", { language, words: batch });
    answer.families.push(...batch.map((w, n) => families?.[n] ?? w));
  }
  for (let i = 0; i < need.passages.length; i += BATCH) {
    const batch = need.passages.slice(i, i + BATCH);
    const tags = await invoke<TagWord[][] | null>("word_types", { language, paragraphs: batch });
    answer.tags.push(...batch.map((_, n) => tags?.[n] ?? []));
  }
  return answer;
}

// ---- Working the stats out ----

type Waiting = { request: Request; resolve: (stats: Stats) => void; reject: (e: unknown) => void };

/**
 * The stats are worked out in a worker; if it can't start, or fails, by an engine on the page
 * (and the requests it had are worked out there).
 */
class Analyst {
  private worker: Worker | null | undefined;
  private local: ProseEngine | null = null;
  private waiting = new Map<number, Waiting>();
  private runs = 0;

  private start(): Worker | null {
    try {
      const worker = new Worker(new URL("./prose.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (e: MessageEvent) => this.heard(worker, e.data);
      worker.onerror = (e) => this.fail(e);
      return worker;
    } catch (e) {
      console.error("Prose stats work on the page: their worker couldn't start.", e);
      return null;
    }
  }

  private heard(worker: Worker, m: { kind: string; id: number; run?: number; need?: Need; stats?: Stats; error?: string }) {
    if (m.kind === "need") {
      const language = this.waiting.get(m.run ?? -1)?.request.language ?? "";
      askRust(language, m.need!).then(
        (answer) => worker.postMessage({ kind: "answer", id: m.id, answer }),
        () => worker.postMessage({ kind: "answer", id: m.id, answer: { families: [], tags: [], common: null } }),
      );
      return;
    }
    const w = this.waiting.get(m.id);
    this.waiting.delete(m.id);
    if (!w) return;
    if (m.kind === "stats") w.resolve(m.stats!);
    else w.reject(new Error(m.error));
  }

  /** The worker failed: from now on everything is worked out on the page, the requests it had too. */
  private fail(e: unknown) {
    console.error("Prose stats' worker failed; they're worked out on the page from now on.", e);
    this.worker?.terminate();
    this.worker = null;
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    for (const w of waiting) this.onPage(w.request).then(w.resolve, w.reject);
  }

  private onPage(request: Request): Promise<Stats> {
    this.local ??= new ProseEngine();
    return this.local.stats(request, (need) => askRust(request.language, need));
  }

  stats(request: Request): Promise<Stats> {
    if (this.worker === undefined) this.worker = this.start();
    const worker = this.worker;
    if (!worker) return this.onPage(request);
    return new Promise((resolve, reject) => {
      const id = ++this.runs;
      this.waiting.set(id, { request, resolve, reject });
      worker.postMessage({ kind: "stats", id, request });
    });
  }

  /** A Dictionary was downloaded, updated or removed: its language's common words are asked for again. */
  forgetCommon() {
    this.worker?.postMessage({ kind: "forgetCommon" });
    this.local?.forgetCommon();
  }
}

/** Every editor's and the panel's. Its common words are forgotten when a Dictionary changes (main.ts). */
export const analyst = new Analyst();

/** The last reader text of each text, so the panel and the Marks don't build it twice. */
const readers = new WeakMap<Text, { views: InclusionView[]; from: number; to: number; reader: Reader }[]>();

function readerFor(state: EditorState, from: number, to: number): Reader {
  const views = inclusionsOf(state);
  const kept = readers.get(state.doc) ?? [];
  const found = kept.find((k) => k.views === views && k.from === from && k.to === to);
  if (found) return found.reader;
  const reader = readerOf(state, from, to);
  readers.set(state.doc, [...kept.slice(-2), { views, from, to, reader }]);
  return reader;
}

/**
 * The stats of `from`..`to` of a Work's text (its names from the whole Work), with the Work's
 * settings; `echoesOnly`: only its Echoes are wanted (the Marks).
 */
export function statsFor(state: EditorState, language: string, work: Record<string, string>, showCommon: boolean, from = 0, to = state.doc.length, echoesOnly = false): Promise<Stats> {
  const whole = readerFor(state, 0, state.doc.length);
  const all = from === 0 && to === state.doc.length;
  return analyst.stats({
    whole,
    scope: all ? null : readerFor(state, from, to),
    language,
    hidden: hiddenWords(work),
    window: windowOf(work),
    showCommon,
    echoesOnly,
  });
}

// ---- In the editor ----

/** The panel's highlight: every place of what's picked, and the one it's at. */
export const setHighlight = StateEffect.define<{ ranges: [number, number][]; current: number } | null>();

const hit = Decoration.mark({ class: "cm-prose-hit" });
const current = Decoration.mark({ class: "cm-prose-hit cm-prose-current" });

const highlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) {
      if (!e.is(setHighlight)) continue;
      if (!e.value) return Decoration.none;
      const { ranges, current: at } = e.value;
      const size = tr.state.doc.length;
      const marks = ranges
        .map(([a, b], i) => ({ a: Math.min(a, size), b: Math.min(b, size), i }))
        .filter((r) => r.a < r.b)
        .map((r) => (r.i === at ? current : hit).range(r.a, r.b));
      return Decoration.set(marks, true);
    }
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Is the panel's highlight in this editor (the Mod is at work in it)? */
export const hasHighlight = (state: EditorState) => state.field(highlightField, false) !== undefined;

/** The Echoes in the Work's own text as Queries: found when the Marks look (once the typing pauses). */
function echoMarks(ctx: ModContext): Extension {
  const language = ctx.language;
  const work = ctx.settings.work;
  return markSources.of({
    mod: PROSE,
    async find(state) {
      const stats = await statsFor(state, language, work, false, 0, state.doc.length, true);
      const marks: Mark[] = [];
      for (const echo of stats.echoes) {
        const label = echo.family;
        for (const i of echo.at) {
          const p = placeAt(stats, i);
          if (p.included) continue; // an Inclusion's text is marked in its own Work
          marks.push({
            mod: PROSE,
            rule: "echo",
            level: "query",
            from: p.from,
            to: p.to,
            why: `An Echo: “${label}” is used ${echo.at.length} times within ${windowOf(work)} words of each other here.`,
            suggestions: [],
            actions: [{ label: `Hide “${label}” in this Work`, run: () => ctx.setSetting("work", ...hideSetting(label, true)) }],
            dismissLabel: "Dismiss: it's meant",
          });
        }
      }
      return marks;
    },
  });
}

/** The Mod's part in a Work's editor: the panel's highlight, and the Echoes as Marks if the Work asks. */
export function proseStats(ctx: ModContext): Extension {
  return [highlightField, marksEchoes(ctx.settings.work) ? echoMarks(ctx) : []];
}

// ---- Its part of the Mods dialog, and of Settings ----

type Save = (scope: "vault" | "work" | "newWorks", key: string, value: string) => void;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Where the common words come from, for a Work in `language`. Filled in when Rust answers. */
function commonLine(language: string): HTMLElement {
  const p = el("p", "muted");
  if (isEnglish(language)) {
    p.textContent = "Word families and common words come from Harper's English.";
    return p;
  }
  p.textContent = "Looking for its common words…";
  invoke<string[] | null>("common_words", { language })
    .then((list) => {
      p.textContent = list
        ? `The Work's language is ${language}: each spelling counts on its own (Word families are English only), and its common words are the list that came with its Dictionary.`
        : `The Work's language is ${language}: each spelling counts on its own (Word families are English only), and there's no list of its common words, so none are left out. Downloading its Dictionary (or updating it) in Settings brings its list.`;
    })
    .catch((e) => (p.textContent = String(e)));
  return p;
}

/**
 * The Echoes' window and whether they're marked, for this Work (`scope` "work") or for new Works
 * ("newWorks"); and, for a Work, its Hidden words and where its common words come from.
 */
export function proseSettings(settings: ModSettings, scope: "work" | "newWorks", save: Save, language = ""): HTMLElement {
  const box = el("details", "mod-settings");
  box.append(el("summary", "", scope === "work" ? "Echoes and Hidden words" : "Echoes for new Works"));
  const values = scope === "work" ? settings.work : settings.newWorks;
  if (scope === "work") box.append(commonLine(language));

  const windowRow = el("label", "mod-number");
  const input = el("input", "");
  input.type = "number";
  input.min = "2";
  input.max = "1000";
  input.value = String(windowOf(values));
  input.addEventListener("change", () => {
    const n = Number.parseInt(input.value, 10);
    if (!Number.isFinite(n) || n < 2) return;
    save(scope, WINDOW, n === DEFAULT_WINDOW ? "" : String(Math.min(n, 1000)));
  });
  windowRow.append("An Echo is the same word again within ", input, " words.");

  const marksRow = el("label", "check");
  const check = el("input", "");
  check.type = "checkbox";
  check.checked = marksEchoes(values);
  check.addEventListener("change", () => save(scope, ECHO_MARKS, check.checked ? "on" : ""));
  const level = el("span", "mod-rule-level mod-rule-query");
  level.title = "A Query (blue)";
  marksRow.append(check, level, " Mark Echoes in the editor too");
  box.append(windowRow, marksRow);
  if (scope === "newWorks") return box;

  const hidden = hiddenWords(settings.work).sort((a, b) => a.localeCompare(b));
  const p = el("p", "mod-verbs");
  p.append("Hidden in this Work: ");
  if (hidden.length === 0) p.append("none (hide one from its tab, with its ⋯)");
  for (const w of hidden) {
    const chip = el("button", "mod-verb", `${w} ×`);
    chip.type = "button";
    chip.title = `Show “${w}” again`;
    chip.addEventListener("click", () => save("work", ...hideSetting(w, false)));
    p.append(chip);
  }
  box.append(p);
  return box;
}
