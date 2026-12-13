// The word count Mod: a line under the editor with the Work's words, sentences and characters,
// and the selection's while text is selected. It catches up after a short pause, so
// a novel isn't counted again on every key. Included text (ADR 0015) counts as if it were
// written there, and the line says how many of the words are included. Footnotes' words count
// too; the line's tooltip says how many there are.
//
// The Work is read once (prose.ts), as a reader sees it (`readerOf`: Inclusions written out), and
// a selection is counted in that reading: the Words, sentences and characters starting in it, so
// a selection starting inside some markup or a Footnote counts as that stretch reads in place.

import { countsLine, wordsPerSentence } from "./counts";
import { readerAt, type Reader } from "./inclusions";
import { readProse, type Counts, type Prose } from "./prose";

/** A Work's counts, from one reading of its reader text. */
export class CountedWork {
  private readonly prose: Prose;
  /** All of it. */
  readonly all: Counts;
  /** Words in its Inclusions (and the Annotations other Works made on them). */
  readonly included: number;

  constructor(private readonly reader: Reader) {
    this.prose = readProse(reader.text, reader.atLine ? "line" : "blank");
    this.all = this.prose.counts();
    this.included = reader.pieces
      .filter((p) => p.inclusion && !p.mine)
      .reduce((n, p) => n + this.prose.counts(p.from, p.to).words, 0);
  }

  /** What's selected at `from`..`to` in the editor; null if nothing is. */
  selected(from: number, to: number): Counts | null {
    if (from === to) return null;
    return this.prose.counts(readerAt(this.reader, from), readerAt(this.reader, to));
  }
}

export type CountHooks = {
  /** The Work's text as a reader sees it now (null if it isn't open). */
  readerOf(id: string): Reader | null;
  /** Where its selection is in the editor (null if it isn't open). */
  selectionOf(id: string): { from: number; to: number } | null;
};

const SETTLE_MS = 300;

export class CountLine {
  /** The Work counted (in front, with the Mod in use here), or null: hidden. */
  private work: string | null = null;
  private counted: CountedWork | null = null;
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
    const reader = this.work ? this.hooks.readerOf(this.work) : null;
    this.counted = reader === null ? null : new CountedWork(reader);
    this.draw();
  }

  private draw() {
    const counted = this.counted;
    if (!this.work || !counted) {
      this.el.textContent = "";
      return;
    }
    const { all, included } = counted;
    const selection = this.hooks.selectionOf(this.work);
    const selected = selection ? counted.selected(selection.from, selection.to) : null;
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
