// What a keystroke and a cursor move cost in the editor (.scratch/editor-fields, issue 01): a
// measurement, not a test. It never asserts a time. Run it with `npm run measure:keys`
// (playwright.measure.config.ts); `npm run e2e` never runs it (*.measure.ts, not *.e2e.ts).
//
// For each Work, view (Formatted, Raw) and place (the start, the middle and the end of the
// Work), it presses a key `REPS` times after a warm-up and times what `view.dispatch` takes for
// it: one typed character, one Backspace, one arrow key. The real interface, with the
// in-memory backend standing in for Rust. In Chromium it also takes a CPU profile of a further
// `PROFILED` presses and splits the time inside `view.dispatch` by the app's code that
// CodeMirror called (a field's `update`, a view plugin, an update listener…).
// Each test writes its results as JSON beside the others; keys.report.ts prints the table.

import { test, type Page, type CDPSession } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { seed } from "./backend";
import { world } from "./world";

/** Presses timed for each action at each place, after `WARM` presses not timed. */
const REPS = Number(process.env.MEASURE_REPS ?? 200);
const WARM = Number(process.env.MEASURE_WARM ?? 20);
/** Presses profiled for each action at each place (Chromium only; 0 for none). */
const PROFILED = Number(process.env.MEASURE_PROFILED ?? 50);
/** Only the Works whose names contain this, if set (MEASURE_WORKS=novella,novel). */
const ONLY = process.env.MEASURE_WORKS?.split(",").map((s) => s.trim().toLowerCase());

/** Where each test's results go, under the output folder (emptied at the start of a run); keys.report.ts reads them. */
export const RESULTS = "results";

const INCLUSION = "￼";

type Action = "type" | "backspace" | "arrow";
type Place = "start" | "middle" | "end";
type View = "formatted" | "raw";

/** One cell of the table. Times in ms. */
export type Row = {
  view: View;
  place: Place;
  action: Action;
  /** Presses timed, and how many of them had a dispatch of their own kind. */
  presses: number;
  timed: number;
  median: number;
  p95: number;
  mean: number;
  /** Other dispatches during the presses (not the action's own), in ms per press. */
  otherPerPress: number;
  /** Those other dispatches' transactions, by kind (input, delete, select, doc, selection, effects). */
  otherKinds?: Record<string, number>;
  /** Chromium: the time inside `view.dispatch` per press, from the profile, by the app's code CodeMirror called. */
  breakdown?: Record<string, number>;
  profiledPerPress?: number;
};

export type Result = { browser: string; version: string; work: string; words: number; chars: number; notes: string[]; rows: Row[] };

/** The Works measured on: each a seed for the Vault, made from the novel generator's text. */
type WorkSpec = {
  name: string;
  /** The generated texts it needs, by Work ID (the first is the one measured). */
  texts: { id: string; options: Record<string, number> }[];
  /** Changes the text measured (Footnotes). */
  transform?: (text: string) => string;
  included?: { work: string; chapter: null }[];
  marks?: { every: number; dismissEvery: number };
  find?: string;
};

const WORKS: WorkSpec[] = [
  { name: "Novella", texts: [{ id: "Novella", options: { words: 30_000 } }] },
  { name: "Novel", texts: [{ id: "Novel", options: {} }] },
  { name: "Novel, Footnote-heavy", texts: [{ id: "Footnotes", options: {} }], transform: moreFootnotes },
  { name: "Novel, 1,500 Marks + 300 Dismissed", texts: [{ id: "Marked", options: {} }], marks: { every: 75, dismissEvery: 6 } },
  { name: "Novel, Find open on \"the\"", texts: [{ id: "Found", options: {} }], find: "the" },
  {
    name: "Collection: Novel + 2 Inclusions",
    texts: [
      { id: "Collection", options: { inclusions: 2 } },
      { id: "Included A", options: { words: 30_000, seed: 2 } },
      { id: "Included B", options: { words: 30_000, seed: 3 } },
    ],
    included: [{ work: "Included A", chapter: null }, { work: "Included B", chapter: null }],
  },
];

/** A Footnote after the first sentence of every third Paragraph; every ninth's has one nested in it. */
function moreFootnotes(text: string): string {
  let n = 0;
  return text.split("\n").map((line) => {
    if (!isProse(line)) return line;
    n++;
    if (n % 3 !== 0) return line;
    const at = line.indexOf(". ");
    if (at === -1) return line;
    const inner = n % 9 === 0 ? "#footnote[And a note on the note.]" : "";
    return `${line.slice(0, at + 1)}#footnote[A note on this, with a few words in it${inner}.]${line.slice(at + 1)}`;
  }).join("\n");
}

