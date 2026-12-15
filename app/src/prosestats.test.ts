import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { paragraphs } from "./paragraphview";
import { readerProse, readerProseOf } from "./readerprose";
import type { Paragraphs } from "./prose";
import { inclusions, readerOf, setInclusions, type Reader } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";
import { hiddenWords, hideSetting, namesOf, placeAt, placeSpan, read, statsOf, windowOf, type Options, type TagWord } from "./prosestats";

/** A Work's own text, all of it, as the reader text. */
const own = (text: string, setting: Paragraphs = "blank"): Reader => ({ text, pieces: [{ from: 0, to: text.length, at: 0, inclusion: null }], paragraphs: setting });

/** Harper's word types, as far as these tests need: the words in `common` are pronouns or determiners, the rest nouns. */
function fakeTags(common: string[]): (text: string) => TagWord[] {
  const set = new Set(common);
  return (text) => [...text.matchAll(/[\p{L}']+/gu)].map((m) => ({ from: m.index, to: m.index + m[0].length, tag: set.has(m[0].toLowerCase()) ? "PRON" : "NOUN" }));
}

const COMMON = ["she", "he", "i", "it", "they", "the", "a", "was", "and", "out", "back", "then", "to", "of"];

function statsIn(text: string, more: Partial<Options> = {}, reader: Reader = own(text)) {
  const reading = read(reader);
  const english = more.english ?? true;
  return statsOf(reading, {
    english,
    families: new Map([["looked", "look"], ["looking", "look"], ["looks", "look"], ["saw", "see"]]),
    tags: fakeTags(COMMON),
    commonList: null,
    names: namesOf(reading, english),
    hidden: new Set(),
    window: 50,
    showCommon: false,
    ...more,
  });
}

describe("reading the text as the word count does", () => {
  const samples = [
    "She said, \"It's late.\" #scene-break() // a note\nAfter.",
    "#epigraph[Every word] /* not this */ counts",
    "= The rain\nGulls _flew_. Mr. Holm met *Dr.* Ali.\n\n= Two\nIt was 3.50 kroner\\* then…and cold.",
    "“Go!” she said. “Now.” He went.\n\nThe rain\nhad stopped. Gulls\n\nflew",
    "",
  ];

  it("finds the same words and sentences the count line counts, under either Paragraph setting", () => {
    const more = [
      'The sum $x + y$ is `raw code` at https://example.com and #epigraph(from: "Anan Ito")[Rain fell.]',
      "He ran.#footnote[She said, \"Wait here.\" Then left.] Away <here> @there.",
    ];
    for (const atLine of [false, true]) {
      for (const text of [...samples, ...more]) {
        const work = readerProseOf(EditorState.create({ doc: text, extensions: [paragraphs(atLine), inclusions(), readerProse()] }));
        const counts = work.counts();
        const reading = read(work.reader());
        expect(reading.tokens, text).toHaveLength(counts.words);
        expect(reading.sentences, text).toHaveLength(counts.sentences);
      }
    }
    expect(read(own("She left. He stayed!")).sentences.map((s) => s.text)).toEqual(["She left.", "He stayed!"]);
  });

  it("reads a Work with its Inclusions written out, as the count does", () => {
    const view: InclusionView = { at: 6, work: "Storm", label: "Storm", text: "It rained.", missing: null, language: "", paragraphs: "blank", whole: true, starts: 0, comments: [], chapter: null, split: null, styles: [], annotations: [], stamp: 1 };
    let state = EditorState.create({ doc: "Intro\n￼\nAfter.", extensions: inclusions() });
    state = state.update({ effects: setInclusions.of([view]) }).state;
    const reader = readerOf(state);
    expect(reader.text).toBe("Intro\nIt rained.\nAfter.");
    const stats = statsIn(reader.text, { showCommon: true }, reader);
    // "rained" is on the Inclusion's character; "After" is in the Work's own text.
    expect(stats.words.find((w) => w.family === "rained")?.at.map((i) => placeAt(stats, i))).toEqual([{ from: 6, to: 7, included: "Storm" }]);
    expect(stats.words.find((w) => w.family === "after")?.at.map((i) => placeAt(stats, i))).toEqual([{ from: 8, to: 13, included: null }]);
  });
});

describe("the words used most", () => {
  it("counts a Word family together, without common words unless asked", () => {
    const stats = statsIn("She looked out. He was looking back. It looks fine.");
    expect(stats.words.map((w) => [w.family, w.count])).toEqual([["look", 3], ["fine", 1]]);
    expect(stats.words[0].forms).toEqual([["looked", 1], ["looking", 1], ["looks", 1]]);
    expect(placeAt(stats, stats.words[0].at[0])).toEqual({ from: 4, to: 10, included: null });
    expect(statsIn("She looked out. She smiled.", { showCommon: true }).words[0]).toMatchObject({ family: "she", count: 2 });
  });

  it("counts each spelling on its own in another language, leaving out its list's common words", () => {
    const stats = statsIn("Hun kiggede ud. Han kiggede og kiggede.", { english: false, commonList: new Set(["hun", "han", "og", "ud"]) });
    expect(stats.words.map((w) => [w.family, w.count])).toEqual([["kiggede", 3]]);
    expect(stats.english).toBe(false);
  });

  it("leaves out Hidden words", () => {
    expect(statsIn("She looked at Anna. Anna looked back.", { hidden: new Set(["Anna"]) }).words.map((w) => w.family)).toEqual(["look", "at"]);
  });

  it("counts a name apart from the same word in lowercase, and never as a common word", () => {
    const stats = statsIn("Will came. I will go. Then Will left, and Will's dog too.");
    // "Will" at the start of a sentence: the Work has "will" too, so it goes with that.
    expect(stats.words.find((w) => w.family === "Will")?.count).toBe(2);
    expect(stats.words.find((w) => w.family === "will")?.count).toBe(2);
    // A name the Work never has in lowercase is one at a sentence's start too.
    expect(statsIn("Anna ran. Then Anna sat.").words.find((w) => w.family === "Anna")?.count).toBe(2);
  });
});

describe("Echoes", () => {
  it("finds a Word family used again within the window", () => {
    const echoes = statsIn("She looked out. He was looking back.").echoes;
    expect(echoes).toHaveLength(1);
    expect(echoes[0]).toMatchObject({ family: "look", gap: 4, forms: ["looked", "looking"] });
    expect(statsIn("She looked out. He was looking back.", { window: 3 }).echoes).toHaveLength(0);
  });

  it("makes three uses close together one Echo", () => {
    const echoes = statsIn("He looked. She looked. They looked.").echoes;
    expect(echoes.map((e) => e.at.length)).toEqual([3]);
  });

  it("runs across paragraphs but not a heading, a Story element or a Footnote's edge", () => {
    expect(statsIn("He looked.\n\nShe looked.").echoes).toHaveLength(1);
    expect(statsIn("He looked.\n\n= Two\n\nShe looked.").echoes).toHaveLength(0);
    expect(statsIn("He looked.\n#scene-break()\nShe looked.").echoes).toHaveLength(0);
    expect(statsIn("He looked.#footnote[She looked.] Away.").echoes).toHaveLength(0);
    // Emphasis is read through.
    expect(statsIn("He looked. #emph[She looked.]").echoes).toHaveLength(1);
  });

  it("runs across Paragraphs at every line ending, but never across a Gap", () => {
    const atLine = (text: string) => statsIn(text, {}, own(text, "line")).echoes;
    expect(atLine("He looked.\nShe looked.")).toHaveLength(1);
    expect(atLine("He looked.\n\nShe looked.")).toHaveLength(0);
    // A `[` in a comment or raw text hides no Gap: they're found as the Page preview prints them.
    expect(atLine("He looked. /* [ */\n\nShe looked.")).toHaveLength(0);
    expect(atLine("He looked at `[`.\n\nShe looked.")).toHaveLength(0);
  });

  it("never runs across an Inclusion's edge", () => {
    const view: InclusionView = { at: 11, work: "Storm", label: "Storm", text: "They looked.", missing: null, language: "", paragraphs: "blank", whole: true, starts: 0, comments: [], chapter: null, split: null, styles: [], annotations: [], stamp: 1 };
    let state = EditorState.create({ doc: "He looked.\n￼\nShe looked.", extensions: inclusions() });
    state = state.update({ effects: setInclusions.of([view]) }).state;
    const reader = readerOf(state);
    expect(reader.text).toBe("He looked.\nThey looked.\nShe looked.");
    expect(statsIn(reader.text, {}, reader).echoes).toHaveLength(0);
    // The same text as the Work's own: one stretch.
    expect(statsIn(reader.text).echoes).toHaveLength(1);
  });

  it("leaves out common words and Hidden words", () => {
    expect(statsIn("She ran. She sat.").echoes).toHaveLength(0);
    expect(statsIn("He looked. She looked.", { hidden: new Set(["look"]) }).echoes).toHaveLength(0);
  });
});

describe("Repeated phrases", () => {
  it("lists one used three times, and not the shorter ones inside it", () => {
    const stats = statsIn("She took a deep breath. He took a deep breath. They took a deep breath. I took a deep bath.");
    const phrases = stats.phrases;
    // "took a deep" is used once more on its own, so it's listed too; "a deep breath" isn't.
    expect(phrases.map((p) => [p.text, p.count])).toEqual([["took a deep", 4], ["took a deep breath", 3]]);
    expect(placeSpan(stats, ...phrases[1].at[0])).toEqual({ from: 4, to: 22, included: null });
  });

  it("needs a word that isn't common, and stops at punctuation and a sentence's end", () => {
    expect(statsIn("And she was. And she was. And she was.").phrases).toHaveLength(0);
    expect(statsIn("Rain fell hard. Rain fell hard. Rain fell hard.").phrases.map((p) => p.text)).toEqual(["rain fell hard"]);
    expect(statsIn("Rain fell, hard rain. Rain fell, hard rain. Rain fell, hard rain.").phrases).toEqual([]);
    expect(statsIn("It fell. Hard rain came. It fell. Hard rain came. It fell. Hard rain came.").phrases.map((p) => p.text)).toEqual(["hard rain came"]);
  });

  it("ignores capitals", () => {
    expect(statsIn("Took a deep breath. She took a deep breath. He took a deep breath.").phrases.map((p) => p.text)).toEqual(["took a deep breath"]);
  });
});

describe("sentences", () => {
  it("says how many, how long, and the longest", () => {
    const s = statsIn("One two three. Four five. Six.").sentences;
    expect(s.count).toBe(3);
    expect(s.average).toBe(2);
    expect(s.buckets[0]).toEqual({ label: "1–5", count: 3 });
    expect(s.longest[0]).toMatchObject({ words: 3, text: "One two three." });
  });

  it("finds the words that start sentences most, common ones too", () => {
    const s = statsIn("She ran. She sat. She looked. He left.").sentences;
    expect(s.openings).toEqual([expect.objectContaining({ family: "she", count: 3, share: 0.75 })]);
  });
});

describe("settings", () => {
  it("keeps Hidden words and the window per Work", () => {
    const [key, value] = hideSetting("Anna", true);
    expect(hiddenWords({ [key]: value, "prose.hide.gone": "" })).toEqual(["Anna"]);
    expect(windowOf({})).toBe(50);
    expect(windowOf({ "prose.echo-window": "20" })).toBe(20);
    expect(windowOf({ "prose.echo-window": "nonsense" })).toBe(50);
  });
});
