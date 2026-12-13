import { describe, expect, it } from "vitest";
import { asParagraphs, continues, endsParagraph, paragraphBreak, paragraphsOf } from "./paragraphs";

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
