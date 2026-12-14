import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import type { DecorationSet } from "@codemirror/view";
import { memory } from "./backend/memory";
import { noSettings, type ModContext } from "./mods";
import { paragraphs } from "./paragraphview";
import { colour, styleOf, styleSetting, syntaxHighlighting, typeOf, typeSetting, typesShown, WordTypes, type WordTypeId } from "./syntaxmod";

const TAGS: Record<string, string> = {
  she: "PRON", he: "PRON", walked: "VERB", was: "AUX", ran: "VERB", left: "VERB", slowly: "ADV", quietly: "ADV",
  truly: "ADV", fast: "ADV", old: "ADJ", house: "NOUN", and: "CCONJ", because: "SCONJ", the: "DET", then: "ADV",
};

/** A Harper that types the words it knows. */
function tagger() {
  memory.handle("word_types", ({ language, paragraphs }) => {
    if (!["", "en"].includes(language.split("-")[0])) return null;
    return paragraphs.map((p) => [...p.matchAll(/\p{L}+/gu)]
      .filter((m) => TAGS[m[0].toLowerCase()])
      .map((m) => ({ from: m.index, to: m.index + m[0].length, tag: TAGS[m[0].toLowerCase()] })));
  });
}

/** The passages Harper was asked about, each time. */
const asked = () => memory.calls("word_types").map((c) => c.paragraphs);

const ALL = new Set<WordTypeId>(["noun", "verb", "adjective", "adverb", "conjunction"]);

/** Each coloured stretch of `doc` as "text/type". */
function coloured(doc: string, decorations: DecorationSet): string[] {
  const out: string[] = [];
  decorations.between(0, doc.length, (from, to, deco) => {
    out.push(`${doc.slice(from, to)}/${String(deco.spec.class).replace("cm-word cm-word-", "")}`);
  });
  return out;
}

/** An editor's state for `doc`, its Paragraphs ending at a blank line (`atLine`: at every line ending). */
const stateOf = (doc: string, atLine = false) => EditorState.create({ doc, extensions: paragraphs(atLine) });

/** The colours of all of `doc`, once Harper has answered. */
async function colours(doc: string, shown = ALL, atLine = false) {
  tagger();
  const words = new WordTypes();
  const state = stateOf(doc, atLine);
  const first = colour(state, 0, doc.length, words, shown);
  await words.ask("en-GB", first.missing);
  return { first, words, state, after: coloured(doc, colour(state, 0, doc.length, words, shown).decorations) };
}