const isProse = (line: string) => line.trim() !== "" && !line.startsWith("=") && !line.startsWith("#") && line !== INCLUSION;

const words = (text: string) => text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;

/** Where each place is: the end of the first, the middle and the last Paragraph line. */
function placesIn(text: string): Record<Place, number> {
  const lines = text.split("\n");
  const ends: number[] = [];
  let pos = 0;
  for (const line of lines) {
    if (isProse(line)) ends.push(pos + line.length);
    pos += line.length + 1;
  }
  const middle = ends.find((e) => e >= text.length / 2) ?? ends[ends.length - 1];
  return { start: ends[0], middle, end: ends[ends.length - 1] };
}

/** The Words the test Mod marks: every `every`th, as [from, to] (UTF-16). */
function nthWords(text: string, every: number): [number, number][] {
  const out: [number, number][] = [];
  let i = 0;
  for (const m of text.matchAll(/\p{L}+/gu)) {
    if (++i % every === 0) out.push([m.index!, m.index! + m[0].length]);
  }
  return out;
}

for (const spec of WORKS) {
  if (ONLY && !ONLY.some((o) => spec.name.toLowerCase().startsWith(o))) continue;
  test(spec.name, async ({ page, browserName, browser }) => {
    test.setTimeout(0);
    const id = spec.texts[0].id;
    // The texts, from the novel generator as Vite serves it (it needs the app's modules).
    await isolated(page);
    await seed(page, world);
    await page.goto("/");
    const texts = await page.evaluate(async (specs) => {
      const { novel } = await import(/* @vite-ignore */ "/src/novel.ts");
      return specs.map((s) => novel(s.options) as string);
    }, spec.texts);
    texts[0] = spec.transform ? spec.transform(texts[0]) : texts[0];
    const text = texts[0];
    const dismissed = spec.marks
      ? nthWords(text, spec.marks.every).filter((_, i) => i % spec.marks!.dismissEvery === 0).map((r) => ({ key: "measure/nth", ranges: [r], whole: true }))
      : [];
    await seed(page, (vault, arg) => {
      arg.ids.forEach((id, i) => (vault.texts[id] = arg.texts[i]));
      vault.layout = { tabs: [arg.ids[0]], active: arg.ids[0], cursors: {}, reading: null };
      vault.mods[arg.ids[0]] = ["chapters", "counts"];
      if (arg.included) vault.included[arg.ids[0]] = arg.included;
    }, { ids: spec.texts.map((t) => t.id), texts, included: spec.included ?? null });
    await page.goto("/");
    const clock = await install(page, text.length);
    const notes: string[] = [];
    if (clock.perMs) notes.push(`clock step ${clock.step} ms: times read between ticks (${Math.round(clock.perMs)} spins/ms)`);
    if (!(await page.evaluate(() => crossOriginIsolated))) notes.push("not cross-origin isolated: performance.now() is coarse");

    if (spec.marks) {
      const shown = await addTestMod(page, spec.marks.every, dismissed);
      notes.push(`${shown.found} Marks found, ${shown.dismissed} Dismissed, ${shown.shown} shown`);
    }
    if (spec.included) {
      await page.waitForFunction(async () => {
        const m = (window as any).__m;
        const { inclusionsOf } = await import(/* @vite-ignore */ "/src/inclusions.ts");
        return inclusionsOf(m.view.state).length === 2;
      }, undefined, { timeout: 30_000 });
      notes.push("2 Inclusions shown, 30k Words each");
    }
    if (spec.find) {
      await page.locator(".cm-content").first().click();
      await page.keyboard.press("Control+f");
      await page.locator("#find-input").fill(spec.find);
      await page.waitForFunction(() => /of \d/.test(document.querySelector("#find-count")?.textContent ?? ""));
      notes.push(`Find: "${spec.find}", ${await page.locator("#find-count").textContent()}`);
    }

    const cdp = browserName === "chromium" && PROFILED > 0 ? await page.context().newCDPSession(page) : null;
    if (cdp) {
      await cdp.send("Profiler.enable");
      await cdp.send("Profiler.setSamplingInterval", { interval: 100 });
    }
    const places = placesIn(text);
    const rows: Row[] = [];
    for (const view of ["formatted", "raw"] as View[]) {
      if (view === "raw") {
        await focus(page);
        await page.keyboard.press("Control+e");
        await page.waitForFunction(async () => {
          const { markupSpans } = await import(/* @vite-ignore */ "/src/formatted.ts");
          return markupSpans((window as any).__m.view.state) === null;
        });
      }
      for (const place of ["start", "middle", "end"] as Place[]) {
        await cursorAt(page, places[place]);
        // Typed, then deleted again: the text is as it was after each place.
        const typed = await measure(page, cdp, "x", "input", view, place, "type");
        const deleted = await measure(page, cdp, "Backspace", "delete", view, place, "backspace", typed.pressed);
        const moved = await measure(page, cdp, ["ArrowLeft", "ArrowRight"], "select", view, place, "arrow");
        rows.push(typed.row, deleted.row, moved.row);
        console.log(`${spec.name} | ${view} | ${place}: type ${fmt(typed.row.median)}, Backspace ${fmt(deleted.row.median)}, arrow ${fmt(moved.row.median)} ms (median)`);
      }
    }
    const length = await page.evaluate(() => (window as any).__m.view.state.doc.length);
    if (length !== text.length) notes.push(`the text ended ${length - text.length} characters longer than it started`);
    const result: Result = { browser: browserName, version: browser.version(), work: spec.name, words: words(text), chars: text.length, notes, rows };
    const dir = join(test.info().project.outputDir, RESULTS);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${browserName}-${id}.json`), JSON.stringify(result, null, 1));
  });
}

const fmt = (n: number) => n.toFixed(2);

/**
 * Serves the page cross-origin isolated (COOP and COEP headers added to it here, not by Vite), so
 * `performance.now()` is fine-grained: otherwise Chromium rounds it to 0.1 ms and WebKit to 1 ms.
 */
async function isolated(page: Page) {
  await page.route((url) => url.pathname === "/", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: { ...response.headers(), "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" },
    });
  });
}

/**
 * Finds the Work's editor (the one holding `length` characters) and wraps its `dispatch`: each
 * call is timed and noted with the key press it came in (a keydown counts them) and what its
 * transactions were. `__measureDispatch` is what the profile looks for.
 */
async function install(page: Page, length: number): Promise<{ step: number; perMs: number }> {
  await page.waitForFunction((length) => {
    for (const content of document.querySelectorAll(".cm-content")) {
      const view = (content as any).cmTile?.root?.view;
      if (view && view.state.doc.length === length) {
        (window as any).__view = view;
        return true;
      }
    }
    return false;
  }, length, { timeout: 60_000 });
  return page.evaluate(() => {
    const w = window as any;
    const view = w.__view;
    const m = { view, records: [] as { press: number; t: number; kinds: string[] }[], press: 0, last: performance.now(), cur: null as null | { kinds: string[] } };
    w.__m = m;
    window.addEventListener("keydown", () => m.press++, true);

    // The clock's step: WebKit's is 1 ms even cross-origin isolated. Then a time is read between
    // its ticks: the dispatch starts on a tick, and the spinning after it until the next tick
    // says how far past the last one it ended (`perMs`: spins in a millisecond, measured here).
    const spin = (from: number) => {
      let n = 0;
      while (performance.now() === from) n++;
      return n;
    };
    let step = Infinity;
    for (let i = 0, a = performance.now(); i < 20; i++) {
      let b;
      while ((b = performance.now()) === a);
      step = Math.min(step, b - a);
      a = b;
    }
    const coarse = step >= 0.5;
    let perMs = 0;
    if (coarse) {
      let start = performance.now();
      spin(start);
      start = performance.now();
      let spins = 0;
      let now = start;
      while (now - start < 200) {
        spins += spin(now) + 1;
        now = performance.now();
      }
      perMs = spins / (now - start);
    }

    const kind = (tr: any) =>
      tr.isUserEvent("input") ? "input" : tr.isUserEvent("delete") ? "delete" : tr.isUserEvent("select") ? "select"
        : tr.docChanged ? "doc" : tr.selection ? "selection" : "effects";
    const transactions = view.dispatchTransactions;
    view.dispatchTransactions = function (trs: any[], v: unknown) {
      if (m.cur) for (const tr of trs) m.cur.kinds.push(kind(tr));
      return transactions.call(this, trs, v);
    };
    const dispatch = view.dispatch;
    view.dispatch = function __measureDispatch(...args: unknown[]) {
      const rec = { press: m.press, t: 0, kinds: [] as string[] };
      const outer = m.cur;
      m.cur = rec;
      if (coarse && !outer) spin(performance.now());
      const t0 = performance.now();
      try {
        return dispatch.apply(this, args);
      } finally {
        const t1 = performance.now();
        rec.t = coarse && !outer ? t1 + step - spin(t1) / perMs - t0 : t1 - t0;
        m.cur = outer;
        m.records.push(rec);
        m.last = performance.now();
      }
    };
    return { step, perMs };
  });
}

/** The editor has the focus. */
const focus = (page: Page) => page.evaluate(() => (window as any).__m.view.focus());

/** Puts the cursor at `pos`, scrolled into view, and waits for the editor to settle. */
async function cursorAt(page: Page, pos: number) {
  await page.evaluate((pos) => {
    const view = (window as any).__m.view;
    view.focus();
    view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
  }, pos);
  await settle(page);
}

/** Waits until nothing was dispatched for a second (the Mods' look after typing pauses, polls). */
async function settle(page: Page) {
  await page.waitForFunction(() => performance.now() - (window as any).__m.last > 1000, undefined, { timeout: 20_000, polling: 100 }).catch(() => {});
}

/** The `p`th percentile (0–100) of sorted numbers. */
const percentile = (sorted: number[], p: number) => sorted.length === 0 ? NaN : sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];

/**
 * Presses `key` (or each of `keys` in turn) WARM times, then REPS times timed, then PROFILED
 * times profiled. `kind`: what the action's own dispatch is (input, delete, select).
 * `max`: at most this many presses in all (Backspace deletes only what was typed).
 */
async function measure(page: Page, cdp: CDPSession | null, key: string | string[], kind: string, view: View, place: Place, action: Action, max = Infinity) {
  const keys = Array.isArray(key) ? key : [key];
  let pressed = 0;
  const press = async (n: number) => {
    for (let i = 0; i < n && pressed < max; i++, pressed++) await page.keyboard.press(keys[pressed % keys.length]);
  };
  await press(WARM);
  await settle(page);
  const first = await page.evaluate(() => {
    const m = (window as any).__m;
    m.records = [];
    return m.press + 1;
  });
  const before = pressed;
  await press(REPS);
  const n = pressed - before;
  const records: { press: number; t: number; kinds: string[] }[] = await page.evaluate(() => (window as any).__m.records);
  const own = new Map<number, number>();
  let other = 0;
  const otherKinds: Record<string, number> = {};
  for (const r of records) {
    if (r.press < first || r.press >= first + n) continue;
    if (r.kinds.includes(kind)) own.set(r.press, (own.get(r.press) ?? 0) + r.t);
    else {
      other += r.t;
      for (const k of r.kinds) otherKinds[k] = (otherKinds[k] ?? 0) + 1;
    }
  }
  const times = [...own.values()].sort((a, b) => a - b);
  const row: Row = {
    view, place, action,
    presses: n,
    timed: times.length,
    median: percentile(times, 50),
    p95: percentile(times, 95),
    mean: times.reduce((a, b) => a + b, 0) / (times.length || 1),
    otherPerPress: other / (n || 1),
    otherKinds,
  };
  if (cdp && PROFILED > 0 && pressed < max) {
    await settle(page);
    await cdp.send("Profiler.start");
    const at = pressed;
    await press(PROFILED);
    const { profile } = await cdp.send("Profiler.stop");
    const split = await breakdown(page, profile);
    const presses = pressed - at;
    row.breakdown = Object.fromEntries(Object.entries(split).map(([k, v]) => [k, v / presses]));
    row.profiledPerPress = Object.values(split).reduce((a, b) => a + b, 0) / presses;
  }
  await settle(page);
  return { row, pressed };
}

/**
 * The Mod used to measure Marks: one on every `every`th Word, of each kind in turn; `dismissed`
 * are its Dismissed Marks, given to the editor as the Vault would give them (the app asks the
 * Vault only while one of its own Mods makes Marks).
 */
async function addTestMod(page: Page, every: number, dismissed: { key: string; ranges: [number, number][]; whole: boolean }[]): Promise<{ found: number; dismissed: number; shown: number }> {
  return page.evaluate(async ({ every, dismissed }) => {
    const m = (window as any).__m;
    const marks = await import(/* @vite-ignore */ "/src/marks.ts");
    // @codemirror/state as the app has it (one copy of it only, or its facets don't match).
    const source = await (await fetch("/src/marks.ts")).text();
    const url = source.match(/from\s+"([^"]*@codemirror_state[^"]*)"/)![1];
    const { StateEffect } = await import(/* @vite-ignore */ url);
    const levels = ["mistake", "rule", "query"];
    const find = (state: any) => {
      const out = [];
      let i = 0;
      for (const w of state.doc.toString().matchAll(/\p{L}+/gu)) {
        if (++i % every !== 0) continue;
        out.push({ mod: "measure", rule: "nth", level: levels[(i / every) % 3], from: w.index, to: w.index + w[0].length, why: "Every Nth Word.", suggestions: [] });
      }
      return out;
    };
    let found = 0;
    m.view.dispatch({ effects: StateEffect.appendConfig.of(marks.markSources.of({ mod: "measure", find: (s: any) => { const f = find(s); found = f.length; return f; } })) });
    // The look comes on a timer; then the Marks are shown, less the dismissed ones.
    const start = performance.now();
    while (marks.marksOf(m.view.state).length === 0 && performance.now() - start < 20_000) await new Promise((r) => setTimeout(r, 50));
    m.view.dispatch({ effects: marks.setDismissed.of(dismissed) });
    return { found, dismissed: dismissed.length, shown: marks.marksOf(m.view.state).length };
  }, { every, dismissed });
}

/** A CPU profile's samples as CPU profiles have them. */
type Profile = {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number }; children?: number[] }[];
  samples?: number[];
  timeDeltas?: number[];
};

const sources = new Map<string, string[]>();

/**
 * The time (ms) the profile spent inside `view.dispatch`, by what CodeMirror called of the app's
 * code (src/), named by the top-level declaration it's in ("formatted.ts spansField"). Time with
 * no app frame in it is CodeMirror's.
 */
async function breakdown(page: Page, profile: Profile): Promise<Record<string, number>> {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const parent = new Map<number, number>();
  for (const n of profile.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const samples = profile.samples ?? [];
  const deltas = profile.timeDeltas ?? [];
  const out: Record<string, number> = {};
  const named = new Map<number, string>();
  for (let i = 0; i < samples.length; i++) {
    const dt = (deltas[i + 1] ?? 0) / 1000;
    // The stack, leaf first.
    const stack: number[] = [];
    for (let id: number | undefined = samples[i]; id !== undefined; id = parent.get(id)) stack.push(id);
    const top = stack.findIndex((id) => byId.get(id)!.callFrame.functionName === "__measureDispatch");
    if (top === -1) continue;
    // From the leaf up: the first frame of the app's that CodeMirror called (its caller, past any
    // built-ins such as Array.prototype.map, isn't the app's). So a field that reads another
    // field's or facet's value, which CodeMirror then works out, isn't charged with that one.
    let category = "CodeMirror itself (state, view, DOM)";
    const url = (j: number) => byId.get(stack[j])!.callFrame.url;
    for (let j = 0; j < top; j++) {
      if (!isApp(url(j))) continue;
      let k = j + 1;
      while (k < top && url(k) === "") k++;
      if (k < top && isApp(url(k))) continue;
      const frame = byId.get(stack[j])!.callFrame;
      if (!named.has(stack[j])) named.set(stack[j], await nameOf(page, frame.url, frame.lineNumber));
      category = named.get(stack[j])!;
      break;
    }
    out[category] = (out[category] ?? 0) + dt;
  }
  return out;
}

const isApp = (url: string) => url.includes("/src/") && !url.includes("node_modules");

/** "file.ts name": the top-level declaration (const, function, class) the line is in, in the code Vite serves. */
async function nameOf(page: Page, url: string, line: number): Promise<string> {
  const file = url.split("/src/")[1].split("?")[0];
  if (!sources.has(url)) sources.set(url, (await (await page.request.get(url)).text()).split("\n"));
  const lines = sources.get(url)!;
  for (let i = Math.min(line, lines.length - 1); i >= 0; i--) {
    const m = lines[i].match(/^(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\*?\s*(\w+)|class\s+(\w+)|(?:const|let|var)\s+(\w+))/);
    if (m) return `${file} ${m[1] ?? m[2] ?? m[3]}`;
  }
  return `${file} (top level)`;
}
