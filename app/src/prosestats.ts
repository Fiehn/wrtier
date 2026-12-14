// Prose stats (GLOSSARY.md): how a Work uses its words and builds its sentences. Pure: what Harper
// says (each word's type, each word's Word family) is asked for by prosemod.ts and handed in.
//
// The text is the reader text (Inclusions written out, Annotations as the Footnotes they print
// as), read through `readProse` (prose.ts) as the word count reads it: its Words, its sentences
// and its passages are the core's, and so are its edges (each Word's `stretch`), with an
// Inclusion's edge added from the reader's pieces. Every word keeps where it is in the editor
// (`Place`): in the Work's own text, or on the character of the Inclusion that shows it.
//
// - The frequency list: each Word family (English) or spelling (any other language) with how
//   many times it's used, leaving out Hidden words and, unless asked, common words.
// - Echoes: a Word family used again within `window` words. Never across a heading, a Story
//   element, a Gap, a Footnote's edge or an Inclusion's edge; three or more uses close together
//   are one Echo.
// - Repeated phrases: three to six words in a row, spelt the same whatever their capitals, used at
//   least three times, with at least one word that isn't common; never across a sentence's end,
//   punctuation, or any of the edges above. The longest wins: a phrase inside a longer one listed
//   as often isn't listed itself.
// - Sentences: how many, how long on average (as the word count's tooltip says), how many of
//   each length, the longest, and the words that start them most.
//
// A word is a name if it's capitalised where no capital is expected somewhere in the Work, as the
// Spellchecker says (spelling.ts); a name is counted apart from the same word in lowercase
// ("Will" and "will") and is never a common word. Where a capital is expected, a capitalised word
// is only a name if the Work never has it in lowercase.

import type { Reader } from "./inclusions";
import type { Word as HarperWord } from "./bindings/Word";
import { readProse, type Passage, type Prose, type Sentence, type Word } from "./prose";

/** Harper's word types that make a use of a word a common one: "the", "she", "of", "and", "was", "to". */
export const COMMON_TAGS = new Set(["DET", "PRON", "ADP", "CCONJ", "SCONJ", "AUX", "PART"]);

/** A word and its type where it stands, as Harper reads a passage (grammar.rs `Word`). */
export type TagWord = HarperWord;

/** A Word of the text, as the stats count it. */
export type Token = {
  word: Word;
  /** Its text in lowercase. */
  key: string;
  letters: boolean;
  /** Starts with a capital, and isn't all capitals. */
  capital: boolean;
  /** The sentence it's in (-1: a heading), and its stretch between edges (Inclusions' too). */
  sentence: number;
  segment: number;
  /** The passage Harper types it in (an index into `StatsText.passages`), and where it starts in that text. */
  passage: number;
  inPassage: number;
};

/** A Work's text as the Prose stats read it: its words, sentences, and the passages Harper is sent to type them (`ReadText.line`). */
export type StatsText = {
  reader: Reader;
  prose: Prose;
  tokens: Token[];
  /** Each sentence: where it is in the reader text, and its words (indexes into `tokens`). */
  sentences: { from: number; to: number; text: string; words: number[] }[];
  passages: string[];
};

const WORD_CHAR = /[\p{Alphabetic}\p{N}]/u;
const LETTER = /\p{L}/u;
const isUpper = (c: string | undefined) => c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();
const isAllCaps = (w: string) => w.length > 1 && w === w.toUpperCase() && w !== w.toLowerCase();

