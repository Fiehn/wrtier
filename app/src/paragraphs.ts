// Where a Work's Paragraphs end (ADR 0024): at every line ending, or, as in Typst itself, only
// at a blank line. The Work's Preamble says which; the editor, the Mods and the counts all go by
// it, as the Page preview does (the editor's own part is paragraphgap.ts). At every line ending,
// a line ended with Typst's line break (`\`) goes on in the same Paragraph, for verse.

/** Where a Work's Paragraphs end, as its Preamble keeps it (preamble.rs `Paragraphs`). */
export type Paragraphs = "line" | "blank";

/** Does a line ending right after `text` (a line, or the text up to the line ending) go on in the same Paragraph? Only after Typst's line break. */
export const continues = (text: string) => /(^|[^\\])\\[ \t]*$/.test(text);

/** At every line ending: does the line ending at `at` in `source` end a Paragraph? It does unless its line goes on. */
export function endsParagraph(source: string, at: number): boolean {
  const lineStart = source.lastIndexOf("\n", at - 1) + 1;
  return !continues(source.slice(lineStart, at));
}

/**
 * The Paragraphs of a Work's text, without the blank lines and spaces around them. A blank line
 * always ends one; with `atLine`, so does every line ending, except one after `\`.
 */
export function paragraphsOf(source: string, atLine = false): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  const breaks = atLine ? /\n\s*/g : /\n[ \t]*\n\s*/g;
  let at = 0;
  for (let m = breaks.exec(source); m; m = breaks.exec(source)) {
    if (atLine && !m[0].slice(1).includes("\n") && !endsParagraph(source, m.index)) continue;
    if (m.index > at) out.push({ start: at, end: m.index });
    at = m.index + m[0].length;
  }
  if (at < source.length) out.push({ start: at, end: source.length });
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
