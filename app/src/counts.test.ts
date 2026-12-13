import { describe, expect, it } from "vitest";
import { countsLine, wordsPerSentence } from "./counts";

const counts = (words: number, sentences: number, characters: number, charactersNoSpaces: number) => ({ words, sentences, characters, charactersNoSpaces, footnoteWords: 0 });

describe("the count line", () => {
  it("reads as a line, with the selection's share when there is one", () => {
    const all = counts(12340, 812, 68201, 56100);
    expect(countsLine(all, null)).toBe(`${(12340).toLocaleString()} words · 812 sentences · ${(68201).toLocaleString()} characters`);
    expect(countsLine(all, counts(120, 8, 640, 520)))
      .toBe(`120 of ${(12340).toLocaleString()} words · 8 of 812 sentences · 640 of ${(68201).toLocaleString()} characters`);
    expect(countsLine(counts(1, 1, 1, 1), null)).toBe("1 word · 1 sentence · 1 character");
    expect(countsLine(counts(7, 3, 35, 30), null, 4)).toBe("7 words (4 included) · 3 sentences · 35 characters");
  });

  it("gives how long the sentences are on average", () => {
    expect(wordsPerSentence(counts(5, 2, 0, 0))).toBe((2.5).toLocaleString());
    expect(wordsPerSentence(counts(0, 0, 0, 0))).toBeNull();
  });
});
