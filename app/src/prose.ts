// A Work's text as it reads (GLOSSARY.md: Paragraph, Gap, Word, Footnote): its passages, its
// Words, where a capital is expected, its sentences, its counts (what a range has starting in it:
// the word count's line and the Chapter list), and where each character as it reads came from in
// the text as typed, so a Suggestion edits the real source. Emphasis and strong are seen through, `--`,
// `---` and `...` read as their glyphs, a heading without its `=`s and a Story element's text
// without its `#name(…)[` and `]`; comments, code, raw, maths, labels, links and Inclusions are
// breaks (`BREAK`) that are never read.
//
// `readProse` is the pure core: text and the Paragraph setting in, a `Prose` out, without an
// editor (the Prose stats worker calls it directly). The editor's own is `proseOf`
// (paragraphview.ts), shared by every Mod.
//
// Passages come in reading order: each Paragraph or heading, then the text of its Footnotes,
// nested ones included. A heading is always a passage of its own. A Footnote is read apart: the
// sentence it sits in reads as if it weren't there (so `"Wait,"#footnote[…] she said.` is still a
// Dialogue tag), and a Word never runs across the seam it leaves. Each passage is read on first
// request and kept by its source text, so after an edit only the passage edited is read again.
//
// Every Mod reads through `Prose`. The older public readers below (`readPara`, `passagesOf`,
// `notesOf`) have no callers left but their own tests; `readPara` is also what a passage is read with.

import { parseMarkup } from "./markup";
import { continues, endsParagraph, isProse, paragraphBreak, paragraphsOf, type Paragraphs } from "./paragraphs";

export { paragraphsOf };
export type { Paragraphs };

/** Where nothing is read: a comment, code, a Story element, an Inclusion. Never part of a word or a sentence. */
export const BREAK = "\u0000";
const INCLUSION = "￼"; // inclusions.ts
/** Content blocks that are only formatting, read through like emphasis: `#emph[…]`. */
const TRANSPARENT = new Set(["emph", "strong", "smallcaps", "underline", "strike", "overline", "highlight", "sub", "super", "text"]);

/** A paragraph as it reads, each character mapped back to the stretch of source it stands for. */
export type Para = {
  text: string;
  /** Source start and end of each character as it reads. */
  from: number[];
  to: number[];
  /** Where the paragraph is in the source. */
  start: number;
  end: number;
  /** Where a Footnote was taken out (indexes into `text`): no word runs across one. */
  seams: number[];
  /** The BREAKs (indexes into `text`) that are code, a Story element or an Inclusion: edges, unlike maths, raw text or a comment. */
  edges: number[];
};

/** What's read besides the prose: headings (without their `=`s), and the text inside Story elements. */
export type Reading = { headings?: boolean; elements?: boolean };

const PLAIN = 0;
const HIDE = 1;
const STOP = 2;
const GLYPH = 3;

