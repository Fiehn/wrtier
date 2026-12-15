// A generated novel, for the tests that measure reading a Work of a novel's length: Chapters, each
// of Paragraphs ending at every line ending (the Vault's default), some with a Gap before them,
// dialogue, emphasis, Footnotes, nested ones too, and Inclusions' characters if asked for. The same
// options always make the same text, so nothing large is kept in the repository. Only tests import it.

import { INCLUSION } from "./inclusions";

/** What a generated novel is like. Every field has a default; the same options make the same text. */
export type NovelOptions = {
  /** About how many Words, Footnotes' included (default 130,000). */
  words?: number;
  /** About how many Words a Chapter has (default 4,000). */
  wordsPerChapter?: number;
  /** Where the random choices start (default 1). */
  seed?: number;
  /** How many Inclusions' characters, each on a line of its own, spread evenly through it (default none). */
  inclusions?: number;
};

/** Random numbers from `seed`, the same ones each time: `random(n)` is a whole number from 0 to n - 1. */
export function seeded(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    // mulberry32
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) % n);
  };
}

const NAMES = ["Anna", "Tomas", "Elin", "Marek", "Ruth", "Jonas", "Ida", "Kasper", "Vera", "Otto"];
const WORDS = (
  "the a an and but or so of to in on at by with from into over under after before about against between " +
  "house road river field window door table letter morning evening night winter summer rain wind light dark " +
  "hand face voice room stair garden village town harbour boat bridge wall roof fire bread coffee cup glass " +
  "walked looked turned waited listened said thought knew kept found carried opened closed left came went " +
  "slowly quietly again already never always almost perhaps still only even just once twice " +
  "old young small long cold warm grey quiet heavy empty bright narrow far near own other last first " +
  "she he they we it her his their its this that these those there here nothing something everything " +
  "was were had could would might should did began seemed felt heard saw made took gave told asked " +
  "don't couldn't wasn't she'd they'd it's"
).split(" ");
const VERBS = ["said", "asked", "whispered", "called", "answered"];

/**
 * A novel of about `words` Words: `= Chapter n` headings, Paragraphs ending at every line ending,
 * a blank line now and then that is a Gap, Footnotes in some Paragraphs (a few with a Footnote
 * of their own inside), and `inclusions` Inclusions' characters.
 */
export function novel(options: NovelOptions = {}): string {
  const { words = 130_000, wordsPerChapter = 4_000, seed = 1, inclusions = 0 } = options;
  const random = seeded(seed);
  let written = 0;
  const pick = <T>(list: readonly T[]) => list[random(list.length)];

  /** A run of `n` Words, the first one capitalised if `capital`. */
  const run = (n: number, capital: boolean): string => {
    const out: string[] = [];
    for (let i = 0; i < n; i++) {
      let w = random(12) === 0 ? pick(NAMES) : pick(WORDS);
      if (i === 0 && capital) w = w[0].toUpperCase() + w.slice(1);
      else if (random(40) === 0) w = `_${w}_`;
      out.push(w);
    }
    written += n;
    return out.join(" ");
  };

  /** A sentence: narration, or speech with a Dialogue tag. */
  const sentence = (): string => {
    if (random(6) > 0) return `${run(5 + random(14), true)}${pick([".", ".", ".", "?", "!"])}`;
    written += 2;
    return `"${run(3 + random(8), true)}," ${pick(NAMES)} ${pick(VERBS)}.`;
  };

  /** A Footnote's text, now and then with a Footnote of its own. */
  const footnote = (depth: number): string => {
    const inner = depth === 0 && random(5) === 0 ? `#footnote[${footnote(depth + 1)}]` : "";
    return `${run(3 + random(10), true)}${inner}.`;
  };

  /** A Paragraph: a few sentences, a Footnote after one of them now and then. */
  const paragraph = (): string => {
    const out: string[] = [];
    for (let n = 1 + random(6); n > 0; n--) {
      let s = sentence();
      if (random(25) === 0) s += `#footnote[${footnote(0)}]`;
      out.push(s);
    }
    return out.join(" ");
  };

  /** Every how many Words an Inclusion's character comes, and how many are still to come. */
  const every = words / (inclusions + 1);
  let included = 0;
  const chapters: string[] = [];
  while (written < words) {
    const lines = [`= Chapter ${chapters.length + 1}`, ""];
    const until = Math.min(words, written + wordsPerChapter);
    while (written < until) {
      if (lines.length > 2 && random(12) === 0) lines.push(""); // a Gap
      if (included < inclusions && written >= every * (included + 1)) {
        lines.push(INCLUSION);
        included++;
      }
      lines.push(paragraph());
    }
    chapters.push(lines.join("\n"));
  }
  return chapters.join("\n\n");
}
