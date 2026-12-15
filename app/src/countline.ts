// The word count Mod: a line under the editor with the Work's words, sentences and characters,
// and the selection's while text is selected. It catches up after a short pause, so
// a novel isn't counted again on every key. Included text (ADR 0015) counts as if it were
// written there, and the line says how many of the words are included. Footnotes' words count
// too; the line's tooltip says how many there are.
//
// It counts the Work as a reader sees it (`readerProseOf`, readerprose.ts): the editor's reading
// of its own text plus each Inclusion's reading, kept while that Inclusion's text is the same. A
// selection counts the Words, sentences and characters starting in it, so one starting inside some
// markup or a Footnote counts as that stretch reads in place, and an Inclusion whole when its
// character is selected.

import { countsLine, wordsPerSentence } from "./counts";
import type { ReaderProse } from "./readerprose";

export type CountHooks = {
  /** The Work as a reader sees it now (null if it isn't open). */
  readerProseOf(id: string): ReaderProse | null;
  /** Where its selection is in the editor (null if it isn't open). */
  selectionOf(id: string): { from: number; to: number } | null;
};

const SETTLE_MS = 300;

export class CountLine {
  /** The Work counted (in front, with the Mod in use here), or null: hidden. */
  private work: string | null = null;
  private counted: ReaderProse | null = null;
  private timer: number | undefined;
  private selectionTimer: number | undefined;

  constructor(private readonly el: HTMLElement, private readonly hooks: CountHooks) {}

  show(work: string | null) {
    this.work = work;
    this.el.hidden = work === null;
    this.recount();
  }

  /** A Work's text changed. */
  edited(id: string) {
    if (id !== this.work) return;
    clearTimeout(this.timer);
    this.timer = window.setTimeout(() => this.recount(), SETTLE_MS);
  }

  /** The cursor or selection moved. */
  selected(id: string) {
    if (id !== this.work) return;
    clearTimeout(this.selectionTimer);
    this.selectionTimer = window.setTimeout(() => this.draw(), 100);
  }

  private recount() {
    clearTimeout(this.timer);
    this.counted = this.work ? this.hooks.readerProseOf(this.work) : null;
    this.draw();
  }

  private draw() {
    const counted = this.counted;
    if (!this.work || !counted) {
      this.el.textContent = "";
      return;
    }
    const all = counted.counts();
    const included = counted.included;
    const selection = this.hooks.selectionOf(this.work);
    const selected = selection && selection.from !== selection.to ? counted.counts(selection.from, selection.to) : null;
    this.el.textContent = countsLine(all, selected, selected ? 0 : included);
    const without = (selected ?? all).charactersNoSpaces.toLocaleString();
    const includedNote = included > 0 ? " Included text counts as if it were written here." : "";
    const parts = [
      included > 0 ? `${included.toLocaleString()} included` : "",
      all.footnoteWords > 0 ? `${all.footnoteWords.toLocaleString()} in footnotes` : "",
    ].filter(Boolean);
    const words = parts.length && !selected ? `Words: ${parts.join(" · ")}. ` : "";
    const average = wordsPerSentence(selected ?? all);
    const sentences = average ? `Sentences: ${average} words long on average; headings aren't sentences. ` : "";
    this.el.title = `${words}${sentences}Characters with spaces; ${without} without. Markup, maths, code, links, comments and line breaks aren't counted.${includedNote}`;
  }
}