export function readPara(source: string, start: number, end: number, reading: Reading = {}): Para {
  const src = source.slice(start, end);
  const n = src.length;
  const kind = new Uint8Array(n);
  /** Code and Inclusions: their BREAKs are edges. */
  const edge = new Uint8Array(n);
  const glyphs = new Map<number, { to: number; glyph: string }>();
  const set = (from: number, to: number, k: number) => kind.fill(k, Math.max(0, from - start), Math.min(n, to - start));
  /** Open content blocks: whether each is read through. */
  const blocks: boolean[] = [];
  let stopFrom = -1;
  const notes: { from: number; to: number }[] = [];
  for (const span of parseMarkup(src, start)) {
    switch (span.kind) {
      case "footnote":
        notes.push(span);
        break;
      case "heading":
        if (reading.headings) set(span.mark[0], span.mark[1], HIDE);
        else set(span.from, span.to, STOP);
        break;
      case "strong":
      case "emph":
        set(span.open[0], span.open[1], HIDE);
        set(span.close[0], span.close[1], HIDE);
        break;
      case "escape": set(span.from, span.from + 1, HIDE); break;
      case "linebreak":
      case "list": set(span.from, span.to, HIDE); break;
      case "glyph":
        set(span.from, span.to, GLYPH);
        glyphs.set(span.from - start, { to: span.to - start, glyph: span.glyph });
        break;
      case "code": {
        edge.fill(1, Math.max(0, span.from - start), Math.min(n, span.to - start));
        const code = source.slice(span.from, span.to);
        if (code.endsWith("[")) {
          const name = /^#([\p{L}_][\p{L}\p{N}_-]*)/u.exec(code)?.[1] ?? "";
          const through = TRANSPARENT.has(name) && blocks.every((b) => b);
          blocks.push(through);
          if (through) set(span.from, span.to, HIDE);
          else {
            if (stopFrom === -1 && !reading.elements) stopFrom = span.from;
            set(span.from, span.to, STOP);
          }
        } else if (code === "]" && blocks.length > 0) {
          const through = blocks.pop();
          if (through) set(span.from, span.to, HIDE);
          else if (reading.elements) set(span.from, span.to, STOP);
          else if (blocks.every((b) => b) && stopFrom !== -1) {
            set(stopFrom, span.to, STOP); // the whole Story element, its text too
            stopFrom = -1;
          }
        } else set(span.from, span.to, STOP);
        break;
      }
      default: set(span.from, span.to, STOP); // raw, comments, math, labels, links
    }
  }
  if (stopFrom !== -1) set(stopFrom, end, STOP);
  // A Story element whose text runs on past the passage (`#epigraph[` on a line of its own): the
  // `[` it opens and a `]` that closes one opened before the passage are its code too.
  const opened: number[] = [];
  for (let i = 0; i < n; i++) {
    if (kind[i] !== PLAIN || (i > 0 && kind[i - 1] === HIDE && src[i - 1] === "\\")) continue;
    if (src[i] === "[") {
      if (i > 0 && kind[i - 1] === STOP && edge[i - 1]) {
        kind[i] = STOP;
        edge[i] = 1;
      } else opened.push(i);
    } else if (src[i] === "]") {
      if (opened.pop() === undefined) {
        kind[i] = STOP;
        edge[i] = 1;
      }
    }
  }
  for (let i = src.indexOf(INCLUSION); i !== -1; i = src.indexOf(INCLUSION, i + 1)) {
    kind[i] = STOP;
    edge[i] = 1;
  }
  // Footnotes, whatever is inside them: read apart, as if they weren't here.
  const noteAt = new Set<number>();
  for (const f of notes) {
    set(f.from, f.to, HIDE);
    noteAt.add(f.from - start);
  }

  let text = "";
  const from: number[] = [];
  const to: number[] = [];
  const seams: number[] = [];
  const edges: number[] = [];
  for (let i = 0; i < n;) {
    const k = kind[i];
    if (k === PLAIN) {
      text += src[i];
      from.push(start + i);
      to.push(start + i + 1);
      i++;
    } else if (k === GLYPH) {
      const g = glyphs.get(i);
      if (!g) { i++; continue; }
      text += g.glyph;
      from.push(start + i);
      to.push(start + g.to);
      i = g.to;
    } else {
      let j = i + 1;
      while (j < n && kind[j] === k) j++;
      if (k === HIDE && noteAt.size) {
        for (let x = i; x < j; x++) if (noteAt.has(x)) { seams.push(text.length); break; }
      }
      if (k === STOP) {
        if (edge.subarray(i, j).includes(1)) edges.push(text.length);
        text += BREAK;
        from.push(start + i);
        to.push(start + j);
      }
      i = j;
    }
  }
  return { text, from, to, start, end, seams, edges };
}

/**
 * A stretch of a Work's text read as a paragraph: a paragraph, or the text of a Footnote
 * (`note`). `gapBefore`: a Gap comes right before it (paragraphs.ts).
 */
export type PassageRange = { start: number; end: number; note: boolean; gapBefore?: boolean };

/** The Footnotes' texts in a stretch of source (nested ones too), as passages, in order. */
export function notesOf(source: string, start: number, end: number): PassageRange[] {
  if (!source.slice(start, end).includes("#footnote[")) return [];
  return parseMarkup(source.slice(start, end), start)
    .filter((s): s is Extract<typeof s, { kind: "footnote" }> => s.kind === "footnote")
    .sort((a, b) => a.from - b.from)
    .map((f) => ({ start: f.open[1], end: f.close[0], note: true }));
}

/**
 * Every passage of a Work's text: each Paragraph (`atLine`: they end at every line ending,
 * paragraphs.ts), followed by the text of each Footnote in it. `withGaps`: each says whether a
 * Gap comes before it.
 */
export function passagesOf(source: string, atLine = false, withGaps = false): PassageRange[] {
  const out: PassageRange[] = [];
  for (const p of paragraphsOf(source, atLine, withGaps)) {
    out.push({ ...p, note: false });
    out.push(...notesOf(source, p.start, p.end));
  }
  return out;
}

// ---- Read text, and Suggestions as edits to it ----

/** An edit to text as it reads (indexes into `ReadText.text`); `shows`: what a Suggestion's label shows for it, if not `insert`. */
export type ReadEdit = { at: number; to: number; insert: string; shows?: string };

/** An edit to the text as typed. */
export type SourceEdit = { from: number; to: number; insert: string };

