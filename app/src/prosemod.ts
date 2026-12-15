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

import { StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { Decoration, type DecorationSet, EditorView } from "@codemirror/view";
import { backend } from "./backend";
import type { ModSettings } from "./bindings/ModSettings";
import { isEnglish } from "./dialoguemod";
import { readerOf, type Reader } from "./inclusions";
import { markSources, type Mark } from "./marks";
import type { ModContext } from "./mods";
import { serve, type Answer, type FromEngine, type Need, type Request, type ToEngine } from "./proseengine";
import { readerProseOf } from "./readerprose";
import {
  DEFAULT_WINDOW, ECHO_MARKS, hiddenWords, hideSetting, marksEchoes, placeAt, PROSE, WINDOW, windowOf,
  type Stats,
} from "./prosestats";

// ---- What's asked of Rust ----

/** How many passages, and words, go to Rust at once. */
const BATCH = 40;
const WORD_BATCH = 2000;

/** Asks Rust what the engine needs, one batch after another. */
export async function askRust(language: string, need: Need): Promise<Answer> {
  const answer: Answer = { families: [], tags: [] };
  if (need.common !== null) answer.common = await backend.common_words({ language: need.common }).catch(() => null);
  for (let i = 0; i < need.words.length; i += WORD_BATCH) {
    const batch = need.words.slice(i, i + WORD_BATCH);
    const families = await backend.word_families({ language, words: batch });
    answer.families.push(...batch.map((w, n) => families?.[n] ?? w));
  }
  for (let i = 0; i < need.passages.length; i += BATCH) {
    const batch = need.passages.slice(i, i + BATCH);
    const tags = await backend.word_types({ language, paragraphs: batch });
    answer.tags.push(...batch.map((_, n) => tags?.[n] ?? []));
  }
  return answer;
}

// ---- Working the stats out ----

/** What's asked, the texts built only if they're sent: one version of a Work, the stretch (null: all of it), and the Work's settings. */
type Asking = {
  version: number;
  whole: () => Reader;
  scope: { from: number; to: number; reader: () => Reader } | null;
  settings: Omit<Request, "version" | "whole" | "scope">;
};

type Waiting = { asking: Asking; resolve: (stats: Stats) => void; reject: (e: unknown) => void };

/** A worker as the page talks to it. */
export type EnginePort = {
  postMessage(m: ToEngine): void;
  onmessage: ((e: { data: FromEngine }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  terminate(): void;
};

function startWorker(): EnginePort {
  const worker = new Worker(new URL("./prose.worker.ts", import.meta.url), { type: "module" });
  const port: EnginePort = { onmessage: null, onerror: null, postMessage: (m) => worker.postMessage(m), terminate: () => worker.terminate() };
  worker.onmessage = (e: MessageEvent<FromEngine>) => port.onmessage?.(e);
  worker.onerror = (e) => port.onerror?.(e);
  return port;
}

/**
 * The stats are worked out in a worker; if it can't start, or fails, by an engine on the page
 * (and the requests it had are worked out there). Either way through the same messages (`serve`),
 * and each holds the latest version of a Work it read, and the latest stretch: a text is sent
 * only if the engine doesn't hold it yet, so the panel and the Echo Marks asking in one version
 * send the Work's reader text once.
 */
export class Analyst {
  /** Where the requests go: the worker's messages, or the page's engine's. */
  private send: ((m: ToEngine) => void) | null = null;
  private worker: EnginePort | null = null;
  /** What the engine holds, as far as what was sent says: a version, and a stretch of it. */
  private held: { version: number; scope: string } = { version: -1, scope: "" };
  private waiting = new Map<number, Waiting>();
  private runs = 0;

  constructor(private readonly start: () => EnginePort = startWorker) {}

  private connect(): (m: ToEngine) => void {
    if (this.send) return this.send;
    try {
      const worker = this.start();
      worker.onmessage = (e) => this.heard(e.data);
      worker.onerror = (e) => this.fail(e);
      this.worker = worker;
      return (this.send = (m) => worker.postMessage(m));
    } catch (e) {
      console.error("Prose stats work on the page: their worker couldn't start.", e);
      return this.onPage();
    }
  }

  /** From now on, an engine on the page, holding nothing yet. */
  private onPage(): (m: ToEngine) => void {
    this.worker = null;
    this.held = { version: -1, scope: "" };
    return (this.send = serve((m) => this.heard(m)));
  }

  private heard(m: FromEngine) {
    if (m.kind === "need") {
      const language = this.waiting.get(m.run)?.asking.settings.language ?? "";
      // Answered to the engine that asked, even if the worker has failed meanwhile.
      const reply = this.send!;
      askRust(language, m.need).then(
        (answer) => reply({ kind: "answer", id: m.id, answer }),
        () => reply({ kind: "answer", id: m.id, answer: { families: [], tags: [], common: null } }),
      );
      return;
    }
    const w = this.waiting.get(m.id);
    this.waiting.delete(m.id);
    if (!w) return;
    if (m.kind === "stats") w.resolve(m.stats);
    else {
      // What it holds is no longer sure: the next request sends its texts.
      this.held = { version: -1, scope: "" };
      w.reject(new Error(m.error));
    }
  }

  /** The worker failed: from now on everything is worked out on the page, the requests it had too. */
  private fail(e: unknown) {
    console.error("Prose stats' worker failed; they're worked out on the page from now on.", e);
    this.worker?.terminate();
    const send = this.onPage();
    for (const [id, w] of this.waiting) send(this.request(id, w.asking));
  }

  /** The message for run `id`: each text only if the engine doesn't hold it. */
  private request(id: number, asking: Asking): ToEngine {
    const { version, scope } = asking;
    const scopeKey = scope ? `${version}:${scope.from}-${scope.to}` : this.held.scope;
    const request: Request = {
      version,
      whole: this.held.version === version ? undefined : asking.whole(),
      scope: scope && { from: scope.from, to: scope.to, reader: this.held.scope === scopeKey ? undefined : scope.reader() },
      ...asking.settings,
    };
    this.held = { version, scope: scopeKey };
    return { kind: "stats", id, request };
  }

  /**
   * The stats of `from`..`to` of a Work's text (its names from the whole Work), with the Work's
   * settings; `echoesOnly`: only its Echoes are wanted (the Marks). Needs `readerProse()`.
   */
  statsFor(state: EditorState, language: string, work: Record<string, string>, showCommon: boolean, from = 0, to = state.doc.length, echoesOnly = false): Promise<Stats> {
    const read = readerProseOf(state);
    const all = from === 0 && to === state.doc.length;
    const asking: Asking = {
      version: read.version,
      whole: () => read.reader(),
      scope: all ? null : { from, to, reader: () => readerOf(state, from, to) },
      settings: { language, hidden: hiddenWords(work), window: windowOf(work), showCommon, echoesOnly },
    };
    const send = this.connect();
    return new Promise((resolve, reject) => {
      const id = ++this.runs;
      this.waiting.set(id, { asking, resolve, reject });
      send(this.request(id, asking));
    });
  }

  /** A Dictionary was downloaded, updated or removed: its language's common words are asked for again. */
  forgetCommon() {
    this.send?.({ kind: "forgetCommon" });
  }
}

/** Every editor's and the panel's. Its common words are forgotten when a Dictionary changes (main.ts). */
export const analyst = new Analyst();

/** `analyst.statsFor`: the stats of `from`..`to` of a Work's text, for the panel and the Echo Marks. */
export const statsFor: Analyst["statsFor"] = (...args) => analyst.statsFor(...args);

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
  backend.common_words({ language })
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