/** The first index in sorted `list` whose value is at least `x`. */
function lowerBound(list: ArrayLike<number>, x: number): number {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** A sentence as the longest are shown: on one line, a run of what isn't read (`BREAK`) a space. */
const shown = (s: Sentence) => s.passage.read().text.slice(s.at, s.end).replace(/[\s\u0000]+/g, " ").trim();

/**
 * Reads a Work's text (or some of it): its words, its sentences, and the passages Harper types.
 * `previous`: an earlier reading of the same Work, whose passages still here aren't read again.
 */
export function read(reader: Reader, previous?: StatsText): StatsText {
  const prose = readProse(reader.text, reader.paragraphs, previous?.prose);
  // Where an Inclusion's text starts and ends: no Echo or Repeated phrase runs across.
  const inclusionEdges = reader.pieces.filter((p) => p.inclusion).flatMap((p) => [p.from, p.to]).sort((a, b) => a - b);

  const sentenceIndex = new Map<Sentence, number>();
  const sentences: StatsText["sentences"] = prose.sentences().map((s, i) => {
    sentenceIndex.set(s, i);
    return { from: s.from, to: s.to, text: shown(s), words: [] };
  });

  // Each passage on one line, as Harper is sent it, with where each read character is on it.
  const passages: string[] = [];
  const sent = new Map<Passage, { index: number; onLine: Int32Array }>();
  const sentOf = (p: Passage) => {
    let s = sent.get(p);
    if (!s) {
      const line = p.read().line();
      const onLine = new Int32Array(p.read().text.length).fill(-1);
      line.toRead.forEach((r, i) => { if (r >= 0) onLine[r] = i; });
      const index = LETTER.test(line.text) ? passages.push(line.text) - 1 : -1;
      sent.set(p, (s = { index, onLine }));
    }
    return s;
  };

  const tokens: Token[] = [];
  let segment = -1;
  let before: { stretch: number; side: number } | null = null;
  for (const word of prose.words()) {
    const side = lowerBound(inclusionEdges, word.from + 1);
    if (!before || before.stretch !== word.stretch || before.side !== side) segment++;
    before = { stretch: word.stretch, side };
    const sentence = word.sentence ? sentenceIndex.get(word.sentence) ?? -1 : -1;
    const { index, onLine } = sentOf(word.passage);
    if (sentence >= 0) sentences[sentence].words.push(tokens.length);
    tokens.push({
      word,
      key: word.text.toLowerCase(),
      letters: LETTER.test(word.text),
      capital: isUpper(word.text[0]) && !isAllCaps(word.text),
      sentence,
      segment,
      passage: index,
      inPassage: onLine[word.at],
    });
  }
  return { reader, prose, tokens, sentences, passages };
}

// ---- Names ----

/** A Work's names: the capitalised words it has where no capital is expected, and the words it has in lowercase. */
export type Names = { names: Set<string>; lower: Set<string> };

/** A word as a name is kept: as typed, without an English possessive ("Anna's" → "Anna"). */
const nameForm = (t: Token, english: boolean) => (english ? t.word.text.replace(/'s$|'$/, "") : t.word.text);

export function namesOf(reading: StatsText, english: boolean): Names {
  const names = new Set<string>();
  const lower = new Set<string>();
  for (const t of reading.tokens) {
    if (t.capital && !t.word.capitalExpected) names.add(nameForm(t, english));
    else if (!t.capital) lower.add(nameForm(t, english).toLowerCase());
  }
  return { names, lower };
}

/** Is this word a name: one of the Work's, and, where a capital is expected, not a word it also has in lowercase? */
function isName(t: Token, names: Names, english: boolean): boolean {
  if (!t.capital) return false;
  const form = nameForm(t, english);
  return names.names.has(form) && (!t.word.capitalExpected || !names.lower.has(form.toLowerCase()));
}

// ---- What the stats are ----

/** Where a word (or a sentence) is in the editor: in the Work's own text, or on the character of the Inclusion showing it (`included`, its label). */
export type Place = { from: number; to: number; included: string | null };

/**
 * Where each word read is in the editor (indexes as in `StatsText.tokens`): `inc` is the index of
 * the Inclusion's label in `labels` for a word in its text, else -1. Typed arrays, so the stats
 * go from a worker to the page without copying a place for every word.
 */
export type Positions = { from: Int32Array; to: Int32Array; inc: Int32Array; labels: string[] };

/** The stats below name words by their index, and phrases by their first and last word's. */
export type WordEntry = { family: string; count: number; forms: [string, number][]; at: number[]; included: number };
export type Echo = { key: string; family: string; forms: string[]; at: number[]; gap: number };
export type Phrase = { text: string; count: number; at: [number, number][] };
export type Opening = { family: string; count: number; share: number; at: number[] };
export type SentenceStats = {
  count: number;
  /** Words per sentence, as the word count says it: all the words over all the sentences. */
  average: number | null;
  buckets: { label: string; count: number }[];
  longest: { words: number; text: string; place: Place }[];
  openings: Opening[];
};
export type Stats = {
  words: WordEntry[];
  echoes: Echo[];
  phrases: Phrase[];
  sentences: SentenceStats;
  english: boolean;
  /** Where the common words came from: Harper's word types (English), the language's list, or nowhere (none are left out). */
  common: "types" | "list" | "none";
  positions: Positions;
};

/** Where the word `i` is in the editor. */
export function placeAt(stats: Stats, i: number): Place {
  const p = stats.positions;
  const inc = p.inc[i];
  return { from: p.from[i], to: p.to[i], included: inc >= 0 ? p.labels[inc] : null };
}

/** Where the words `a` to `b` are in the editor (on the Inclusion's character, if they start in its text). */
export function placeSpan(stats: Stats, a: number, b: number): Place {
  const first = placeAt(stats, a);
  if (first.included) return first;
  const last = placeAt(stats, b);
  return last.included ? first : { from: first.from, to: last.to, included: null };
}

/** What's known about the words, and what's asked. */
export type Options = {
  /** Word families and word types are known (Harper's): the Work is in English. */
  english: boolean;
  /** Each word's family (lowercase words): English only. */
  families: Map<string, string>;
  /** Harper's word types for a passage's text, if known: English only. */
  tags: (text: string) => TagWord[] | undefined;
  /** The common words of the language, if it has a list (not English). */
  commonList: Set<string> | null;
  /** The Work's names (from the whole Work, whatever is read). */
  names: Names;
  /** Hidden words, by family. */
  hidden: Set<string>;
  /** How many words apart a family's uses are an Echo. */
  window: number;
  /** Common words in the frequency list. */
  showCommon: boolean;
  /** Only the Echoes are wanted (the Marks): no phrases, and no sentences. */
  echoesOnly?: boolean;
};

const BUCKETS: [string, number, number][] = [["1–5", 1, 5], ["6–10", 6, 10], ["11–20", 11, 20], ["21–30", 21, 30], ["31–40", 31, 40], ["41+", 41, Infinity]];

/** Where a stretch of the reader text is in the editor. */
export function placeOf(reader: Reader, from: number, to: number): Place {
  const pieces = reader.pieces;
  let lo = 0;
  let hi = pieces.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (pieces[mid].from <= from) lo = mid;
    else hi = mid - 1;
  }
  const p = pieces[lo];
  if (!p) return { from: 0, to: 0, included: null };
  if (p.inclusion) return { from: p.at, to: p.at + 1, included: p.inclusion.label };
  return { from: p.at + (from - p.from), to: p.at + (Math.min(to, p.to) - p.from), included: null };
}