/** Some text as it reads, each character mapped back to the stretch of source it stands for. */
export interface ReadText {
  /** As it reads; `BREAK` where nothing is read. */
  readonly text: string;
  /** Where `at`..`end` of `text` is in the source; `at === end`: an insertion point there. Throws `RangeError` outside `text`. */
  source(at: number, end: number): { from: number; to: number };
  /** A Suggestion making `edits`: the same edits to the source, and a label showing the text around them as it reads after them. */
  suggestion(edits: ReadEdit[]): { label: string; edits: SourceEdit[] };
  /**
   * It on one line, as Harper is sent it: every blank a space, and where something not read sat
   * between two words, a stand-in space (else nothing, and never two spaces). `toRead[i]`: where
   * `text[i]` is in the text as it reads; -1 for a stand-in space. The same object each time.
   */
  line(): OneLine;
}

/** Text as it reads on one line (`ReadText.line`). */
export type OneLine = { readonly text: string; readonly toRead: Int32Array };

const WORDY = /[\p{L}\p{M}\p{N}]/u;

function oneLine(t: string): OneLine {
  let text = "";
  const toRead: number[] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== BREAK) {
      text += isSpace(t[i]) ? " " : t[i];
      toRead.push(i);
      continue;
    }
    while (i + 1 < t.length && t[i + 1] === BREAK) i++;
    if (WORDY.test(text.slice(-1)) && WORDY.test(t[i + 1] ?? "")) {
      text += " ";
      toRead.push(-1);
    } else if (text.endsWith(" ")) {
      while (i + 1 < t.length && isSpace(t[i + 1])) i++;
    }
  }
  return { text, toRead: Int32Array.from(toRead) };
}

class MappedText implements ReadText {
  private oneLine: OneLine | null = null;

  constructor(
    readonly text: string,
    /** Where each character starts and ends in the source. */
    readonly starts: ArrayLike<number>,
    private readonly ends: ArrayLike<number>,
    /** Where an empty text is in the source. */
    private readonly origin: number,
  ) {}

  source(at: number, end: number): { from: number; to: number } {
    const n = this.text.length;
    if (!(Number.isInteger(at) && Number.isInteger(end) && 0 <= at && at <= end && end <= n)) {
      throw new RangeError(`${at}..${end} is outside the text as it reads (0..${n})`);
    }
    if (at === end) {
      const pos = at < n ? this.starts[at] : n > 0 ? this.ends[n - 1] : this.origin;
      return { from: pos, to: pos };
    }
    return { from: this.starts[at], to: this.ends[end - 1] };
  }

  suggestion(edits: ReadEdit[]): { label: string; edits: SourceEdit[] } {
    const out = edits.map((e) => ({ ...this.source(e.at, e.to), insert: e.insert }));
    return { label: this.label(edits), edits: out };
  }

  line(): OneLine {
    return (this.oneLine ??= oneLine(this.text));
  }

  /** What the text around the edits reads like after them: `"Hi," she said.` */
  private label(edits: ReadEdit[]): string {
    if (edits.length === 0) return "";
    const t = this.text;
    const lo = Math.min(...edits.map((e) => e.at));
    const hi = Math.max(...edits.map((e) => e.to));
    let from = lo;
    let words = 0;
    while (from > 0 && words < 4) {
      from--;
      if (/\s/.test(t[from]) && !/\s/.test(t[from + 1] ?? "")) words++;
      if (t[from] === BREAK || (t[from] === "\n" && words > 0)) { from++; break; }
    }
    let to = hi;
    words = 0;
    while (to < t.length && words < 4) {
      if (/\s/.test(t[to]) && !/\s/.test(t[to - 1] ?? "")) words++;
      if (t[to] === BREAK || (words > 2 && /[.!?]/.test(t[to - 1]))) break;
      to++;
    }
    let out = "";
    let at = from;
    for (const e of [...edits].sort((a, b) => a.at - b.at)) {
      out += t.slice(at, e.at) + (e.shows ?? e.insert);
      at = e.to;
    }
    out += t.slice(at, to);
    const text = out.replace(/\n\n/g, " ¶ ").replace(/\s+/g, " ").trim();
    return (from > 0 ? "…" : "") + text + (to < t.length ? "…" : "");
  }
}

// ---- The core: a Work's passages and Words ----

