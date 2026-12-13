import { describe, expect, it } from "vitest";
import { asParagraphs, continues, endsParagraph, gapsOf, isProse, paragraphBreak, paragraphsOf } from "./paragraphs";

/** The Paragraphs of `source` as their text. */
const paragraphs = (source: string, atLine = false) => paragraphsOf(source, atLine).map((p) => source.slice(p.start, p.end));

describe("where a Work's Paragraphs end", () => {
  it("is a blank line, as in Typst", () => {
    expect(paragraphs("One line\nand more.\n\nTwo.\n\n\n  Three.")).toEqual(["One line\nand more.", "Two.", "Three."]);
  });
  it("is every line ending, at every line ending", () => {
    expect(paragraphs("One.\nTwo.\n\nThree.", true)).toEqual(["One.", "Two.", "Three."]);
  });
  it("isn't after Typst's line break, so verse stays one Paragraph", () => {
    const verse = "Roses are red,\\\nviolets are blue. \\\nThe end.\nProse.";
    expect(paragraphs(verse, true)).toEqual(["Roses are red,\\\nviolets are blue. \\\nThe end.", "Prose."]);
    expect(continues("red,\\")).toBe(true);
    expect(continues("red, \\  ")).toBe(true);
    expect(continues("a backslash: \\\\")).toBe(false); // an escaped backslash is text
    expect(endsParagraph(verse, verse.indexOf("\n"))).toBe(false);
    expect(endsParagraph(verse, verse.lastIndexOf("\n"))).toBe(true);
  });
  it("is written as a line ending, or a blank line", () => {
    expect(paragraphBreak(true)).toBe("\n");
    expect(paragraphBreak(false)).toBe("\n\n");
  });
});

describe("Gaps, at every line ending", () => {
  it("are blank lines between two Paragraphs of prose, however many", () => {
    expect(gapsOf("One.\n\nTwo.")).toEqual([{ at: 4, end: 6 }]);
    expect(gapsOf("One.\n\n\n  Two.\nThree.")).toEqual([{ at: 4, end: 9 }]);
    const source = "One.\nTwo.\n\nThree.";
    expect(paragraphsOf(source, true, true)).toEqual([{ start: 0, end: 4 }, { start: 5, end: 9 }, { start: 11, end: 17, gapBefore: true }]);
    expect(paragraphsOf(source, true).some((p) => p.gapBefore), "only when asked").toBe(false);
  });
  it("aren't blank lines anywhere else (as paragraphs.rs reads them)", () => {
    for (const text of [
      "= Rain\n\nIt fell.",
      "It fell.\n\n= Snow",
      "It fell.\n\n#scene-break()\n\nIt rose.",
      "\n\nIt fell.\n\n",
      "#epigraph[\nOne.\n\nTwo.\n]",
      "One.#footnote[A.\n\nB.] Two.",
      "- a list\n\nThen prose.",
      "Verse,\\\n\nProse.",
      "// a comment\n\nProse.",
    ]) expect(gapsOf(text), text).toEqual([]);
    expect(isProse("*Bold*, she said.")).toBe(true);
    expect(isProse("[sic] it was.")).toBe(true);
  });
});

describe("an Inclusion's text read in a Work whose setting differs", () => {
  it("keeps its Paragraphs when they end at every line ending in it", () => {
    expect(asParagraphs("One.\nTwo,\\\nstill two.\n\nThree.", true, false)).toBe("One.\n\nTwo,\\\nstill two.\n\nThree.");
  });
  it("keeps its Paragraphs when they end only at a blank line in it", () => {
    expect(asParagraphs("One line\nand more.\n\nTwo,\\\nstill two.", false, true)).toBe("One line and more.\nTwo,\\\nstill two.");
  });
  it("is the same text when the settings agree", () => {
    expect(asParagraphs("A\nB", true, true)).toBe("A\nB");
    expect(paragraphs(asParagraphs("A\nB\n\nC", true, false))).toEqual(paragraphs("A\nB\n\nC", true));
  });
});
