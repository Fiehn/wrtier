// Counting a Work's words, sentences and characters, as a reader would see them: Typst's markup
// (function names, brackets, emphasis marks, heading marks, escapes) and comments aren't counted,
// and neither are line breaks. Used by the word count Mod and the Chapter list, and by Prose
// stats, which reads the same words and sentences (`mappedProse`, `wordSpans`, `sentenceSpans`)
// so the two always agree.

import { paragraphsOf } from "./paragraphs";

/**
 * A run of word characters: letters, digits and apostrophes, exactly as the History engine
 * counts them (history.rs `is_word_char`: Rust's `is_alphanumeric` is Unicode's Alphabetic, which
 * takes in combining vowel signs \p{L} leaves out, or Numeric). It's a word only if it has a
 * letter or digit (`WORD_CHAR`): a closing quote on its own isn't one.
 */
const WORD = /[\p{Alphabetic}\p{N}'’]+/gu;
const WORD_CHAR = /[\p{Alphabetic}\p{N}]/u;

/** The words in some text with its markup taken out. */
function wordsOfProse(prose: string): number {
  let count = 0;
  for (const m of prose.matchAll(WORD)) if (WORD_CHAR.test(m[0])) count++;
  return count;
}

/** Where each word is in some text with its markup taken out: what `wordsIn` counts. */
export function wordSpans(prose: string): { from: number; to: number }[] {
  const out: { from: number; to: number }[] = [];
  for (const m of prose.matchAll(WORD)) if (WORD_CHAR.test(m[0])) out.push({ from: m.index, to: m.index + m[0].length });
  return out;
}

type Step = [RegExp, (match: string, ...rest: unknown[]) => string];

/** What's taken out of the text, in order. */
const PROSE_STEPS: Step[] = [
  [/\/\*[\s\S]*?\*\//g, () => " "],
  [/\/\/[^\n]*/g, () => ""],
  [/#[A-Za-z][\w-]*(\(\))?/g, () => ""],
  [/^[ \t]*=+[ \t]+/gm, () => ""],
  // Emphasis marks and brackets go; an escaped character (`\*`) is text and stays.
  [/\\(.)|[*_[\]]/g, (_, escaped) => (typeof escaped === "string" ? escaped : "")],
  [/[ \t]+$/gm, () => ""], // spaces left at a line's end (before a comment, say) aren't seen
];

/** Heading lines, which aren't sentences (a Chapter's title). */
const HEADINGS: Step = [/^[ \t]*=+[ \t]+[^\n]*/gm, () => ""];

/** The text with its markup and comments taken out (line breaks kept, so lines stay apart). */
export function proseOf(text: string): string {
  return PROSE_STEPS.reduce((t, [re, f]) => t.replace(re, f), text);
}

/** Text taken out of some text, with where each of its characters was there. */
export type Mapped = { text: string; at: Int32Array };

/**
 * `String.replace` with a function, keeping where each character came from: one kept from the
 * match keeps its place, one made up takes the match's start. No step makes the text longer.
 */
function replaceMapped(m: Mapped, [re, f]: Step): Mapped {
  const parts: string[] = [];
  const at = new Int32Array(m.text.length);
  let n = 0;
  let last = 0;
  let found = false;
  for (const match of m.text.matchAll(re)) {
    found = true;
    const i = match.index;
    parts.push(m.text.slice(last, i));
    at.set(m.at.subarray(last, i), n);
    n += i - last;
    const out = f(match[0], ...match.slice(1), i, m.text);
    let from = 0;
    for (let k = 0; k < out.length; k++) {
      const j = match[0].indexOf(out[k], from);
      if (j >= 0) from = j + 1;
      at[n++] = m.at[i + (j >= 0 ? j : 0)];
    }
    parts.push(out);
    last = i + match[0].length;
  }
  if (!found) return m;
  parts.push(m.text.slice(last));
  at.set(m.at.subarray(last), n);
  n += m.text.length - last;
  return { text: parts.join(""), at: at.subarray(0, n) };
}

/**
 * `proseOf` (or, `withoutHeadings`, what sentences are found in), with where each character of
 * it is in `text`: the same steps, so the same text.
 */
export function mappedProse(text: string, withoutHeadings = false): Mapped {
  const at = new Int32Array(text.length);
  for (let i = 0; i < at.length; i++) at[i] = i;
  let m: Mapped = { text, at };
  if (withoutHeadings) m = replaceMapped(m, HEADINGS);
  for (const step of PROSE_STEPS) m = replaceMapped(m, step);
  return m;
}

/** The words in some Typst text. */
export function wordsIn(text: string): number {
  return wordsOfProse(proseOf(text));
}

/** Titles that end in a full stop without ending a sentence ("Mr. Holm"). */
const TITLES = new Set(["mr", "mrs", "ms", "dr", "st", "jr", "sr", "prof", "mt", "vs", "etc", "no", "vol", "ch", "fig"]);

/** Where a sentence can end: its marks, then any closing quotes or brackets. */
const SENTENCE_END = /[.!?…]+["'”’»)\]]*/gu;

/** What starts the next sentence after an end mark: a capital, a digit, an opening quote or bracket, a dash. */
const SENTENCE_START = /^[\p{Lu}\p{Lt}\p{N}"'“‘«„(\[¿¡—–-]/u;

/**
 * The sentences in some text with its markup taken out. A sentence never runs on past the end of
 * a Paragraph (paragraphs.ts): a blank line, or with `atLine` any line ending but one after `\`.
 * Otherwise Typst joins a paragraph's lines, so a sentence runs on across a line break. Within a
 * paragraph, a sentence ends at . ! ? or … (and any closing quotes) when what follows starts a
 * new one; so in “Go!” she said. the “!” ends nothing. A title (“Mr.”) or an initial (“J. R.”)
 * ends nothing either. Words left at a paragraph's end without a mark are a sentence too.
 */
export function sentencesOfProse(prose: string, atLine = false): number {
  return sentenceSpans(prose, atLine).length;
}

/** Where each sentence `sentencesOfProse` counts is in `prose`, without the spaces around it. */
export function sentenceSpans(prose: string, atLine = false): [number, number][] {
  const spans: [number, number][] = [];
  const add = (from: number, to: number) => {
    while (from < to && /\s/.test(prose[from])) from++;
    while (to > from && /\s/.test(prose[to - 1])) to--;
    spans.push([from, to]);
  };
  for (const { start, end } of paragraphsOf(prose, atLine)) {
    const text = prose.slice(start, end);
    let from = 0;
    for (const m of text.matchAll(SENTENCE_END)) {
      const stop = m.index + m[0].length;
      const rest = text.slice(stop);
      if (rest.trim() !== "" && !/^\s/.test(rest)) continue; // inside a word or a number: "U.S." "3.5"
      const next = rest.trimStart();
      if (next !== "" && !SENTENCE_START.test(next)) continue;
      if (m[0] === ".") {
        const before = text.slice(from, m.index).match(/(\p{L}+)$/u)?.[1] ?? "";
        if (TITLES.has(before.toLowerCase()) || /^\p{Lu}$/u.test(before)) continue;
      }
      if (WORD_CHAR.test(text.slice(from, stop))) add(start + from, start + stop);
      from = stop;
    }
    if (WORD_CHAR.test(text.slice(from))) add(start + from, end);
  }
  return spans;
}

/** The sentences in some Typst text; headings aren't. `atLine`: its Paragraphs end at every line ending. */
export function sentencesIn(text: string, atLine = false): number {
  return sentencesOfProse(proseOf(text.replace(HEADINGS[0], HEADINGS[1])), atLine);
}

export type Counts = { words: number; sentences: number; characters: number; charactersNoSpaces: number };

/** Words, sentences and characters (with and without spaces; never line breaks) in some Typst text. `atLine`: its Paragraphs end at every line ending. */
export function countsOf(text: string, atLine = false): Counts {
  const prose = proseOf(text);
  const words = wordsOfProse(prose);
  const sentences = sentencesIn(text, atLine);
  let characters = 0;
  let spaces = 0;
  for (const c of prose) {
    if (c === "\n" || c === "\r") continue;
    characters++;
    if (/\s/.test(c)) spaces++;
  }
  return { words, sentences, characters, charactersNoSpaces: characters - spaces };
}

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
