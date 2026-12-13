// Where a Work's Paragraphs end (ADR 0024): at every line ending, or, as in Typst itself, only
// at a blank line. The Work's Preamble says which; the editor, the Mods and the counts all go by
// it, as the Page preview does (the editor's own part is paragraphview.ts). At every line ending,
// a line ended with Typst's line break (`\`) goes on in the same Paragraph, for verse.

/** Where a Work's Paragraphs end, as its Preamble keeps it (preamble.rs `Paragraphs`). */
export type Paragraphs = "line" | "blank";

/** Does a line ending right after `text` (a line, or the text up to the line ending) go on in the same Paragraph? Only after Typst's line break. */
export const continues = (text: string) => /(^|[^\\])\\[ \t]*$/.test(text);

/** At every line ending: does the line ending at `at` in `source` end a Paragraph? It does unless its line goes on. */
export function endsParagraph(source: string, at: number): boolean {
  // As `continues`, looking back from the line ending without copying the line.
  let i = at - 1;
  while (i >= 0 && (source[i] === " " || source[i] === "\t")) i--;
  return !(source[i] === "\\" && source[i - 1] !== "\\");
}

/** A Paragraph's place in the text; `gapBefore`: a Gap comes right before it. */
export type ParagraphRange = { start: number; end: number; gapBefore?: boolean };

/**
 * The Paragraphs of a Work's text, without the blank lines and spaces around them. A blank line
 * always ends one; with `atLine`, so does every line ending, except one after `\`, and a blank
 * line between two of prose is a Gap (`gapsOf`), which with `withGaps` the Paragraph after it
 * says (it costs a second look through the text, so only what needs it asks).
 */
export function paragraphsOf(source: string, atLine = false, withGaps = false): ParagraphRange[] {
  const out: ParagraphRange[] = [];
  const gaps = atLine && withGaps ? new Set(gapsOf(source).map((g) => g.at)) : new Set<number>();
  const breaks = atLine ? /\n\s*/g : /\n[ \t]*\n\s*/g;
  let at = 0;
  let gapBefore = false;
  for (let m = breaks.exec(source); m; m = breaks.exec(source)) {
    if (atLine && !m[0].slice(1).includes("\n") && !endsParagraph(source, m.index)) continue;
    if (m.index > at) out.push(gapBefore ? { start: at, end: m.index, gapBefore } : { start: at, end: m.index });
    at = m.index + m[0].length;
    gapBefore = gaps.has(m.index);
  }
  if (at < source.length) out.push(gapBefore ? { start: at, end: source.length, gapBefore } : { start: at, end: source.length });
  return out;
}

/**
 * Is `line` a line of prose, which a Gap can stand next to (paragraphs.rs `is_prose`)? Not a
 * heading, code or a Story element (`#…`), a comment, a list item, maths, raw text, an
 * Inclusion, or the end of a bracket.
 */
export function isProse(line: string): boolean {
  const t = line.trimStart();
  return t !== "" && !/^[#=$`)\]}￼]/.test(t) && !t.startsWith("//") && !t.startsWith("/*")
    && !/^[-+/] /.test(t) && !/^[-+]\s*$/.test(t);
}

/**
 * Where the Gaps are in the text of a Work whose Paragraphs end at every line ending
 * (paragraphs.rs `gaps`): blank lines between two lines of prose, outside any brackets (a Story
 * element's or Footnote's text). `at` is the Gap's first line ending, `end` where the Paragraph
 * after it starts.
 */
export function gapsOf(source: string): { at: number; end: number }[] {
  const out: { at: number; end: number }[] = [];
  let depth = 0;
  let scanned = 0;
  for (const m of source.matchAll(/\n(?:[ \t]*\n)+[ \t]*/g)) {
    for (let i = scanned; i < m.index; i++) {
      const c = source[i];
      if (c === "\\") i++;
      else if (c === "[") depth++;
      else if (c === "]" && depth > 0) depth--;
    }
    scanned = m.index;
    if (depth > 0) continue;
    const end = m.index + m[0].length;
    const before = source.slice(source.lastIndexOf("\n", m.index - 1) + 1, m.index);
    const afterEnd = source.indexOf("\n", end);
    const after = source.slice(end, afterEnd === -1 ? source.length : afterEnd);
    if (isProse(before) && !continues(before) && isProse(after)) out.push({ at: m.index, end });
  }
  return out;
}

/**
 * Text whose Paragraphs end one way (`fromLine`: at every line ending), written so they end the
 * other way (`toLine`), with the same Paragraphs: an Inclusion's text read in a Work whose
 * setting differs from the included Work's. A line that goes on (`\`) goes on either way.
 */
export function asParagraphs(text: string, fromLine: boolean, toLine: boolean): string {
  if (fromLine === toLine) return text;
  return text.replace(/\n[ \t\n]*/g, (run, at: number) => {
    if (run.slice(1).includes("\n")) return toLine ? "\n" : run; // a blank line ends one either way
    if (!endsParagraph(text, at)) return run;
    return fromLine ? "\n\n" : " "; // it ended one, so it still does; or it only broke the line
  });
}

/** The line ending that ends a Paragraph, as an edit should write it (a new speaker's Paragraph, say). */
export const paragraphBreak = (atLine: boolean) => (atLine ? "\n" : "\n\n");
