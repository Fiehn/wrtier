import { describe, expect, it } from "vitest";
import type { Reader } from "./inclusions";
import { ProseEngine, type Answer, type Need, type Request } from "./proseengine";

const own = (text: string): Reader => ({ text, pieces: [{ from: 0, to: text.length, at: 0, inclusion: null }] });

function request(text: string, language = "en-GB", more: Partial<Request> = {}): Request {
  return { whole: own(text), scope: null, language, hidden: [], window: 50, showCommon: false, ...more };
}

/** Answers like Rust, as far as these tests need, and keeps what it was asked. */
function asker() {
  const asked: Need[] = [];
  const ask = async (need: Need): Promise<Answer> => {
    asked.push(need);
    return {
      families: need.words.map((w) => (w === "looked" ? "look" : w)),
      tags: need.passages.map((t) => [...t.matchAll(/\p{L}+/gu)].map((m) => ({ from: m.index, to: m.index + m[0].length, tag: ["she", "he"].includes(m[0].toLowerCase()) ? "PRON" : "VERB" }))),
      common: need.common === "da" ? ["og"] : null,
    };
  };
  return { asked, ask };
}

describe("the Prose stats engine", () => {
  it("asks only for what it doesn't know, and keeps it", async () => {
    const engine = new ProseEngine();
    const { asked, ask } = asker();
    const stats = await engine.stats(request("She looked. He looked."), ask);
    expect(stats.words.map((w) => [w.family, w.count])).toEqual([["look", 2]]);
    expect(asked).toHaveLength(1);
    expect(asked[0].words.sort()).toEqual(["he", "looked", "she"]);
    // The same text again: nothing to ask. A paragraph more: only it.
    await engine.stats(request("She looked. He looked.", "en-GB", { showCommon: true }), ask);
    expect(asked).toHaveLength(1);
    await engine.stats(request("She looked. He looked.\n\nShe ran."), ask);
    expect(asked[1]).toEqual({ words: ["ran"], passages: ["She ran."], common: null });
  });

  it("asks for another language's common words once, and again once forgotten", async () => {
    const engine = new ProseEngine();
    const { asked, ask } = asker();
    const stats = await engine.stats(request("Han og hun og han.", "da"), ask);
    expect(stats.common).toBe("list");
    expect(stats.words.map((w) => w.family)).toEqual(["han", "hun"]);
    await engine.stats(request("Han og hun.", "da"), ask);
    expect(asked.map((n) => n.common)).toEqual(["da"]);
    engine.forgetCommon();
    await engine.stats(request("Han og hun.", "da"), ask);
    expect(asked.map((n) => n.common)).toEqual(["da", "da"]);
    expect((await engine.stats(request("Hej.", "sv"), ask)).common).toBe("none");
  });

  it("works out a stretch's stats with the whole Work's names", async () => {
    const engine = new ProseEngine();
    const { ask } = asker();
    const text = "Then Anna left. Anna ran.";
    // Only "Anna ran.": at a sentence's start, but a name of the Work's.
    const stats = await engine.stats(request(text, "en-GB", { scope: { text: "Anna ran.", pieces: [{ from: 0, to: 9, at: 16, inclusion: null }] } }), ask);
    expect(stats.words.find((w) => w.family === "Anna")?.count).toBe(1);
    expect(stats.positions.from[0]).toBe(16);
  });
});
