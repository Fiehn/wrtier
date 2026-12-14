// The TypeScript prose core runs the shared specification of where Paragraphs end and where Gaps
// are (tests/fixtures/paragraphs.txt), every case under each setting it has, with no exceptions.

import { describe, expect, it } from "vitest";
import { annotate, cases, END, GAP, readCases, type Section } from "./paragraphcases";
import { asParagraphs, blocksOf } from "./paragraphs";
import { readProse } from "./prose";

describe("the case file", () => {
  it("is read case by case, each with its sections", () => {
    const read = readCases("Anything before the first case.\n\n=== the case\n--- line\nOne.¶\nTwo.\n--- blank\nOne.\nTwo.\n\n=== the next\n--- blank\nEnd.\n\n");
    expect(read).toEqual([
      {
        title: "the case",
        sections: [
          { paragraphs: "line", annotated: "One.¶\nTwo.", text: "One.\nTwo." },
          { paragraphs: "blank", annotated: "One.\nTwo.", text: "One.\nTwo." },
        ],
      },
      // The last case's text ends with a line ending: one more than the separating blank line.
      { title: "the next", sections: [{ paragraphs: "blank", annotated: "End.\n", text: "End.\n" }] },
    ]);
  });

  /** Reading `file` fails, naming the case and saying `why`. */
  const fails = (file: string, why: string) => {
    expect(() => readCases(file)).toThrow("=== the case");
    expect(() => readCases(file)).toThrow(why);
  };

  it("holds no marker in the text itself", () => {
    fails("=== the case\n--- line\nOne.¶ Two.\n\n", "not right before a line ending");
    fails("=== the case\n--- line\nOne.¶\n", "not right before a line ending"); // the separator isn't the text's
  });

  it("holds the same text in both sections of a case", () => {
    fails("=== the case\n--- line\nOne.¶\nTwo.\n--- blank\nOne.\nTwo\n\n", "not the same text");
  });

  it("marks only the first line ending of a run", () => {
    fails("=== the case\n--- line\nOne.\n \t§\nTwo.\n\n", "not on the first line ending of its run");
  });

  it("has known sections, and a blank line after each case", () => {
    fails("=== the case\n--- lines\nOne.\n\n", "`--- line` or `--- blank`");
    fails("=== the case\nOne.\n\n", "`--- line` or `--- blank`");
    fails("=== the case\n--- line\nOne.\n--- line\nOne.\n\n", "twice");
    fails("=== the case\n--- line\nOne.\n=== next\n--- line\nTwo.\n\n", "a blank line");
    fails("=== the case\n--- line\nOne.", "a blank line");
  });
});

/** Where a mark goes that the format can't hold: a boundary between passages away from any line ending. */
const ASTRAY = "‖";

/** The Paragraph ends and Gaps the core finds in `section`'s text, as the case file writes them. */
function endsAsCases({ text, paragraphs }: Section): string {
  return annotate(text, blocksOf(text, paragraphs).ends.map((e) => [e.at, e.gap ? GAP : END] as const));
}

/**
 * The boundaries between the passages that aren't Footnotes', as the case file writes them: each
 * on the first line ending between the two passages, a Gap's if the second has one before it. Where
 * no passage is on one side (blank lines at the start or the end of the text), the Paragraph ends
 * the core finds there.
 */
function passagesAsCases({ text, paragraphs }: Section): string {
  const passages = readProse(text, paragraphs).passages().filter((p) => p.kind !== "note");
  const marks: [number, string][] = [];
  passages.forEach((q, i) => {
    if (i === 0) return;
    const p = passages[i - 1];
    const at = text.indexOf("\n", p.to);
    marks.push(at !== -1 && at < q.from ? [at, q.gapBefore ? GAP : END] : [q.from, ASTRAY]);
  });
  const first = passages[0]?.from ?? text.length;
  const last = passages[passages.length - 1]?.to ?? text.length;
  for (const e of blocksOf(text, paragraphs).ends) if (e.at < first || e.at >= last) marks.push([e.at, e.gap ? GAP : END]);
  return annotate(text, marks);
}

describe("the prose core", () => {
  for (const { title, sections } of cases()) {
    for (const section of sections) {
      it(`${title} (--- ${section.paragraphs})`, () => {
        const name = `=== ${title}\n--- ${section.paragraphs}`;
        expect(endsAsCases(section), `${name}: the Paragraph ends and Gaps`).toBe(section.annotated);
        expect(passagesAsCases(section), `${name}: the boundaries between passages`).toBe(section.annotated);
      });
    }
  }
});

/** The Paragraphs of `text` as the setting reads them: each one's source text, its blanks written as one space. */
const paragraphsOf = (text: string, atLine: boolean) =>
  readProse(text, atLine ? "line" : "blank").passages().filter((p) => p.kind !== "note").map((p) => p.key.replace(/\s+/g, " "));

describe("included text converted between settings", () => {
  for (const { title, sections } of cases()) {
    if (sections.length < 2) continue;
    const { text } = sections[0];
    it(`${title}`, () => {
      for (const fromLine of [true, false]) {
        const converted = asParagraphs(text, fromLine, !fromLine);
        expect(paragraphsOf(converted, !fromLine), `=== ${title}\nfrom --- ${fromLine ? "line" : "blank"}, converted:\n${converted}`)
          .toEqual(paragraphsOf(text, fromLine));
      }
    });
  }
});
