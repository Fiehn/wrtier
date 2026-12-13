// The Spellchecker's reading of a Work (GLOSSARY.md, ADR 0019): the Words to check, which look
// like names, which the Author's own words cover, and the edits a Suggestion makes. Pure: the
// Dictionary itself is Rust's (spelling.rs), asked by spellmod.ts.
//
// The Words are the Work's Words (prose.ts): its text as it reads, headings and the text inside
// Story elements and Footnotes included; code, comments, raw, maths, labels and links never are.
// A hyphen splits a compound into Words checked one by one ("half-elf"), and a Word with a digit
// in it ("3rd") isn't checked. Straight and curly apostrophes are the same. Every Word keeps its
// place in the text as typed, emphasis markup inside it included, so a Suggestion edits the real
// source and leaves the markup be.

import type { Prose, SourceEdit, Word } from "./prose";

const DIGIT = /\p{N}/u;
const isUpper = (c: string | undefined) => c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();

/** Straight apostrophes for curly ones: the Dictionaries spell "don't" with a straight one. */
export const plain = (word: string) => word.replace(/’/g, "'");

/** The Words of a Work to check, in reading order: those without a digit in them. */
export const wordsToCheck = (prose: Prose): Word[] => prose.words().filter((w) => !DIGIT.test(w.text));

/** Capitalised where no capital is expected: a name, most likely. */
export const looksLikeName = (w: Word) => isUpper(w.text[0]) && !w.capitalExpected;

/** The Words a Work has with a capital where none is expected: its names, most likely. */
export function namesOf(words: readonly Word[]): Set<string> {
  return new Set(words.filter((w) => looksLikeName(w) && !isAllCaps(w.text)).map((w) => w.text));
}

const isAllCaps = (word: string) => word.length > 1 && word === word.toUpperCase() && word !== word.toLowerCase();

// ---- The Author's own words ----

/**
 * The Author's own words (Added words and Allowed words), as Hunspell treats a word added to it:
 * one written with capitals is right with them or in all capitals ("Zampanò", "ZAMPANÒ"); one in
 * small letters is right however it's capitalised.
 */
export class OwnWords {
  private exact = new Set<string>();
  private anyCase = new Set<string>();
  private shouted = new Set<string>();
  readonly all: string[];

  constructor(words: Iterable<string>) {
    this.all = [...new Set([...words].map(plain))];
    for (const w of this.all) {
      if (w === w.toLowerCase()) this.anyCase.add(w);
      else this.exact.add(w);
      this.shouted.add(w.toUpperCase());
    }
  }

  knows(word: string): boolean {
    const w = plain(word);
    return this.exact.has(w) || this.anyCase.has(w.toLowerCase()) || (isAllCaps(w) && this.shouted.has(w));
  }
}

/** What to keep when the Author adds a word: as typed, but a capital only there because a sentence starts is dropped. */
export function wordToKeep(word: string, nameLike: boolean): string {
  const w = plain(word);
  if (nameLike || isAllCaps(w) || w.slice(1) !== w.slice(1).toLowerCase()) return w;
  return w.toLowerCase();
}

// ---- Suggestions ----

/** How many edits (a letter added, taken away, changed, or two swapped) apart `a` and `b` are, up to `max`; `max + 1` beyond. */
export function distance(a: string, b: string, max = 2): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev2: number[] = [];
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let d = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
      row.push(d);
      best = Math.min(best, d);
    }
    if (best > max) return max + 1;
    prev2.splice(0, prev2.length, ...prev);
    prev = row;
  }
  return Math.min(prev[b.length], max + 1);
}

/** A suggestion capitalised as the word was typed: "Teh" → "The", "TEH" → "THE"; one with capitals of its own keeps them. */
export function capitalisedLike(typed: string, word: string): string {
  if (isAllCaps(typed)) return word.toUpperCase();
  if (isUpper(typed[0]) && word[0] === word[0]?.toLowerCase()) return word[0].toUpperCase() + word.slice(1);
  return word;
}

/**
 * The words to offer for `typed`: the Author's own one letter away first (they're this Work's
 * words), then the Dictionary's, best first, then the Author's own two letters away; each
 * capitalised as typed, none twice. All of them: the card shows the first few, and the rest
 * under "See more" (marks.ts).
 */
export function suggestionsFor(typed: string, dictionary: string[], own: string[]): string[] {
  const w = plain(typed);
  const near = (d: number) => own.filter((o) => distance(w.toLowerCase(), o.toLowerCase()) === d);
  const out: string[] = [];
  for (const s of [...near(1), ...dictionary, ...near(2)]) {
    const c = capitalisedLike(w, plain(s));
    if (c !== w && !out.some((o) => o.toLowerCase() === c.toLowerCase())) out.push(c);
  }
  return out;
}

/**
 * The edits that make `word` read `replacement`: only the letters that differ change, and only
 * letters are touched, so emphasis markup inside the word stays where it is
 * (`un*beliv*able` → `un*believ*able`). Apostrophes follow the word's: curly if it has one.
 */
export function editsFor(word: Word, replacement: string): SourceEdit[] {
  const read = word.passage.read();
  const base = word.passage.from;
  const chars: { from: number; to: number; ch: string }[] = [];
  for (let i = word.at; i < word.end; i++) {
    const { from, to } = read.source(i, i + 1);
    chars.push({ from: base + from, to: base + to, ch: read.text[i] });
  }
  const typed = chars.map((c) => c.ch).join("");
  const next = typed.includes("’") ? replacement.replace(/'/g, "’") : replacement;
  let pre = 0;
  while (pre < typed.length && pre < next.length && typed[pre] === next[pre]) pre++;
  let post = 0;
  while (post < typed.length - pre && post < next.length - pre && typed[typed.length - 1 - post] === next[next.length - 1 - post]) post++;
  const gone = chars.slice(pre, chars.length - post);
  const insert = next.slice(pre, next.length - post);
  if (gone.length === 0) {
    const at = pre > 0 ? chars[pre - 1].to : chars[0].from;
    return [{ from: at, to: at, insert }];
  }
  // The letters going, in runs next to each other in the source (markup between them stays).
  // The new letters go where the most go, so no markup is left around nothing.
  const runs: { from: number; to: number; n: number }[] = [];
  for (const c of gone) {
    const last = runs[runs.length - 1];
    if (last && last.to === c.from) {
      last.to = c.to;
      last.n++;
    } else runs.push({ from: c.from, to: c.to, n: 1 });
  }
  const most = runs.reduce((best, r, i) => (r.n > runs[best].n ? i : best), 0);
  return runs.map((r, i) => ({ from: r.from, to: r.to, insert: i === most ? insert : "" }));
}
