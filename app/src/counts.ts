// How the word count Mod's line reads: a Work's counts (prose.ts `Prose.counts`) written out.

import type { Counts } from "./prose";

const n = (x: number) => x.toLocaleString();

/**
 * "12,340 words · 812 sentences · 68,201 characters", or with a selection "120 of 12,340 words ·
 * …". With Inclusions, how many of the words are included: "48,200 words (42,100 included) · …".
 */
export function countsLine(all: Counts, selected: Counts | null, included = 0): string {
  const part = (key: "words" | "sentences" | "characters", one: string) =>
    selected ? `${n(selected[key])} of ${n(all[key])} ${one}s` : `${n(all[key])} ${one}${all[key] === 1 ? "" : "s"}`;
  const words = part("words", "word") + (included > 0 ? ` (${n(included)} included)` : "");
  return `${words} · ${part("sentences", "sentence")} · ${part("characters", "character")}`;
}

/** How long the sentences are on average, in words ("14.2"); null without any. */
export function wordsPerSentence(counts: Counts): string | null {
  return counts.sentences > 0 ? (counts.words / counts.sentences).toLocaleString(undefined, { maximumFractionDigits: 1 }) : null;
}
