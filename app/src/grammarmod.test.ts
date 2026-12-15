import { describe, expect, it, vi, type Mock } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { backend } from "./backend";
import { memory } from "./backend/memory";
import type { Found } from "./bindings/Found";
import type { ModSettings } from "./bindings/ModSettings";
import { levelOf, marksFrom } from "./grammar";
import { dialectOf, GRAMMAR, GrammarAnswers, grammarChecker, OFF_BY_DEFAULT, ruleSetting, rulesOff } from "./grammarmod";
import { markSources, type Mark } from "./marks";
import { noSettings, type Mod, type ModAtWork, type ModContext } from "./mods";
import { paragraphs } from "./paragraphview";
import { readProse } from "./prose";
import { WorkSetup } from "./worksetup";

/**
 * A Harper with every rule on, SpellCheck aside (grammar.rs): it finds "a apple" (AnA), "the the"
 * (RepeatedWords) and "very" (BoringWords, which the Grammar checker has off by default).
 */
function harper() {
  memory.handle("grammar_check", ({ language, paragraphs }) => {
    if (!["", "en"].includes(language.split("-")[0])) return null;
    return paragraphs.map((p) => {
      const found: Found[] = [];
      for (const m of p.matchAll(/\ba apple/g)) {
        found.push({ from: m.index, to: m.index + 1, rule: "AnA", kind: "Miscellaneous", message: "Use “an” here.", suggestions: [{ kind: "replace", text: "an" }] });
      }
      for (const m of p.matchAll(/\bvery\b/g)) {
        found.push({ from: m.index, to: m.index + 4, rule: "BoringWords", kind: "Enhancement", message: "“very” says little.", suggestions: [] });
      }
      for (const m of p.matchAll(/\bthe the\b/g)) {
        found.push({ from: m.index, to: m.index + 7, rule: "RepeatedWords", kind: "Repetition", message: "The word “the” is repeated.", suggestions: [{ kind: "replace", text: "the" }] });
      }
      return found;
    });
  });
}

/** What Harper was asked, each time. */
const asked = () => memory.calls("grammar_check");

/** The Grammar checker's Marks in `doc`, once Harper has answered (each look with answers of its own, unless given `answers`). */
async function marksOf(doc: string, settings: Partial<ModSettings> = {}, language = "en-GB", atLine = false, answers = new GrammarAnswers()) {
  const ctx: ModContext = { language, settings: { ...noSettings(), ...settings }, setSetting: () => {} };
  const state = EditorState.create({ doc, extensions: [paragraphs(atLine), grammarChecker(ctx, answers)] });
  const sources = state.facet(markSources);
  const marks = sources.length ? await sources[0].find(state) : [];
  return { state, marks };
}

const brief = (marks: Mark[]) => marks.map((m) => `${m.level}:${m.rule}:${m.from}-${m.to}`);

/** The text after accepting a Mark's first Suggestion. */
const accepted = (state: EditorState, mark: Mark) => state.update({ changes: mark.suggestions[0].edits }).state.doc.toString();

describe("the Grammar checker's reading", () => {
  /** The passage `src` is, read with Paragraphs ending at a blank line. */
  const passage = (src: string) => readProse(src, "blank").passages()[0];

  it("marks the text as typed, and a Suggestion changes only what differs, leaving markup be", () => {
    const src = "She saw *a* apple.";
    const [mark] = marksFrom(passage(src), [{ from: 8, to: 9, rule: "AnA", kind: "Grammar", message: "m", suggestions: [{ kind: "replace", text: "an" }] }], "grammar");
    expect(src.slice(mark.from, mark.to)).toBe("a");
    const state = EditorState.create({ doc: src });
    expect(accepted(state, mark)).toBe("She saw *an* apple.");
    expect(mark.suggestions[0].label).toContain("an apple");
  });

  it("marks nothing Harper found across something left out, since accepting it would edit the code", () => {
    expect(marksFrom(passage("one#v(1em)two"), [{ from: 0, to: 7, rule: "R", kind: "Grammar", message: "m", suggestions: [] }], "grammar")).toEqual([]);
  });

  it("makes typos and repeated words Mistakes, grammar Rule breaks, and style Queries", () => {
    expect(["Typo", "Repetition", "Grammar", "Punctuation", "Style", "WordChoice", "Whatever"].map(levelOf))
      .toEqual(["mistake", "mistake", "rule", "rule", "query", "query", "query"]);
  });
});