/** Each word's type where it stands, from Harper's answer for its passage. */
function tagsOf(reading: StatsText, opts: Options): (string | undefined)[] {
  const out: (string | undefined)[] = new Array(reading.tokens.length);
  if (!opts.english) return out;
  let at = -1;
  let words: TagWord[] = [];
  let k = 0;
  reading.tokens.forEach((t, i) => {
    if (t.passage < 0) return;
    if (t.passage !== at) {
      at = t.passage;
      words = opts.tags(reading.passages[at]) ?? [];
      k = 0;
    }
    while (k < words.length && words[k].to <= t.inPassage) k++;
    if (k < words.length && words[k].from <= t.inPassage) out[i] = words[k].tag;
  });
  return out;
}

/** The stats of what was read. */
export function statsOf(reading: StatsText, opts: Options): Stats {
  const { tokens } = reading;
  const tags = tagsOf(reading, opts);
  const name = tokens.map((t) => isName(t, opts.names, opts.english));
  const family = tokens.map((t, i) => (name[i] ? nameForm(t, opts.english) : opts.english ? opts.families.get(t.key) ?? t.key : t.key));
  const common = tokens.map((t, i) => {
    if (name[i]) return false;
    if (opts.english) return tags[i] !== undefined && COMMON_TAGS.has(tags[i]!);
    return opts.commonList?.has(t.key) ?? false;
  });
  const positions = positionsOf(reading);
  const counted = (i: number) => tokens[i].letters && !opts.hidden.has(family[i]);

  // The frequency list.
  const entries = new Map<string, { count: number; forms: Map<string, number>; at: number[] }>();
  tokens.forEach((t, i) => {
    if (!counted(i) || (common[i] && !opts.showCommon)) return;
    let e = entries.get(family[i]);
    if (!e) entries.set(family[i], (e = { count: 0, forms: new Map(), at: [] }));
    e.count++;
    const form = name[i] ? t.word.text : t.key;
    e.forms.set(form, (e.forms.get(form) ?? 0) + 1);
    e.at.push(i);
  });
  const words: WordEntry[] = [...entries].map(([f, e]) => ({
    family: f,
    count: e.count,
    forms: [...e.forms].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])),
    at: e.at,
    included: e.at.filter((i) => positions.inc[i] >= 0).length,
  })).sort((a, b) => b.count - a.count || a.family.localeCompare(b.family));

  // Echoes: each family's uses, a cluster while each is within the window of the one before.
  const echoes: Echo[] = [];
  const open = new Map<string, { last: number; at: number[]; gap: number }>();
  const close = (f: string) => {
    const c = open.get(f);
    if (c && c.at.length >= 2) echoes.push({ key: "", family: f, forms: [...new Set(c.at.map((i) => tokens[i].key))], at: c.at, gap: c.gap });
    open.delete(f);
  };
  let segment = -1;
  tokens.forEach((t, i) => {
    if (t.segment !== segment) {
      for (const f of [...open.keys()]) close(f);
      segment = t.segment;
    }
    if (!counted(i) || common[i]) return;
    const f = family[i];
    const c = open.get(f);
    if (c && i - c.last <= opts.window) {
      c.at.push(i);
      c.gap = Math.min(c.gap, i - c.last);
      c.last = i;
    } else {
      close(f);
      open.set(f, { last: i, at: [i], gap: Infinity });
    }
  });
  for (const f of [...open.keys()]) close(f);
  echoes.sort((a, b) => a.at[0] - b.at[0]);
  const seen = new Map<string, number>();
  for (const e of echoes) {
    const n = seen.get(e.family) ?? 0;
    seen.set(e.family, n + 1);
    e.key = `${e.family}#${n}`;
  }

  return {
    words,
    echoes,
    phrases: opts.echoesOnly ? [] : phrasesOf(reading, common),
    sentences: opts.echoesOnly ? { count: 0, average: null, buckets: [], longest: [], openings: [] } : sentenceStats(reading, family),
    english: opts.english,
    common: opts.english ? "types" : opts.commonList ? "list" : "none",
    positions,
  };
}