describe("Syntax highlighting", () => {
  it("colours nouns, verbs, adjectives, adverbs and conjunctions, and nothing else", async () => {
    const { first, after } = await colours("She walked slowly and the old house was quiet because…");
    expect(first.missing).toEqual(["She walked slowly and the old house was quiet because…"]);
    expect(coloured("", first.decorations)).toEqual([]);
    expect(after).toEqual(["walked/verb", "slowly/adverb", "and/conjunction", "old/adjective", "house/noun", "was/verb", "because/conjunction"]);
    expect(typeOf("PROPN")).toBe("noun");
    expect(typeOf("AUX")).toBe("verb");
    expect(typeOf("PRON")).toBeUndefined();
    expect(typeOf("DET")).toBeUndefined();
  });

  it("colours the word as typed, not the markup around it", async () => {
    const { after } = await colours("She *quietly* left /* a note */ slowly.");
    expect(after).toEqual(["quietly/adverb", "left/verb", "slowly/adverb"]);
  });

  it("colours only the word types the Vault hasn't switched off", async () => {
    const settings = noSettings();
    const [key, value] = typeSetting("adverb", false);
    settings.vault[key] = value;
    expect(typesShown(settings)).toEqual(new Set(["noun", "verb", "adjective", "conjunction"]));
    expect(typeSetting("adverb", true)).toEqual(["syntax.type.adverb", ""]);
    const { after } = await colours("She walked slowly.", typesShown(settings));
    expect(after).toEqual(["walked/verb"]);
  });

  it("shows word types as a block of colour behind the words when the Vault chose that", async () => {
    const settings = noSettings();
    expect(styleOf(settings)).toBe("text");
    const [key, value] = styleSetting("block");
    settings.vault[key] = value;
    expect(styleOf(settings)).toBe("block");
    expect(styleSetting("text")).toEqual(["syntax.style", ""]);
    const doc = "She walked slowly.";
    const { words, state } = await colours(doc);
    const classes: string[] = [];
    colour(state, 0, doc.length, words, ALL, undefined, styleOf(settings)).decorations.between(0, doc.length, (from, to, deco) => {
      classes.push(`${doc.slice(from, to)}:${deco.spec.class}`);
    });
    expect(classes).toEqual(["walked:cm-word cm-word-block-verb", "slowly:cm-word cm-word-block-adverb"]);
  });

  it("asks only about the passages on screen, whole, each Footnote apart", async () => {
    const doc = "She walked.\n\nHe ran.#footnote[Truly fast.] Then left.\nThe old house.\n\nShe left.";
    const state = stateOf(doc);
    const [from, to] = [doc.indexOf("ran."), doc.indexOf("Then")];
    tagger();
    const words = new WordTypes();
    const { missing } = colour(state, from, to, words, ALL);
    expect(missing).toEqual(["He ran. Then left. The old house.", "Truly fast."]);
    await words.ask("en-GB", missing);
    expect(asked()).toEqual([missing]);
    expect(coloured(doc, colour(state, from, to, words, ALL).decorations)).toEqual(["ran/verb", "Truly/adverb", "fast/adverb", "Then/adverb", "left/verb", "old/adjective", "house/noun"]);
  });

  it("never colours a heading or a Story element's text", async () => {
    const { first, after } = await colours("= She walked\n\n#epigraph[He ran slowly.] She left.\n\nShe walked.");
    expect(first.missing).toEqual([" She left.", "She walked."]);
    expect(after).toEqual(["left/verb", "walked/verb"]);
  });

  it("follows the Work's Paragraph setting", async () => {
    const { first, after } = await colours("She walked\nslowly.", ALL, true);
    expect(first.missing).toEqual(["She walked", "slowly."]);
    expect(after).toEqual(["walked/verb", "slowly/adverb"]);
  });

  it("asks about a passage once, however often it's looked at or in how many Works", async () => {
    tagger();
    const words = new WordTypes();
    await Promise.all([words.ask("en", ["She left.", "She left."]), words.ask("en", ["She left."])]);
    await words.ask("en", ["She left.", "He ran."]);
    expect(asked()).toEqual([["She left."], ["He ran."]]);
  });

  it("a passage already being asked about is waited for, not taken as answered", async () => {
    // Harper takes its time (it loads on the first question). An editor that looks again
    // meanwhile used to be told at once that its passages were answered; it looked again,
    // asked again, was told at once again… and the page never got to take Harper's answer in.
    let answer!: () => void;
    memory.handle("word_types", ({ paragraphs }) => new Promise((done) => (answer = () => done(paragraphs.map(() => [])))));
    const words = new WordTypes();
    const first = words.ask("en", ["She left."]);
    let settled = false;
    const second = words.ask("en", ["She left."]).then(() => (settled = true));
    await new Promise((r) => setTimeout(r, 0)); // every microtask run, and some
    expect(settled).toBe(false);
    answer();
    await Promise.all([first, second]);
    expect(words.get("She left.")).toEqual([]);
    expect(asked()).toEqual([["She left."]]);
  });

  it("asks again after a failed answer", async () => {
    let fail = true;
    memory.handle("word_types", ({ paragraphs }) => {
      if (fail) throw "Harper fell over";
      return paragraphs.map(() => []);
    });
    const words = new WordTypes();
    await words.ask("en", ["She left."]);
    expect(words.get("She left.")).toBeUndefined();
    fail = false;
    await words.ask("en", ["She left."]);
    expect(words.get("She left.")).toEqual([]);
    expect(asked()).toHaveLength(2);
  });

  it("keeps a changed paragraph's old colours until Harper answers about it", async () => {
    const doc = "She walked slowly.\n\nHe ran.";
    const { words, state } = await colours(doc);
    const before = colour(state, 0, doc.length, words, ALL).decorations;
    // "very " typed before "slowly": the first paragraph is new to Harper, the second isn't.
    const tr = state.update({ changes: { from: doc.indexOf("slowly"), insert: "very " } });
    const next = tr.state.doc.toString();
    const { decorations, missing } = colour(tr.state, 0, next.length, words, ALL, before.map(tr.changes));
    expect(missing).toEqual(["She walked very slowly."]);
    expect(coloured(next, decorations)).toEqual(["walked/verb", "slowly/adverb", "ran/verb"]);
  });

  it("does nothing in a Work that isn't in English, or with every word type switched off", () => {
    const ctx = (language: string, vault: Record<string, string> = {}): ModContext => ({ language, settings: { ...noSettings(), vault }, setSetting: () => {} });
    expect(syntaxHighlighting(ctx("da"), new WordTypes())).toEqual([]);
    const off = Object.fromEntries((["noun", "verb", "adjective", "adverb", "conjunction"] as const).map((t) => typeSetting(t, false)));
    expect(syntaxHighlighting(ctx("en-GB", off), new WordTypes())).toEqual([]);
    expect(syntaxHighlighting(ctx("en-GB"), new WordTypes())).not.toEqual([]);
  });
});
