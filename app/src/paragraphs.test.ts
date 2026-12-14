// The rules for writing a Paragraph setting. Where Paragraphs end and where Gaps are is the shared
// case file's (paragraphcases.test.ts), which also reads every case converted between settings.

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
  it("leaves the line endings in code, strings, comments, raw text and maths as they are", () => {
    const blank = "#set text(\n  size: 12pt,\n)\n\n```\nraw\n\ntext\n```\n\n/* a\n\nb */ $x +\n\ny$ #\"a\n\nb\"";
    const line = "#set text(\n  size: 12pt,\n)\n```\nraw\n\ntext\n```\n/* a\n\nb */ $x +\n\ny$ #\"a\n\nb\"";
    expect(asParagraphs(line, true, false)).toBe(blank);
    expect(asParagraphs(blank, false, true)).toBe(line);
  });
  it("leaves alone a line ending that ends a Paragraph either way, so a list stays tight", () => {
    const text = "Prose.\n- one\n- two\n= Rain\nMore.";
    expect(asParagraphs(text, true, false)).toBe(text);
    expect(asParagraphs(text, false, true)).toBe(text);
  });
});