/** A stretch of a Work's text read on its own: a Paragraph, a heading, or the text of a Footnote (`note`). */
export interface Passage {
  readonly kind: "paragraph" | "heading" | "note";
  /** Where it is in the source. */
  readonly from: number;
  readonly to: number;
  /** Its source text. The same key reads the same, relative to `from`: `read()` is then the very same. */
  readonly key: string;
  /** A Gap comes right before it (only where Paragraphs end at every line ending). */
  readonly gapBefore: boolean;
  /** The passage after it that isn't a Footnote's; null for a Footnote's, before a Gap, or at the end. */
  readonly next: Passage | null;
  /** Its Words, in order. */
  words(): readonly Word[];
  /** Its sentences, in order; a heading has none. */
  sentences(): readonly Sentence[];
  /**
   * Its text as it reads, its source positions relative to `from`. `"running"`: headings and Story
   * elements, their text too, are skipped whole (one `BREAK` each), as the Dialogue checker, the
   * Grammar checker and Syntax highlighting read; its Words are the same either way.
   */
  read(as?: "all" | "running"): ReadText;
}

/** A Word (GLOSSARY.md): a run of letters and digits with any apostrophes inside it, in the text as it reads. */
export type Word = {
  /** Where it is in the source, any markup inside it included. */
  from: number;
  to: number;
  /** As it reads, with straight apostrophes. */
  text: string;
  /** A capital is expected here: a sentence starts, quoted speech starts, or it's after `:`, `;`, `(`, `[` or a dash. */
  capitalExpected: boolean;
  passage: Passage;
  /** Where it is in `passage.read().text`. */
  at: number;
  end: number;
  /** Equal for two Words with no heading, Story element, Gap, Footnote or Inclusion edge between them. */
  stretch: number;
  /** The sentence it's in; null exactly in a heading. */
  sentence: Sentence | null;
};

/**
 * A sentence: never across a passage's edge, and never in a heading. It ends at `.`, `!`, `?` or
 * `…` (and any closing quotes or brackets) when the next one starts, so `She said, "Wait here."`
 * is one; a title ("Mr.") or an initial ends none.
 */
export type Sentence = {
  /** Where it is in the source, without the spaces around it. */
  from: number;
  to: number;
  passage: Passage;
  /** Where it is in `passage.read().text`. */
  at: number;
  end: number;
  /** Its Words, in order: at least one. */
  words: readonly Word[];
};

/** How much text there is, as it reads: what a range has starting in it. */
export type Counts = {
  words: number;
  sentences: number;
  /** Characters as they read, never a line break (an emoji is one); with and without spaces. */
  characters: number;
  charactersNoSpaces: number;
  /** Of `words`, those in Footnotes' text. */
  footnoteWords: number;
};

/** A Work's text as it reads. Ranges are in the source; a Word, a sentence or a character is in one if it starts there. */
export interface Prose {
  /** The passages overlapping `from`..`to`, in reading order. */
  passages(from?: number, to?: number): readonly Passage[];
  /** The Words starting in `from`..`to`, in reading order. */
  words(from?: number, to?: number): readonly Word[];
  /** The sentences starting in `from`..`to`, in reading order. */
  sentences(from?: number, to?: number): readonly Sentence[];
  /** The Word over `pos` in the source, if any. */
  wordAt(pos: number): Word | null;
  /** The Words, sentences and characters starting in `from`..`to`. */
  counts(from?: number, to?: number): Counts;
  /** What a Suggestion writes to start a new Paragraph, as the Paragraph setting has it: a blank line or a line ending. */
  readonly paragraphBreak: string;
}

/** A passage as it reads, relative to its start: kept by its source text. */
type PassageRead = {
  text: MappedText;
  /** Read running, on first request. */
  running: MappedText | null;
  /** `sentence`: its index in `sentences`. */
  words: { at: number; end: number; from: number; to: number; text: string; capitalExpected: boolean; cut: number; sentence: number }[];
  /** Its sentences (if it isn't a heading), each with at least one Word. */
  sentences: { at: number; end: number; from: number; to: number }[];
  /** How many edges (seams and edge BREAKs) it has. */
  cuts: number;
  /** How many characters it has as it reads, and how many of them are spaces. */
  characters: number;
  spaces: number;
};

