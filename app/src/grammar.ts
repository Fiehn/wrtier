// The Grammar checker's reading of a Work (GLOSSARY.md, ADR 0023): what Harper found in a passage,
// as Marks whose Suggestions edit the real source. Pure: Harper itself is Rust's (grammar.rs),
// asked by grammarmod.ts.
//
// Harper is sent each passage's running read on one line (prose.ts `ReadText.line`), as the
// Dialogue checker reads it: emphasis seen through, `--`, `---` and `...` as their glyphs, each
// Footnote a passage of its own, and headings, Story elements, comments, code, raw, math, labels
// and links left out. Where something was left out between two words, Harper sees a space, and
// nothing Harper finds across that place is marked: a Suggestion there would edit the code.

import type { Mark, MarkLevel, MarkSuggestion } from "./marks";
import { BREAK, type Passage, type ReadEdit } from "./prose";

/** What Harper found in a passage (grammar.rs `Found`): `from`..`to` in the text it was sent. */
export type Found = { from: number; to: number; rule: string; kind: string; message: string; suggestions: Fix[] };
/** Replace what's found with `text`, insert `text` after it, or remove it. */
export type Fix = { kind: "replace" | "insert" | "remove"; text: string };

/** Harper's kinds of finding, as the three kinds of Mark (GLOSSARY.md). */
const MISTAKES = new Set(["Typo", "Spelling", "Repetition", "BoundaryError", "Eggcorn", "Malapropism"]);
const RULE_BREAKS = new Set(["Grammar", "Agreement", "Punctuation", "Capitalization", "WordOrder", "Usage", "Nonstandard", "Formatting"]);

/**
 * A Mistake (red) where the text is surely wrong: a typo, a repeated word, a word mistaken for one
 * that sounds like it. A Rule break (yellow) for grammar and punctuation, which fiction breaks on
 * purpose. A Query (blue) for style and word choice, and anything else.
 */
export function levelOf(kind: string): MarkLevel {
  if (MISTAKES.has(kind)) return "mistake";
  if (RULE_BREAKS.has(kind)) return "rule";
  return "query";
}

/** The edit a Fix makes to the passage as it reads, `a`..`b` being what's found there; null if it changes nothing. */
function readEdit(sent: string, found: Found, a: number, b: number, fix: Fix): ReadEdit | null {
  if (fix.kind === "insert") return fix.text ? { at: b, to: b, insert: fix.text } : null;
  if (fix.kind === "remove") return { at: a, to: b, insert: "" };
  // Only what differs changes, so markup in the unchanged part stays where it is.
  const typed = sent.slice(found.from, found.to);
  const next = fix.text;
  let pre = 0;
  while (pre < typed.length && pre < next.length && typed[pre] === next[pre]) pre++;
  let post = 0;
  while (post < typed.length - pre && post < next.length - pre && typed[typed.length - 1 - post] === next[next.length - 1 - post]) post++;
  if (pre + post === typed.length && pre + post === next.length) return null;
  return { at: a + pre, to: b - post, insert: next.slice(pre, next.length - post) };
}

/** What Harper found in a passage (its running read on one line, `ReadText.line`), as Marks (without their Mod), in the text as typed. */
export function marksFrom(passage: Passage, found: Found[], mod: string): Mark[] {
  const read = passage.read("running");
  const { text: sent, toRead } = read.line();
  const shift = (pos: number) => passage.from + pos;
  const marks: Mark[] = [];
  for (const f of found) {
    if (f.from < 0 || f.from >= f.to || f.to > toRead.length) continue;
    const span = toRead.subarray(f.from, f.to);
    if (span.some((i) => i < 0)) continue; // across something left out
    const a = span[0];
    const b = span[span.length - 1] + 1;
    if (read.text.slice(a, b).includes(BREAK)) continue;
    const suggestions: MarkSuggestion[] = [];
    for (const fix of f.suggestions) {
      const e = readEdit(sent, f, a, b, fix);
      if (!e) continue;
      const { label, edits: [placed] } = read.suggestion([e]);
      // Letters added inside what's found go right after the letter before them, inside any markup around it ("*a*" → "*an*").
      const at = fix.kind === "replace" && e.at === e.to && e.at > a ? read.source(e.at - 1, e.at).to : null;
      const edit = at === null ? { from: shift(placed.from), to: shift(placed.to), insert: placed.insert } : { from: shift(at), to: shift(at), insert: e.insert };
      if (!suggestions.some((x) => x.label === label)) suggestions.push({ label, edits: [edit] });
    }
    const { from, to } = read.source(a, b);
    marks.push({ mod, rule: f.rule, level: levelOf(f.kind), from: shift(from), to: shift(to), why: f.message, suggestions });
  }
  return marks;
}