describe("the Grammar checker", () => {
  it("marks what Harper finds, with Suggestions that put it right", async () => {
    harper();
    const { state, marks } = await marksOf("She bought a apple.\n\nI saw the the cat.");
    expect(brief(marks)).toEqual(["query:AnA:11-12", "mistake:RepeatedWords:27-34"]);
    expect(accepted(state, marks[0])).toBe("She bought an apple.\n\nI saw the the cat.");
    expect(accepted(state, marks[1])).toBe("She bought a apple.\n\nI saw the cat.");
  });

  it("sends each passage on one line, each Footnote apart, and never a heading or a Story element's text", async () => {
    harper();
    const doc = "= A apple\n\n#epigraph[A apple.]\n\nShe saw *a* apple\nand the the pear.#footnote[I ate a apple.]";
    const { marks } = await marksOf(doc);
    expect(asked().map((a) => a.paragraphs)).toEqual([["She saw a apple and the the pear.", "I ate a apple."]]);
    expect(marks.map((m) => [m.rule, doc.slice(m.from, m.to), m.from])).toEqual([
      ["AnA", "a", doc.indexOf("*a*") + 1],
      ["RepeatedWords", "the the", doc.indexOf("the the")],
      ["AnA", "a", doc.indexOf("a apple.]")],
    ]);
  });

  it("follows the Work's Paragraph setting", async () => {
    harper();
    const { marks } = await marksOf("She bought\na apple.", {}, "en-GB", true);
    expect(asked()[0].paragraphs).toEqual(["She bought", "a apple."]);
    expect(brief(marks)).toEqual(["query:AnA:11-12"]);
  });

  it("asks Harper only about passages it hasn't asked about before", async () => {
    harper();
    const ctx: ModContext = { language: "en-GB", settings: noSettings(), setSetting: () => {} };
    const ext = [paragraphs(false), grammarChecker(ctx, new GrammarAnswers())];
    const look = (doc: string) => {
      const state = EditorState.create({ doc, extensions: ext });
      return state.facet(markSources)[0].find(state);
    };
    await look("One.\n\nTwo.");
    await look("One.\n\nTwo.\n\nThree.");
    expect(asked().map((a) => a.paragraphs)).toEqual([["One.", "Two."], ["Three."]]);
  });

  it("asks Harper with every rule on, marks none of the rules the Work has off, and asks nothing for a Work not in English", async () => {
    harper();
    const answers = new GrammarAnswers();
    const doc = "She bought a apple, very ripe.";
    const rules = async (work: Record<string, string>, language = "en-GB") => (await marksOf(doc, { work }, language, false, answers)).marks.map((m) => m.rule);
    expect(await rules({})).toEqual(["AnA"]); // BoringWords is off by default
    expect(await rules({ "grammar.rule.AnA": "off" })).toEqual([]);
    expect(await rules({ "grammar.rule.BoringWords": "on" })).toEqual(["AnA", "BoringWords"]);
    expect(await rules({}, "da")).toEqual([]);
    expect(asked()).toEqual([{ language: "en-GB", paragraphs: [doc] }]);
  });

  it("knows the rules switched off, and which kind of English a Work is checked as", () => {
    expect(rulesOff({ "grammar.rule.LongSentences": "off", "grammar.rule.AnA": "off", "grammar.rule.Dashes": "", "spellcheck.rule.name": "off" }))
      .toEqual(["AnA", ...OFF_BY_DEFAULT].sort());
    // Off by default until switched on.
    expect(rulesOff({})).toEqual([...OFF_BY_DEFAULT].sort());
    expect(rulesOff({ "grammar.rule.LongSentences": "on", "grammar.rule.CommaSplice": "off" })).toEqual(["BoringWords", "CommaSplice", "Excellent", "OxfordComma", "SentenceCapitalization"]);
    expect(["en-US", "en-gb", "en", "", "en-ZA", "en-AU"].map(dialectOf)).toEqual(["American", "British", "British", "British", "British", "Australian"]);
  });

  it("switches a rule by setting it only where that differs from its default", () => {
    expect(ruleSetting("AnA", false)).toEqual(["grammar.rule.AnA", "off"]);
    expect(ruleSetting("AnA", true)).toEqual(["grammar.rule.AnA", ""]);
    expect(ruleSetting("LongSentences", true)).toEqual(["grammar.rule.LongSentences", "on"]);
    expect(ruleSetting("LongSentences", false)).toEqual(["grammar.rule.LongSentences", ""]);
  });
});

// ---- What Harper found, kept once for every open Work (through WorkSetup, as the app sets the Mods up) ----

/** The Work `id` in the in-memory Vault, with the Grammar checker, in `language`. */
function work(id: string, text: string, language = "en") {
  memory.vault.texts[id] = text;
  memory.vault.preambles[id] = {
    preamble: { looks: ["Paperback"], styles: [], elements: [], title: id, author: "", language, paragraphs: "blank", raw: "" },
    rawOther: null,
  };
  memory.vault.mods[id] = [GRAMMAR];
}

/** A WorkSetup whose editors note what they're told. */
function workSetup() {
  const editors = { setParagraphs: vi.fn(), setElements: vi.fn(), setMods: vi.fn() };
  const reader = { setParagraphs: vi.fn(), setElements: vi.fn() };
  const setup = new WorkSetup({ editors, reader, library: { items: [], builtIn: [] }, error: vi.fn(), modsChanged: vi.fn(), views: { show: vi.fn() } });
  return { setup, editors };
}