/** What's read of a passage: headings and Story elements' text too. */
const ALL: Reading = { headings: true, elements: true };
const WORD = /[\p{L}\p{M}\p{N}]+(?:['’][\p{L}\p{M}\p{N}]+)*/gu;
/** Titles whose full stop doesn't end a sentence. */
const TITLES = new Set(["Mr", "Mrs", "Ms", "Mx", "Dr", "Prof", "Rev", "St", "Sr", "Jr", "Capt", "Col", "Gen", "Lt", "Sgt"]);
const isUpper = (c: string | undefined) => c !== undefined && c !== c.toLowerCase() && c === c.toUpperCase();
const isSpace = (c: string) => /\s/.test(c);
const QUOTES = "\"'“”‘’";

/** Does the quote at `j` open quoted speech? Curly ones say; a straight one does after nothing, a space, a break or an opening bracket. */
function opensQuote(text: string, j: number): boolean {
  const c = text[j];
  if (c === "“" || c === "‘") return true;
  if (c === "”" || c === "’") return false;
  const before = text[j - 1];
  return before === undefined || isSpace(before) || before === BREAK || "([{—–“‘".includes(before);
}

/** Does the `.`, `!`, `?` or `…` at `j` end a sentence? A full stop after a title ("Mr.") or an initial doesn't. */
function endsSentence(text: string, j: number): boolean {
  const c = text[j];
  if (c === "!" || c === "?" || c === "…") return true;
  if (c !== ".") return false;
  let s = j;
  while (s > 0 && /\p{L}/u.test(text[s - 1])) s--;
  const word = text.slice(s, j);
  return !(TITLES.has(word) || (word.length === 1 && isUpper(word) && word !== "I"));
}

/** Is a capital expected at `at` in a passage's read text? `edges`: its BREAKs that are edges, where something starts afresh. */
function capitalExpectedAt(text: string, at: number, edges: Set<number>): boolean {
  let j = at - 1;
  while (j >= 0 && (isSpace(text[j]) || (text[j] === BREAK && !edges.has(j)))) j--;
  if (j < 0 || text[j] === BREAK) return true;
  const c = text[j];
  if (":;([—–".includes(c)) return true;
  if (QUOTES.includes(c) && opensQuote(text, j)) return true;
  // After closing quotes and brackets, what's inside them says: `"Stop." Then`, `(He left.) Then`.
  while (j >= 0 && (QUOTES.includes(text[j]) || text[j] === ")" || text[j] === "]")) j--;
  return j >= 0 && endsSentence(text, j);
}

/** Where a sentence can end: its marks, then any closing quotes or brackets. */
const SENTENCE_END = /[.!?…]+["'”’»)\]]*/gu;
/** What starts the next sentence after an end mark: a capital, a digit, an opening quote or bracket, a dash. */
const SENTENCE_START = /[\p{Lu}\p{Lt}\p{N}"'“‘«„(\[¿¡—–-]/u;
/** Nothing to read: a space or a break. */
const isBlank = (c: string) => c === BREAK || isSpace(c);

/**
 * The stretches of a passage's read text that are sentences, without the blanks around them. One
 * ends at an end mark (and its closing quotes) followed by a blank and then something that starts
 * a sentence, or by nothing: so in `“Go!” she said.` the `!` ends nothing, nor does a `.` inside a
 * word or a number ("U.S.", "3.50"), after a title or after an initial.
 */
function sentenceSpans(text: string): [number, number][] {
  const out: [number, number][] = [];
  const add = (a: number, b: number) => {
    while (a < b && isBlank(text[a])) a++;
    while (b > a && isBlank(text[b - 1])) b--;
    if (b > a) out.push([a, b]);
  };
  let from = 0;
  for (const m of text.matchAll(SENTENCE_END)) {
    const stop = m.index + m[0].length;
    if (stop < text.length && !isBlank(text[stop])) continue;
    let next = stop;
    while (next < text.length && isBlank(text[next])) next++;
    if (next < text.length && !SENTENCE_START.test(text[next])) continue;
    if (text[m.index] === "." && !endsSentence(text, m.index)) continue;
    add(from, stop);
    from = stop;
  }
  add(from, text.length);
  return out;
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/** Is the read character at `i` one that's counted: not a break or a line break, and not the second half of an emoji? */
function counted(text: string, i: number): boolean {
  const c = text[i];
  return c !== BREAK && c !== "\n" && c !== "\r" && !isLowSurrogate(text.charCodeAt(i));
}

/** Reads one passage's source text, relative to its start. */
function readPassage(key: string): PassageRead {
  const p = readPara(key, 0, key.length, ALL);
  const edges = new Set(p.edges);
  const cutsAt = [...p.seams, ...p.edges].sort((a, b) => a - b);
  const words: PassageRead["words"] = [];
  let cut = 0;
  for (const m of p.text.matchAll(WORD)) {
    const start = m.index;
    const stop = start + m[0].length;
    // A Word never runs across a Footnote's seam: `word#footnote[…]s` is two.
    const pieces = [start, ...p.seams.filter((s) => s > start && s < stop), stop];
    for (let k = 0; k + 1 < pieces.length; k++) {
      const [at, end] = [pieces[k], pieces[k + 1]];
      while (cut < cutsAt.length && cutsAt[cut] <= at) cut++;
      words.push({
        at,
        end,
        from: p.from[at],
        to: p.to[end - 1],
        text: p.text.slice(at, end).replace(/’/g, "'"),
        capitalExpected: capitalExpectedAt(p.text, at, edges),
        cut,
        sentence: -1,
      });
    }
  }
  // Sentences, each with at least one Word.
  const sentences: PassageRead["sentences"] = [];
  let w = 0;
  for (const [at, end] of sentenceSpans(p.text)) {
    while (w < words.length && words[w].at < at) w++;
    if (w >= words.length || words[w].at >= end) continue;
    for (; w < words.length && words[w].at < end; w++) words[w].sentence = sentences.length;
    sentences.push({ at, end, from: p.from[at], to: p.to[end - 1] });
  }
  let characters = 0;
  let spaces = 0;
  for (let i = 0; i < p.text.length; i++) {
    if (!counted(p.text, i)) continue;
    characters++;
    if (isSpace(p.text[i])) spaces++;
  }
  return { text: new MappedText(p.text, p.from, p.to, 0), running: null, words, sentences, cuts: cutsAt.length, characters, spaces };
}

class SourcePassage implements Passage {
  next: Passage | null = null;
  constructor(
    readonly kind: Passage["kind"],
    readonly from: number,
    readonly to: number,
    readonly key: string,
    readonly gapBefore: boolean,
    private readonly prose: ProseOfText,
  ) {}
  words(): readonly Word[] {
    return this.prose.wordsOf(this);
  }
  sentences(): readonly Sentence[] {
    return this.prose.sentencesOf(this);
  }
  read(as: "all" | "running" = "all"): ReadText {
    const r = this.prose.readOf(this.key);
    if (as === "all") return r.text;
    if (!r.running) {
      const p = readPara(this.key, 0, this.key.length);
      r.running = new MappedText(p.text, p.from, p.to, 0);
    }
    return r.running;
  }
}

/** A heading line in some text (at its start or after a line ending). */
const HEADING_LINE = /(^|\n)[ \t]*=+( |\n|$)/;

type Piece = { kind: "paragraph" | "heading"; from: number; to: number };

/**
 * The pieces of a Paragraph's stretch of source: the Paragraph, less any heading lines in it,
 * which are passages of their own whatever the Paragraph setting.
 */
function splitHeadings(text: string, from: number, to: number): Piece[] {
  const src = text.slice(from, to);
  if (!HEADING_LINE.test(src)) return [{ kind: "paragraph", from, to }];
  const out: Piece[] = [];
  const rest = (a: number, b: number) => {
    while (a < b && isSpace(text[a])) a++;
    while (b > a && isSpace(text[b - 1])) b--;
    if (b > a) out.push({ kind: "paragraph", from: a, to: b });
  };
  let at = from;
  for (const span of parseMarkup(src, from)) {
    if (span.kind !== "heading") continue;
    rest(at, span.from);
    let end = span.to;
    while (end > span.from && isSpace(text[end - 1])) end--;
    out.push({ kind: "heading", from: span.from, to: end });
    at = span.to;
  }
  rest(at, to);
  return out;
}

/**
 * How a stretch of text with no blank line in it moves the depth of brackets (a Story element's or
 * Footnote's text) as the parser reads it: a `[` or `]` in a comment, a string, raw text, maths, a
 * label, a link or an escape doesn't count. As `[close, open]`, what's left once the pairs inside
 * it match: depth `d` before it is `max(d - close, 0) + open` after.
 */
function bracketsOf(block: string): [number, number] {
  if (!/[[\]]/.test(block)) return [0, 0];
  const counts = new Uint8Array(block.length).fill(1);
  for (const span of parseMarkup(block)) {
    switch (span.kind) {
      case "heading":
      case "strong":
      case "emph":
      case "footnote":
      case "glyph":
      case "list":
      case "linebreak":
        break;
      case "code":
        counts.fill(0, span.from, span.to);
        // Only a Story element's own brackets count: the `[` ending `#name(…)[`, and its `]`.
        if (block[span.to - 1] === "[" || block.slice(span.from, span.to) === "]") counts[span.to - 1] = 1;
        break;
      default:
        counts.fill(0, span.from, span.to);
    }
  }
  let close = 0;
  let open = 0;
  for (let i = 0; i < block.length; i++) {
    if (!counts[i]) continue;
    if (block[i] === "[") open++;
    else if (block[i] === "]") {
      if (open > 0) open--;
      else close++;
    }
  }
  return [close, open];
}

/** The texts of the Footnotes in a passage's source text (relative to it), nested ones too, in order. */
function notesIn(key: string): [number, number][] {
  if (!key.includes("#footnote[")) return [];
  return parseMarkup(key)
    .filter((s): s is Extract<typeof s, { kind: "footnote" }> => s.kind === "footnote")
    .sort((a, b) => a.from - b.from)
    .map((f) => [f.open[1], f.close[0]]);
}

/** What one `Prose` keeps, by source text, for the next one of the same Work to take over. */
type Kept = {
  reads: Map<string, PassageRead>;
  notes: Map<string, [number, number][]>;
  brackets: Map<string, [number, number]>;
};

class ProseOfText implements Prose {
  private readonly list: SourcePassage[] = [];
  /** Only what this Prose's passages use, so what's kept never outgrows the Work. */
  readonly kept: Kept = { reads: new Map(), notes: new Map(), brackets: new Map() };
  private all: { words: Word[]; sentences: Sentence[] } | null = null;
  private readonly byPassage = new Map<Passage, { words: Word[]; sentences: Sentence[] }>();
  private total: Counts | null = null;
  readonly paragraphBreak: string;

  constructor(private readonly text: string, private readonly paragraphs: Paragraphs, before: Kept | null) {
    this.paragraphBreak = paragraphBreak(paragraphs === "line");
    const take = <T>(map: Map<string, T>, old: Map<string, T> | undefined, key: string, make: () => T): T => {
      let v = map.get(key) ?? old?.get(key);
      if (v === undefined) v = make();
      map.set(key, v);
      return v;
    };
    const brackets = (block: string) => take(this.kept.brackets, before?.brackets, block, () => bracketsOf(block));
    let last: SourcePassage | null = null;
    for (const para of this.paragraphRanges(brackets)) {
      for (const piece of splitHeadings(text, para.from, para.to)) {
        const key = text.slice(piece.from, piece.to);
        const gap = para.gapBefore && piece.from === para.from;
        const p = new SourcePassage(piece.kind, piece.from, piece.to, key, gap, this);
        if (last) last.next = gap ? null : p;
        last = p;
        this.list.push(p);
        for (const [a, b] of take(this.kept.notes, before?.notes, key, () => notesIn(key))) {
          this.list.push(new SourcePassage("note", piece.from + a, piece.from + b, key.slice(a, b), false, this));
        }
      }
    }
    // The reads of the passages still here are taken over; nothing else is kept from before.
    if (before) {
      for (const p of this.list) {
        const r = before.reads.get(p.key);
        if (r) this.kept.reads.set(p.key, r);
      }
    }
  }

  /**
   * The Paragraphs' stretches of source, without the spaces around them, and whether a Gap comes
   * before each. A blank line always ends one; at every line ending, so does every line ending
   * except one after `\`, and a blank line between two lines of prose, outside any brackets, is a
   * Gap (as paragraphs.rs reads it, but with the brackets as the parser finds them).
   */
  private paragraphRanges(brackets: (block: string) => [number, number]): { from: number; to: number; gapBefore: boolean }[] {
    const text = this.text;
    const atLine = this.paragraphs === "line";
    const out: { from: number; to: number; gapBefore: boolean }[] = [];
    let depth = 0;
    /** Where the run of text with no blank line in it, read next for its brackets, starts. */
    let blockFrom = 0;
    let at = 0;
    let gapNext = false;
    const push = (from: number, to: number) => {
      while (from < to && isSpace(text[from])) from++;
      while (to > from && isSpace(text[to - 1])) to--;
      if (to > from) {
        out.push({ from, to, gapBefore: gapNext });
        gapNext = false;
      }
    };
    const breaks = /\n[ \t]*(?:\n[ \t]*)*/g;
    for (let m = breaks.exec(text); m; m = breaks.exec(text)) {
      const blank = m[0].slice(1).includes("\n");
      if (!blank && (!atLine || !endsParagraph(text, m.index))) continue;
      push(at, m.index);
      at = m.index + m[0].length;
      if (!blank || !atLine) continue;
      const [close, open] = brackets(text.slice(blockFrom, m.index));
      depth = Math.max(depth - close, 0) + open;
      blockFrom = at;
      const before = text.slice(text.lastIndexOf("\n", m.index - 1) + 1, m.index);
      const lineEnd = text.indexOf("\n", at);
      const after = text.slice(at, lineEnd === -1 ? text.length : lineEnd);
      gapNext = out.length > 0 && depth === 0 && isProse(before) && !continues(before) && isProse(after);
    }
    push(at, text.length);
    return out;
  }

  readOf(key: string): PassageRead {
    let r = this.kept.reads.get(key);
    if (!r) this.kept.reads.set(key, (r = readPassage(key)));
    return r;
  }

  passages(from?: number, to?: number): readonly Passage[] {
    if (from === undefined && to === undefined) return this.list;
    const a = from ?? -Infinity;
    const b = to ?? Infinity;
    return this.list.filter((p) => (a === b ? p.from <= a && a <= p.to : p.from < b && a < p.to));
  }

  /** Every Word, each with its stretch and sentence, and every sentence, in reading order. */
  private allWords(): { words: Word[]; sentences: Sentence[] } {
    if (this.all) return this.all;
    const all: Word[] = [];
    const allSentences: Sentence[] = [];
    let fresh = 0;
    /** The stretch the Paragraphs' own text is in (a Footnote's is apart); -1 before the first. */
    let main = -1;
    let afterHeading = false;
    for (const p of this.list) {
      const r = this.readOf(p.key);
      let stretch: number;
      if (p.kind === "note") stretch = fresh++;
      else {
        if (main === -1 || p.gapBefore || afterHeading || p.kind === "heading") main = fresh++;
        afterHeading = p.kind === "heading";
        stretch = main;
      }
      // A heading has no sentences.
      const sentences: (Sentence & { words: Word[] })[] = p.kind === "heading"
        ? []
        : r.sentences.map((s) => ({ from: p.from + s.from, to: p.from + s.to, passage: p, at: s.at, end: s.end, words: [] }));
      const mine: Word[] = [];
      let cut = 0;
      for (const w of r.words) {
        if (w.cut > cut) {
          stretch = fresh++;
          cut = w.cut;
        }
        const sentence = sentences[w.sentence] ?? null;
        const word: Word = { from: p.from + w.from, to: p.from + w.to, text: w.text, capitalExpected: w.capitalExpected, passage: p, at: w.at, end: w.end, stretch, sentence };
        sentence?.words.push(word);
        mine.push(word);
      }
      if (r.cuts > cut) stretch = fresh++;
      if (p.kind !== "note") main = stretch;
      this.byPassage.set(p, { words: mine, sentences });
      all.push(...mine);
      allSentences.push(...sentences);
    }
    return (this.all = { words: all, sentences: allSentences });
  }

  wordsOf(p: Passage): readonly Word[] {
    this.allWords();
    return this.byPassage.get(p)?.words ?? [];
  }

  sentencesOf(p: Passage): readonly Sentence[] {
    this.allWords();
    return this.byPassage.get(p)?.sentences ?? [];
  }

  words(from?: number, to?: number): readonly Word[] {
    const all = this.allWords().words;
    if (from === undefined && to === undefined) return all;
    const a = from ?? -Infinity;
    const b = to ?? Infinity;
    return all.filter((w) => a <= w.from && w.from < b);
  }

  sentences(from?: number, to?: number): readonly Sentence[] {
    const all = this.allWords().sentences;
    if (from === undefined && to === undefined) return all;
    const a = from ?? -Infinity;
    const b = to ?? Infinity;
    return all.filter((s) => a <= s.from && s.from < b);
  }

  counts(from?: number, to?: number): Counts {
    const whole = from === undefined && to === undefined;
    if (whole && this.total) return this.total;
    const a = from ?? -Infinity;
    const b = to ?? Infinity;
    const out: Counts = { words: 0, sentences: 0, characters: 0, charactersNoSpaces: 0, footnoteWords: 0 };
    let spaces = 0;
    this.allWords();
    for (const p of this.list) {
      if (!(p.from < b && a < p.to)) continue;
      const r = this.readOf(p.key);
      const mine = this.byPassage.get(p)!;
      const note = p.kind === "note";
      if (a <= p.from && p.to <= b) {
        out.words += mine.words.length;
        out.sentences += mine.sentences.length;
        out.characters += r.characters;
        spaces += r.spaces;
        if (note) out.footnoteWords += mine.words.length;
        continue;
      }
      // Only some of it: what starts in the range.
      const inside = (pos: number) => a <= pos && pos < b;
      const words = mine.words.filter((w) => inside(w.from)).length;
      out.words += words;
      if (note) out.footnoteWords += words;
      out.sentences += mine.sentences.filter((s) => inside(s.from)).length;
      const { text, starts } = r.text;
      for (let i = 0; i < text.length; i++) {
        if (!counted(text, i) || !inside(p.from + starts[i])) continue;
        out.characters++;
        if (isSpace(text[i])) spaces++;
      }
    }
    out.charactersNoSpaces = out.characters - spaces;
    if (whole) this.total = out;
    return out;
  }

  wordAt(pos: number): Word | null {
    // The innermost passage over it comes last in reading order (a Footnote's after its Paragraph's).
    for (const p of [...this.passages(pos, pos)].reverse()) {
      const w = p.words().find((x) => x.from <= pos && pos < x.to);
      if (w) return w;
    }
    return null;
  }
}

/**
 * A Work's text as it reads, its Paragraphs ending as `paragraphs` says. `previous`: the Work's
 * Prose before an edit, whose passages still here aren't read again.
 */
export function readProse(text: string, paragraphs: Paragraphs, previous?: Prose): Prose {
  return new ProseOfText(text, paragraphs, previous instanceof ProseOfText ? previous.kept : null);
}
