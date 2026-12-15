// The Work as a reader sees it: one reading per Inclusion, kept by its text across versions.

import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { INCLUSION, inclusions, setInclusions } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";
import { paragraphs } from "./paragraphview";
import { readerProse, readerProseOf } from "./readerprose";

const view = (at: number, work: string, text: string): InclusionView => ({
  at, work, label: work, chapter: null, text, missing: null, language: "en", paragraphs: "blank", whole: true, starts: 0, comments: [], split: null, styles: [], annotations: [], stamp: 1,
});

const doc = `Mine.\n${INCLUSION}\nAnd mine.\n${INCLUSION}`;
const rain = view(6, "Rain", "The rain had stopped.");
const storm = view(18, "Storm", "A storm came.");

function opened(views: InclusionView[] = [rain, storm]): EditorState {
  const state = EditorState.create({ doc, extensions: [paragraphs(false), inclusions(), readerProse()] });
  return state.update({ effects: setInclusions.of(views) }).state;
}

describe("the Work as a reader sees it", () => {
  it("is the same for everyone asking in one version, and after a transaction that changes nothing it reads", () => {
    const state = opened();
    expect(readerProseOf(state)).toBe(readerProseOf(state));
    expect(readerProseOf(state.update({ selection: { anchor: 2 } }).state)).toBe(readerProseOf(state));
  });

  it("reads again only the Inclusion whose text changed", () => {
    const state = opened();
    const before = readerProseOf(state);
    const [r, s] = [before.of(6), before.of(18)];
    const changed = state.update({ effects: setInclusions.of([rain, { ...storm, text: "A storm came and went." }]) }).state;
    const after = readerProseOf(changed);
    expect(after.of(6)).toBe(r);
    expect(after.of(18)).not.toBe(s);
    expect(after.counts().words).toBe(1 + 2 + 4 + 5);
  });

  it("keeps an Inclusion's reading through versions nobody asked about", () => {
    const state = opened();
    const reading = readerProseOf(state).of(18);
    let typed = state;
    for (const at of [0, 1, 2]) typed = typed.update({ changes: { from: at, insert: "x" } }).state;
    expect(readerProseOf(typed).of(21)).toBe(reading);
    expect(readerProseOf(typed).counts().words).toBe(1 + 2 + 4 + 3);
  });

  it("reads an Inclusion's text with the including Work's Paragraph setting", () => {
    const text = "One line\nand the next.";
    const state = opened([{ ...rain, text }]);
    const blank = readerProseOf(state).of(6);
    expect(blank?.text).toBe(text);
    const atLine = EditorState.create({ doc, extensions: [paragraphs(true), inclusions(), readerProse()] })
      .update({ effects: setInclusions.of([{ ...rain, text }]) }).state;
    // A line ending that ends nothing at blank lines is a space at every line ending.
    expect(readerProseOf(atLine).of(6)?.text).toBe("One line and the next.");
    expect(readerProseOf(atLine).of(6)?.prose.counts().sentences).toBe(1);
  });
});
