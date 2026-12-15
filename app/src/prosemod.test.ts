import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { memory } from "./backend/memory";
import { inclusions } from "./inclusions";
import { paragraphs } from "./paragraphview";
import { serve, type FromEngine, type Request, type ToEngine } from "./proseengine";
import { Analyst, askRust, type EnginePort } from "./prosemod";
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
function fakeWorker() {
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
  const listen = serve((m: FromEngine) => setTimeout(() => port.onmessage?.({ data: structuredClone(m) })));
  return { start: () => port, posted, requests: () => posted.flatMap((m) => (m.kind === "stats" ? [m.request] : [])) };
}

/** A Work's editor, as far as the Prose stats read it. */
const work = (doc: string) => EditorState.create({ doc, extensions: [paragraphs(false), inclusions(), readerProse()] });

describe("what the page sends the Prose stats engine", () => {
  it("sends a version's reader text once: the Prose panel and the Echo Marks asking in it share one sending", async () => {
    const worker = fakeWorker();
    const analyst = new Analyst(worker.start);
    const state = work("She looked. He looked back.

She looked again.");
    const panel = await analyst.statsFor(state, "en-GB", {}, false);
    const marks = await analyst.statsFor(state, "en-GB", {}, false, 0, state.doc.length, true);
    const [first, second] = worker.requests() as Request[];
    expect([first.version, second.version]).toEqual([readerProseOf(state).version, readerProseOf(state).version]);
    expect(first.whole?.text).toBe(state.doc.toString());
    expect(second.whole).toBeUndefined();
    expect(panel.words.map((w) => [w.family, w.count])).toEqual([["look", 3], ["back", 1], ["again", 1]]);
    expect(marks.echoes.map((e) => [e.family, e.at.length])).toEqual(panel.echoes.map((e) => [e.family, e.at.length]));
  });
});