/** Where each word read is in the editor. */
function positionsOf(reading: StatsText): Positions {
  const { tokens, reader } = reading;
  const n = tokens.length;
  const positions: Positions = { from: new Int32Array(n), to: new Int32Array(n), inc: new Int32Array(n), labels: [] };
  const label = new Map<string, number>();
  tokens.forEach((t, i) => {
    const p = placeOf(reader, t.word.from, t.word.to);
    positions.from[i] = p.from;
    positions.to[i] = p.to;
    let inc = -1;
    if (p.included !== null) {
      inc = label.get(p.included) ?? positions.labels.length;
      if (inc === positions.labels.length) {
        label.set(p.included, inc);
        positions.labels.push(p.included);
      }
    }
    positions.inc[i] = inc;
  });
  return positions;
}

// ---- Repeated phrases ----

const MIN_PHRASE = 3;
const MAX_PHRASE = 6;
const MIN_USES = 3;

/** Runs of words with nothing but spaces (or a hyphen) between them, in one sentence and one stretch between edges. */
function runsOf(reading: StatsText): number[][] {
  const { tokens } = reading;
  const runs: number[][] = [];
  let run: number[] = [];
  tokens.forEach((t, i) => {
    const prev = tokens[i - 1];
    const joined = prev && t.sentence >= 0 && prev.sentence === t.sentence && prev.segment === t.segment
      && /^[\s-]*$/.test(t.word.passage.read().text.slice(prev.word.end, t.word.at));
    if (!joined) {
      if (run.length >= MIN_PHRASE) runs.push(run);
      run = [];
    }
    if (t.sentence >= 0) run.push(i);
  });
  if (run.length >= MIN_PHRASE) runs.push(run);
  return runs;
}

