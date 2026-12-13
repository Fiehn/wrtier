// The rules for writing a Paragraph setting (ADR 0024): Paragraphs end at every line ending, or,
// as in Typst itself, only at a blank line, as the Work's Preamble says. What's here is how text
// is written under each: whether a line goes on after Typst's line break (`\`), converting text
// between the two settings, and the line ending a new Paragraph is written with. Where the
// Paragraphs and Gaps of a Work's text are, as it reads, is prose.ts's; the editor's part is
// paragraphview.ts.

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