/** What the Grammar checker last added to the Work `id`'s editor, as WorkSetup handed it over. */
function grammarOf(editors: { setMods: Mock }, id: string): Extension {
  const [, mods, ctx] = editors.setMods.mock.calls.filter(([to]) => to === id).slice(-1)[0] as [string, (Mod | ModAtWork)[], ModContext?];
  for (const m of mods) {
    if ("mod" in m) {
      if (m.mod.id === GRAMMAR) return m.extension ?? [];
    } else if (m.id === GRAMMAR) return m.editor!(ctx!);
  }
  throw new Error(`${id} has no Grammar checker`);
}

/** The Grammar checker's Marks in the Work `id`'s editor, once Harper has answered, as "rule:text". */
async function grammarMarks(editors: { setMods: Mock }, id: string) {
  const doc = memory.vault.texts[id];
  const state = EditorState.create({ doc, extensions: [paragraphs(false), grammarOf(editors, id)] });
  const source = state.facet(markSources).find((s) => s.mod === GRAMMAR);
  return source ? (await source.find(state)).map((m) => `${m.rule}:${doc.slice(m.from, m.to)}`) : [];
}

/** Switches `rule` on or off for the Work `id`, as a Mark's card or the Mods dialog does: saved, then the Work refreshed. */
async function switchRule(setup: WorkSetup, id: string, rule: string, on: boolean) {
  const [key, value] = ruleSetting(rule, on);
  await backend.set_mod_setting({ scope: "work", id, key, value });
  await setup.refresh(id);
}

describe("what Harper found, kept once for every open Work", () => {
  it("switching a rule off or on shows or hides its Marks at once, without asking Harper again", async () => {
    harper();
    work("Rain", "The rain fell on a apple. It was very wet.");
    const { setup, editors } = workSetup();
    await setup.open("Rain");
    expect(await grammarMarks(editors, "Rain")).toEqual(["AnA:a"]); // BoringWords is off by default
    const asks = asked().length;
    expect(asks).toBe(1);

    await switchRule(setup, "Rain", "AnA", false);
    expect(await grammarMarks(editors, "Rain")).toEqual([]);
    await switchRule(setup, "Rain", "BoringWords", true);
    expect(await grammarMarks(editors, "Rain")).toEqual(["BoringWords:very"]);
    await switchRule(setup, "Rain", "AnA", true);
    await switchRule(setup, "Rain", "BoringWords", false);
    expect(await grammarMarks(editors, "Rain")).toEqual(["AnA:a"]);
    expect(asked()).toHaveLength(asks);
  });

  it("two open Works in the same kind of English ask Harper once about the passage they share", async () => {
    harper();
    work("Hail", "Hail struck a apple.", "en");
    work("Sleet", "Hail struck a apple.\n\nSleet followed.", "en-GB");
    work("Fog", "Hail struck a apple.", "en-US");
    const { setup, editors } = workSetup();
    for (const id of ["Hail", "Sleet", "Fog"]) await setup.open(id);
    const [hail, sleet] = await Promise.all([grammarMarks(editors, "Hail"), grammarMarks(editors, "Sleet")]);
    expect(hail).toEqual(["AnA:a"]);
    expect(sleet).toEqual(["AnA:a"]);
    expect(await grammarMarks(editors, "Hail")).toEqual(["AnA:a"]);
    expect(asked().flatMap((a) => a.paragraphs).sort()).toEqual(["Hail struck a apple.", "Sleet followed."]);
    // American English is asked about apart.
    expect(await grammarMarks(editors, "Fog")).toEqual(["AnA:a"]);
    expect(asked().map((a) => [a.language, a.paragraphs])).toContainEqual(["en-US", ["Hail struck a apple."]]);
  });
});

describe("the Grammar checker's answers", () => {
  it("once too much is kept, forget the passages no open Work has, and keep every open Work's", async () => {
    harper();
    const answers = new GrammarAnswers(2);
    const [rain, snow] = [{}, {}];
    for (const [editor, texts] of [[rain, ["One."]], [snow, ["Two."]], [rain, ["One.", "Three."]]] as const) {
      answers.has(editor, "en", texts);
      await answers.ask("en", [...texts]);
    }
    answers.has(rain, "en", ["One.", "Three."]); // three kept, past the two: both Works' are still open
    expect(["One.", "Two.", "Three."].map((t) => answers.get("en", t))).toEqual([[], [], []]);

    answers.closed(snow); // its tab closed
    answers.has(rain, "en", ["One.", "Three."]);
    expect(["One.", "Two.", "Three."].map((t) => answers.get("en", t))).toEqual([[], undefined, []]);
    expect(asked().map((a) => a.paragraphs)).toEqual([["One."], ["Two."], ["Three."]]);
  });

  it("asks again after a failed answer", async () => {
    let fail = true;
    memory.handle("grammar_check", ({ paragraphs }) => {
      if (fail) throw "Harper fell over";
      return paragraphs.map(() => []);
    });
    const answers = new GrammarAnswers();
    await answers.ask("en", ["She left."]);
    expect(answers.get("en", "She left.")).toBeUndefined();
    fail = false;
    await answers.ask("en", ["She left."]);
    expect(answers.get("en", "She left.")).toEqual([]);
    expect(asked()).toHaveLength(2);
  });
});
