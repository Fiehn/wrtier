// The settled event: one per Work, a pause after the last change to what the views beside the
// editor read (its text, the Inclusions shown, its Paragraph setting).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, type Transaction } from "@codemirror/state";
import { INCLUSION, inclusions, setInclusions } from "./inclusions";
import type { InclusionView } from "./bindings/InclusionView";
import { changingParagraphs, paragraphSettingEffects } from "./paragraphview";
import { Settling } from "./settling";

const view = (at: number, text: string): InclusionView => ({
  at, work: "Storm", label: "Storm", chapter: null, text, missing: null, language: "en", paragraphs: "blank", whole: true, starts: 0, comments: [], split: null, styles: [], annotations: [], stamp: 1,
});

/** A Work's editor state, and a Settling fed each of its transactions. */
function work() {
  let state = EditorState.create({ doc: `Mine.\n${INCLUSION}\n`, extensions: [changingParagraphs(false), inclusions()] });
  const settled = vi.fn();
  const settling = new Settling(settled);
  const apply = (tr: Transaction) => {
    state = tr.state;
    settling.update(tr);
  };
  return {
    settled,
    type: (text: string) => apply(state.update({ changes: { from: 5, insert: text } })),
    include: (views: InclusionView[]) => apply(state.update({ effects: setInclusions.of(views) })),
    paragraphsAtLine: (atLine: boolean) => apply(state.update({ effects: paragraphSettingEffects(state, atLine) })),
    select: (at: number) => apply(state.update({ selection: { anchor: at } })),
  };
}

describe("the settled event", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("fires once for a burst of edits, 300 ms after the last one", () => {
    const w = work();
    w.type("a");
    vi.advanceTimersByTime(200);
    w.type("b");
    vi.advanceTimersByTime(200);
    w.type("c");
    vi.advanceTimersByTime(299);
    expect(w.settled).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(w.settled).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(w.settled).toHaveBeenCalledTimes(1);
  });

  it("fires when the Inclusions shown change", () => {
    const w = work();
    w.include([view(6, "A storm came.")]);
    vi.advanceTimersByTime(300);
    expect(w.settled).toHaveBeenCalledTimes(1);
    w.include([view(6, "A storm came and went.")]);
    vi.advanceTimersByTime(300);
    expect(w.settled).toHaveBeenCalledTimes(2);
  });

  it("fires when the Paragraph setting changes", () => {
    const w = work();
    w.paragraphsAtLine(true);
    vi.advanceTimersByTime(300);
    expect(w.settled).toHaveBeenCalledTimes(1);
    w.paragraphsAtLine(false);
    vi.advanceTimersByTime(300);
    expect(w.settled).toHaveBeenCalledTimes(2);
  });

  it("doesn't fire when only the cursor moves", () => {
    const w = work();
    w.select(2);
    vi.advanceTimersByTime(1000);
    expect(w.settled).not.toHaveBeenCalled();
  });
});
