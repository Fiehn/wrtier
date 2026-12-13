// The rules for writing a Paragraph setting. Where Paragraphs and Gaps are as the text reads is
// prose.test.ts's.

import { describe, expect, it } from "vitest";
import { asParagraphs, continues, endsParagraph, paragraphBreak } from "./paragraphs";
import { readProse } from "./prose";

describe("at every line ending", () => {
  it("a line ended with Typst's line break goes on, so verse stays one Paragraph", () => {
    const verse = "Roses are red,\\\nviolets are blue. \\\nThe end.\nProse.";
    expect(continues("red,\\")).toBe(true);
    expect(continues("red, \\  ")).toBe(true);
    expect(continues("a backslash: \\\\")).toBe(false); // an escaped backslash is text
    expect(endsParagraph(verse, verse.indexOf("\n"))).toBe(false);
    expect(endsParagraph(verse, verse.lastIndexOf("\n"))).toBe(true);
  });
});

describe("a new Paragraph", () => {
  it("is written with a line ending, or a blank line", () => {
    expect(paragraphBreak(true)).toBe("\n");
    expect(paragraphBreak(false)).toBe("\n\n");
  });
});

describe("an Inclusion's text read in a Work whose setting differs", () => {
  /** The Paragraphs of `text` as their source text. */
  const paragraphs = (text: string, atLine: boolean) => readProse(text, atLine ? "line" : "blank").passages().map((p) => p.key);

  it("keeps its Paragraphs when they end at every line ending in it", () => {
    expect(asParagraphs("One.\nTwo,\\\nstill two.\n\nThree.", true, false)).toBe("One.\n\nTwo,\\\nstill two.\n\nThree.");
  });
  it("keeps its Paragraphs when they end only at a blank line in it", () => {
    expect(asParagraphs("One line\nand more.\n\nTwo,\\\nstill two.", false, true)).toBe("One line and more.\nTwo,\\\nstill two.");
  });
  it("is the same text when the settings agree", () => {
    expect(asParagraphs("A\nB", true, true)).toBe("A\nB");
    expect(paragraphs(asParagraphs("A\nB\n\nC", true, false), false)).toEqual(paragraphs("A\nB\n\nC", true));
  });
});
