import { describe, expect, it } from "vitest";
import { memory } from "./backend/memory";
import { askRust } from "./prosemod";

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
