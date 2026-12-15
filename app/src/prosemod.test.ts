import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { memory } from "./backend/memory";
import type { InclusionView } from "./bindings/InclusionView";
import { INCLUSION, inclusions, readerOf, setInclusions } from "./inclusions";
import { paragraphs } from "./paragraphview";
import { ProseEngine, serve, type FromEngine, type Need, type Request, type ToEngine } from "./proseengine";
import { Analyst, askRust, type EnginePort } from "./prosemod";
import { placeAt, read, type Stats, type StatsText } from "./prosestats";
import { readerProse, readerProseOf } from "./readerprose";

describe("what Prose stats ask of Rust", () => {
  it("asks for the words' families and the passages' word types, in the order needed", async () => {
    memory.handle("word_families", ({ words }) => words.map((w) => w.replace(/(ed|s)$/, "")));
    memory.handle("word_types", ({ paragraphs }) => paragraphs.map((p) => [{ from: 0, to: p.indexOf(" "), tag: "PRON" }]));
    const answer = await askRust("en-GB", { words: ["walked", "walks", "rain"], passages: ["She left.", "He ran."], common: null });
    expect(answer).toEqual({
      families: ["walk", "walk", "rain"],
      tags: [[{ from: 0, to: 3, tag: "PRON" }], [{ from: 0, to: 2, tag: "PRON" }]],
    });
    expect(memory.calls("word_families")).toEqual([{ language: "en-GB", words: ["walked", "walks", "rain"] }]);
    expect(memory.calls("word_types")).toEqual([{ language: "en-GB", paragraphs: ["She left.", "He ran."] }]);
    expect(memory.calls("common_words")).toEqual([]);
  });

  it("asks a batch at a time: two thousand words, forty passages", async () => {
    const words = Array.from({ length: 2001 }, (_, i) => `w${i}`);
    const passages = Array.from({ length: 41 }, (_, i) => `Passage ${i}.`);
    const answer = await askRust("en", { words, passages, common: null });
    expect(memory.calls("word_families").map((c) => c.words.length)).toEqual([2000, 1]);
    expect(memory.calls("word_types").map((c) => c.paragraphs.length)).toEqual([40, 1]);
    expect(answer.families).toHaveLength(2001);
    expect(answer.tags).toHaveLength(41);
  });

  it("counts each spelling on its own, untyped, where Harper has nothing for the language", async () => {
    memory.handle("word_families", () => null);
    memory.handle("word_types", () => null);
    memory.handle("common_words", ({ language }) => (language === "da" ? ["og", "i"] : null));
    const answer = await askRust("da", { words: ["huse", "hus"], passages: ["Et hus."], common: "da" });
    expect(answer).toEqual({ families: ["huse", "hus"], tags: [[]], common: ["og", "i"] });
  });

  it("leaves out the common words when Rust can't read them, and still answers", async () => {
    memory.handle("common_words", () => {
      throw "The Vault isn't open.";
    });
    const answer = await askRust("fr", { words: [], passages: [], common: "fr" });
    expect(answer).toEqual({ families: [], tags: [], common: null });
  });
});

/** A worker as the page sees it, running the real worker's side (`serve`): what's posted is copied, as a worker's messages are, and kept. */
function fakeWorker(engine = new ProseEngine()) {
  const posted: ToEngine[] = [];
  const port: EnginePort = {
    onmessage: null,
    onerror: null,
    postMessage(m) {
      const copy = structuredClone(m);
      posted.push(copy);
      setTimeout(() => listen(copy));
    },
    terminate() {},
  };
  const listen = serve((m: FromEngine) => setTimeout(() => port.onmessage?.({ data: structuredClone(m) })), engine);
  return { start: () => port, posted, requests: () => posted.flatMap((m) => (m.kind === "stats" ? [m.request] : [])) };
}

/** A Work's editor, as far as the Prose stats read it. */
const work = (doc: string) => EditorState.create({ doc, extensions: [paragraphs(false), inclusions(), readerProse()] });