function phrasesOf(reading: StatsText, common: boolean[]): Phrase[] {
  const { tokens } = reading;
  const runs = runsOf(reading);
  // Each word as a number, and each run of words as a hash of them (small enough to be a small
  // integer to the JavaScript engine): counting half a million phrases by string would be slow.
  // Only phrases whose hash comes up three times are spelt out, and counted again by their
  // words, so two phrases with the same hash never add up.
  const ids = new Map<string, number>();
  const id = tokens.map((t) => {
    let n = ids.get(t.key);
    if (n === undefined) ids.set(t.key, (n = ids.size + 1));
    return n;
  });
  const each = (f: (hash: number, run: number[], at: number, n: number) => void) => {
    for (const run of runs) {
      for (let at = 0; at < run.length; at++) {
        let h = 0x811c9dc5;
        for (let n = 1; n <= MAX_PHRASE && at + n <= run.length; n++) {
          h = Math.imul(h ^ id[run[at + n - 1]], 0x01000193);
          if (n >= MIN_PHRASE) f((h ^ (h >>> 15)) & 0x3fffffff, run, at, n);
        }
      }
    }
  };
  const counts = new Map<number, number>();
  each((hash) => counts.set(hash, (counts.get(hash) ?? 0) + 1));
  // The phrases behind each hash that came up often enough, told apart by their words.
  /** `at`: each place's first and last word, one after the other. */
  type Group = { words: number[]; count: number; at: number[]; content: boolean };
  const groups = new Map<number, Group[]>();
  each((hash, run, at, n) => {
    if (counts.get(hash)! < MIN_USES) return;
    let list = groups.get(hash);
    if (!list) groups.set(hash, (list = []));
    let g = list.find((x) => x.words.length === n && x.words.every((w, k) => w === id[run[at + k]]));
    if (!g) {
      const words = run.slice(at, at + n);
      list.push((g = { words: words.map((i) => id[i]), count: 0, at: [], content: words.some((i) => !common[i] && tokens[i].letters) }));
    }
    g.count++;
    if (g.content) g.at.push(run[at], run[at + n - 1]); // a phrase of common words only is never listed
  });
  const spelt: string[] = [];
  for (const [key, n] of ids) spelt[n] = key;
  const found = new Map<string, Group>();
  for (const list of groups.values()) {
    for (const g of list) if (g.count >= MIN_USES) found.set(g.words.map((w) => spelt[w]).join(" "), g);
  }
  // The longest wins: a phrase inside a longer one listed as often isn't listed itself.
  const candidates = [...found].filter(([, p]) => p.content).sort((a, b) => b[0].split(" ").length - a[0].split(" ").length);
  const inside = new Map<string, number>();
  const phrases: Phrase[] = [];
  for (const [key, p] of candidates) {
    if ((inside.get(key) ?? 0) >= p.count) continue;
    const at: [number, number][] = [];
    for (let k = 0; k < p.at.length; k += 2) at.push([p.at[k], p.at[k + 1]]);
    phrases.push({ text: key, count: p.count, at });
    const words = key.split(" ");
    for (let n = MIN_PHRASE; n < words.length; n++) {
      for (let at = 0; at + n <= words.length; at++) {
        const sub = words.slice(at, at + n).join(" ");
        inside.set(sub, Math.max(inside.get(sub) ?? 0, p.count));
      }
    }
  }
  return phrases.sort((a, b) => b.count - a.count || b.text.split(" ").length - a.text.split(" ").length || a.text.localeCompare(b.text));
}

