import { beforeEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { memory } from "./backend/memory";
import type { ModSettings } from "./bindings/ModSettings";
import { markSources, type Mark } from "./marks";
import { noSettings, type ModContext } from "./mods";
import { paragraphs } from "./paragraphview";
import { forgetSpelling, spellchecker } from "./spellmod";

/** A Dictionary that knows a few words (null: none for the language), and suggests for "teh". */
function dictionary(knows: string[] | null) {
  memory.handle("spell_check", ({ words }) => (knows === null ? null : words.filter((w) => !knows.includes(w.toLowerCase()))));
  memory.handle("spell_suggest", ({ word }) => (word.toLowerCase() === "teh" ? ["the", "tea"] : []));
}

/** The words the Dictionary was asked about, each time. */
const asked = () => memory.calls("spell_check").map((c) => c.words);

const KNOWN = ["the", "rain", "fell", "on", "and", "saw", "left", "then", "she", "said", "it", "was"];

async function marksOf(doc: string, settings: Partial<ModSettings> = {}, set: ModContext["setSetting"] = () => {}) {
  const ctx: ModContext = { language: "en-GB", settings: { ...noSettings(), ...settings }, setSetting: set };
  const state = EditorState.create({ doc, extensions: [paragraphs(false), spellchecker(ctx)] });
  const marks = await state.facet(markSources)[0].find(state);
  return { state, marks };
}

const brief = (marks: Mark[]) => marks.map((m) => `${m.level}:${m.rule}:${m.from}-${m.to}`);

describe("the Spellchecker", () => {
  beforeEach(() => forgetSpelling());

  it("marks unknown words as Mistakes, and those that look like names as Queries", async () => {
    dictionary(KNOWN);
    // "Kvothe" starts a sentence, but the Work capitalises it mid-sentence too: a name.
    const { marks } = await marksOf("Teh rain fell. Kvothe left. Then she saw Kvothe and Bast.");
    expect(brief(marks)).toEqual(["mistake:unknown:0-3", "query:name:15-21", "query:name:41-47", "query:name:52-56"]);
    expect(marks.every((m) => m.dismissAs === "word" && m.dismissExact && m.actions?.length === 2)).toBe(true);
  });

  it("takes neither the first word of quoted speech nor one after a sentence's end as a name, but one after \"Mr.\"", async () => {
    dictionary([...KNOWN, "he", "here", "mr"]);
    const doc = 'He said, "Wait here." Bast left. Then Mr. Kvothe left.';
    const { marks } = await marksOf(doc);
    expect(marks.map((m) => `${m.rule}:${doc.slice(m.from, m.to)}`)).toEqual(["unknown:Wait", "unknown:Bast", "name:Kvothe"]);
  });

  it("checks headings and the text of Story elements, but not their code", async () => {
    dictionary(KNOWN);
    const doc = "= Teh Rain\n\n#epigraph(from: \"Anan\")[Teh rain fell.]";
    const { marks } = await marksOf(doc);
    expect(marks.map((m) => `${m.rule}:${doc.slice(m.from, m.to)}`)).toEqual(["unknown:Teh", "unknown:Teh"]);
  });

  it("asks the Dictionary only about words it hasn't asked about before", async () => {
    dictionary(KNOWN);
    await marksOf("Teh rain fell.");
    await marksOf("Teh rain fell on teh rain.");
    expect(asked()).toEqual([["Teh", "rain", "fell"], ["on", "teh"]]);
  });

  it("leaves the Author's own words alone: the Work's Allowed words and the Added words for its language", async () => {
    dictionary(KNOWN);
    const settings = {
      work: { "spellcheck.allow.Kvothe": "on" },
      vault: { "spellcheck.word.en.wrtier": "add", "spellcheck.word.da.teh": "add" },
    };
    const { marks } = await marksOf("Teh Wrtier saw Kvothe, KVOTHE and kvothe.", settings);
    expect(marks.map((m) => m.from)).toEqual([0, 34]); // "Teh" (added for Danish only) and "kvothe"
    expect(asked()[0]).not.toContain("Wrtier");
  });

  it("marks nothing where there's no Dictionary for the language", async () => {
    dictionary(null);
    expect((await marksOf("Teh rain.")).marks).toEqual([]);
  });

  it("checks neither rule once it's switched off in the Work", async () => {
    dictionary(KNOWN);
    const { marks } = await marksOf("Teh rain fell on Kvothe.", { work: { "spellcheck.rule.name": "off" } });
    expect(brief(marks)).toEqual(["mistake:unknown:0-3"]);
  });

  it("allows a word in the Work or adds it to the Dictionary for its language, without a capital only a sentence put there", async () => {
    dictionary(KNOWN);
    const set: [string, string, string][] = [];
    const { marks } = await marksOf("Teh rain fell on Kvothe.", {}, (scope, key, value) => set.push([scope, key, value]));
    for (const m of marks) for (const a of m.actions ?? []) a.run();
    expect(set).toEqual([
      ["work", "spellcheck.allow.teh", "on"],
      ["vault", "spellcheck.word.en.teh", "add"],
      ["work", "spellcheck.allow.Kvothe", "on"],
      ["vault", "spellcheck.word.en.Kvothe", "add"],
    ]);
  });

  it("asks for Suggestions only when they're shown, capitalised as typed, as edits to the word", async () => {
    dictionary(KNOWN);
    const { state, marks } = await marksOf("It was *Teh* rain.");
    const teh = marks[0];
    expect(teh.suggestions).toEqual([]);
    expect(memory.calls("spell_suggest")).toEqual([]);
    const suggestions = await teh.suggest!(teh, state);
    expect(suggestions.map((s) => s.label)).toEqual(["The", "Tea"]);
    expect(suggestions[0].edits).toEqual([{ from: 9, to: 11, insert: "he" }]);
    expect(memory.calls("spell_suggest")).toEqual([{ language: "en-GB", word: "Teh" }]);
  });
});