describe("what the page sends the Prose stats engine", () => {
  it("sends a version's reader text once: the Prose panel and the Echo Marks asking in it share one sending", async () => {
    const worker = fakeWorker();
    const analyst = new Analyst(worker.start);
    const state = work("She looked. He looked back.\n\nShe looked again.");
    const panel = await analyst.statsFor(state, "en-GB", {}, false);
    const marks = await analyst.statsFor(state, "en-GB", {}, false, 0, state.doc.length, true);
    const [first, second] = worker.requests() as Request[];
    expect([first.version, second.version]).toEqual([readerProseOf(state).version, readerProseOf(state).version]);
    expect(first.whole?.text).toBe(state.doc.toString());
    expect(second.whole).toBeUndefined();
    expect(panel.words.map((w) => [w.family, w.count])).toEqual([["look", 3], ["again", 1], ["back", 1]]);
    expect(marks.echoes.map((e) => [e.family, e.at.length])).toEqual(panel.echoes.map((e) => [e.family, e.at.length]));
  });

  it("sends the next version after an edit, and the engine reads again only the passage that changed", async () => {
    const readings: StatsText[] = [];
    const worker = fakeWorker(new ProseEngine((reader, previous) => {
      const reading = read(reader, previous);
      readings.push(reading);
      return reading;
    }));
    const analyst = new Analyst(worker.start);
    const before = work("She looked.\n\nHe looked back.\n\nShe looked again.");
    await analyst.statsFor(before, "en-GB", {}, false);
    const after = before.update({ changes: { from: 10, insert: " away" } }).state;
    const stats = await analyst.statsFor(after, "en-GB", {}, false);
    const [first, second] = worker.requests() as Request[];
    expect(second.version).toBe(readerProseOf(after).version);
    expect(second.version).not.toBe(first.version);
    expect(second.whole?.text).toBe(after.doc.toString());
    expect(stats.words.map((w) => [w.family, w.count])).toEqual([["look", 3], ["again", 1], ["away", 1], ["back", 1]]);
    // Only the passage typed in is read, and typed by Harper, again.
    const [was, is] = readings.map((r) => r.prose.passages());
    expect(is[0].read()).not.toBe(was[0].read());
    expect(is.slice(1).every((p, i) => p.read() === was[i + 1].read())).toBe(true);
    expect(memory.calls("word_types").map((c) => c.paragraphs)).toEqual([["She looked.", "He looked back.", "She looked again."], ["She looked away."]]);
  });

  it("sends a Chapter's reader text once per version too, and the Work's not again", async () => {
    const worker = fakeWorker();
    const analyst = new Analyst(worker.start);
    const state = withInclusion();
    const two = CHAPTER_TWO();
    await analyst.statsFor(state, "en-GB", {}, false, two.from, two.to);
    await analyst.statsFor(state, "en-GB", {}, true, two.from, two.to);
    await analyst.statsFor(state, "en-GB", {}, false, 0, state.doc.length, true);
    const sent = (worker.requests() as Request[]).map((r) => [r.whole !== undefined, r.scope?.reader?.text ?? null]);
    expect(sent).toEqual([[true, "= Two\nHe looked back. She looked again."], [false, null], [false, null]]);
  });
});

/** A Work in two Chapters, an Inclusion in the first. */
const DOC = `= One\nShe looked. ${INCLUSION}\n\n= Two\nHe looked back. She looked again.`;
const CHAPTER_TWO = () => ({ from: DOC.indexOf("= Two"), to: DOC.length });

function withInclusion(): EditorState {
  const view: InclusionView = {
    at: DOC.indexOf(INCLUSION), work: "Storm", label: "Storm", chapter: null, text: "It rained and rained.", missing: null, language: "en", paragraphs: "blank",
    whole: true, starts: 0, comments: [], split: null, styles: [], annotations: [], stamp: 1,
  };
  return work(DOC).update({ effects: setInclusions.of([view]) }).state;
}

/** What the panel shows of the stats, and where each word is. */
const shown = (stats: Stats) => ({
  words: stats.words, echoes: stats.echoes, phrases: stats.phrases, sentences: stats.sentences, common: stats.common,
  places: Array.from(stats.positions.from, (_, i) => placeAt(stats, i)),
});

describe("the engine on the page", () => {
  afterEach(() => vi.restoreAllMocks());

  it("works out the same stats as the worker, and as from the reader text built whole, the Work's text sent once per version", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const state = withInclusion();
    const two = CHAPTER_TWO();
    const asks = [[0, state.doc.length, false], [two.from, two.to, false], [0, state.doc.length, true]] as const;
    // As it was: the engine sent the reader text, built whole, with every request.
    const plain = new ProseEngine();
    const askRustFor = (need: Need) => askRust("en-GB", need);
    const before: Stats[] = [];
    for (const [i, [from, to, echoesOnly]] of asks.entries()) {
      const scope = from === 0 && to === state.doc.length ? null : { from, to, reader: readerOf(state, from, to) };
      before.push(await plain.stats({ version: i, whole: readerOf(state), scope, language: "en-GB", hidden: [], window: 50, showCommon: false, echoesOnly }, askRustFor));
    }
    const inWorker = new Analyst(fakeWorker().start);
    const engines = vi.spyOn(ProseEngine.prototype, "stats");
    const onPage = new Analyst(() => {
      throw new Error("No workers here.");
    });
    for (const [i, [from, to, echoesOnly]] of asks.entries()) {
      expect(shown(await onPage.statsFor(state, "en-GB", {}, false, from, to, echoesOnly))).toEqual(shown(before[i]));
    }
    expect(engines.mock.calls.map(([r]) => r.whole !== undefined)).toEqual([true, false, false]);
    for (const [i, [from, to, echoesOnly]] of asks.entries()) {
      expect(shown(await inWorker.statsFor(state, "en-GB", {}, false, from, to, echoesOnly))).toEqual(shown(before[i]));
    }
  });

  it("is sent the texts of what the worker was asked, if the worker fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const worker = fakeWorker();
    const port = worker.start();
    const post = port.postMessage.bind(port);
    let failing = false;
    port.postMessage = (m) => (failing ? setTimeout(() => port.onerror?.(new Error("The worker stopped."))) : post(m));
    const analyst = new Analyst(() => port);
    const state = work("She looked. He looked back.");
    await analyst.statsFor(state, "en-GB", {}, false);
    failing = true;
    const engines = vi.spyOn(ProseEngine.prototype, "stats");
    const stats = await analyst.statsFor(state, "en-GB", {}, false, 0, state.doc.length, true);
    expect(engines.mock.calls.map(([r]) => r.whole?.text)).toEqual(["She looked. He looked back."]);
    expect(stats.echoes.map((e) => e.family)).toEqual(["look"]);
  });
});