// ---- Sentences ----

function sentenceStats(reading: StatsText, family: string[]): SentenceStats {
  const { sentences, tokens, reader } = reading;
  const count = sentences.length;
  const allWords = tokens.length;
  const buckets = BUCKETS.map(([label, lo, hi]) => ({ label, count: sentences.filter((s) => s.words.length >= lo && s.words.length <= hi).length }));
  const longest = [...sentences]
    .sort((a, b) => b.words.length - a.words.length || a.from - b.from)
    .slice(0, 5)
    .filter((s) => s.words.length > 0)
    .map((s) => ({ words: s.words.length, text: s.text.length > 160 ? `${s.text.slice(0, 160).trimEnd()}…` : s.text, place: placeOf(reader, s.from, s.to) }));
  const starts = new Map<string, number[]>();
  for (const s of sentences) {
    const first = s.words.find((i) => tokens[i].letters);
    if (first === undefined) continue;
    const f = family[first];
    const list = starts.get(f);
    if (list) list.push(first);
    else starts.set(f, [first]);
  }
  const openings = [...starts]
    .filter(([, at]) => at.length >= 3)
    .map(([f, at]) => ({ family: f, count: at.length, share: count ? at.length / count : 0, at }))
    .sort((a, b) => b.count - a.count || a.family.localeCompare(b.family))
    .slice(0, 8);
  return { count, average: count > 0 ? allWords / count : null, buckets, longest, openings };
}

// ---- Settings (vault/marks.rs: "prose.<name>") ----

export const PROSE = "prose";
const HIDE = `${PROSE}.hide.`;
export const WINDOW = `${PROSE}.echo-window`;
export const ECHO_MARKS = `${PROSE}.echo-marks`;
export const DEFAULT_WINDOW = 50;

/** A Work's Hidden words, by family. */
export function hiddenWords(work: Record<string, string>): string[] {
  return Object.entries(work).filter(([k, v]) => k.startsWith(HIDE) && v === "on").map(([k]) => k.slice(HIDE.length));
}

/** The setting that hides a family in a Work (`on`), or shows it again. */
export const hideSetting = (family: string, on: boolean): [string, string] => [`${HIDE}${family}`, on ? "on" : ""];

/** How many words apart a family's uses are an Echo, in a Work's (or new Works') settings. */
export function windowOf(settings: Record<string, string>): number {
  const n = Number.parseInt(settings[WINDOW] ?? "", 10);
  return Number.isFinite(n) && n >= 2 ? Math.min(n, 1000) : DEFAULT_WINDOW;
}

/** Are Echoes marked in the editor, in a Work's (or new Works') settings? */
export const marksEchoes = (settings: Record<string, string>) => settings[ECHO_MARKS] === "on";

/** Does a family read as a word (not a number): something to hide or show. */
export const isWordLike = (family: string) => WORD_CHAR.test(family) && LETTER.test(family);
