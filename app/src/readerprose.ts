// The Work as a reader sees it (GLOSSARY.md: Inclusion, Annotation), for the count line and the
// Prose stats: the editor's own reading (`proseOf`, paragraphview.ts) plus one reading of each
// Inclusion, in its place. An Inclusion's reading covers its text written with this Work's
// Paragraph setting and the Annotations printed on it, as the Footnotes they print as
// (`printedInclusion`). It is kept by that text, so an included Work that hasn't changed is never
// read again, in any later version of this Work.
//
// Everything is in editor positions: an Inclusion stands at its character, and counts whole when
// that character is in a range. One that's missing, or not yet known, counts nothing. Nothing is
// counted from a spliced string: `reader()` builds one, on first request, only for the Prose
// stats worker.
//
// Like `proseOf`, it's one per version of the Work (its text, its Inclusions shown and its
// Paragraph setting), made only when someone asks, and freed with the editor.

import { StateField, type EditorState, type Extension, type Text } from "@codemirror/state";
import { inclusionsOf, printedInclusion, readerOfText, type Reader } from "./inclusions";
import { atEveryLine, proseLater } from "./paragraphview";
import { readProse, type Counts, type Paragraphs, type Prose } from "./prose";
import type { InclusionView } from "./bindings/InclusionView";
import type { NoteShown } from "./bindings/NoteShown";

/** One Inclusion as the Work including it reads it (`ReaderProse.of`). Positions are in `text`. */
export interface IncludedProse {
  /** Its text written with the including Work's Paragraph setting, then the Annotations printed on it, as Footnotes. */
  readonly text: string;
  /** Where its own text ends in `text`: the Annotations come after. */
  readonly end: number;
  /** `text` as it reads: `prose.counts()` is the whole Inclusion's counts, its Annotations' included. */
  readonly prose: Prose;
  /** Its Words that are included: all but those of the Annotations the including Work made. */
  readonly included: number;
}

/** A Work as a reader sees it, with each Inclusion's text in its place. Positions are the editor's. */
export interface ReaderProse {
  /** What's in `from`..`to`: what starts there of the Work's own text, and every Inclusion whose character is there, whole. */
  counts(from?: number, to?: number): Counts;
  /** The Words that come from Inclusions, not counting the Annotations the Work made on them. */
  readonly included: number;
  /** The Inclusion whose character is at `inclusionAt`, as read here; null if none is shown there. Kept, the very same, while its text is. */
  of(inclusionAt: number): IncludedProse | null;
  /** The reader text, each Inclusion written out in its place: built on first request, for the Prose stats worker. */
  reader(): Reader;
  /** Which version this is, of any Work's: the Prose stats are sent `reader()` once per version. */
  readonly version: number;
}

const COUNTS = ["words", "sentences", "characters", "charactersNoSpaces", "footnoteWords"] as const;

/** One Inclusion's reading. `sig`: what, besides its text, makes it read as it does. */
class Included implements IncludedProse {
  readonly text: string;
  readonly end: number;
  readonly prose: Prose;
  private readonly mine: { from: number; to: number }[];
  private words: number | null = null;

  constructor(readonly sig: string, v: InclusionView, atLine: boolean) {
    const printed = printedInclusion(v, atLine);
    this.text = printed.text;
    this.end = printed.end;
    this.mine = printed.notes.filter((n) => n.mine);
    this.prose = readProse(printed.text, (atLine ? "line" : "blank") satisfies Paragraphs);
  }

  get included(): number {
    if (this.words === null) {
      this.words = this.prose.counts().words;
      for (const n of this.mine) this.words -= this.prose.counts(n.from, n.to).words;
    }
    return this.words;
  }
}

/** What makes an Inclusion read as it does, besides its text: the Paragraph settings, and the Annotations printed on it. */
function sigOf(v: InclusionView, atLine: boolean): string {
  const notes: [boolean, string][] = [];
  const walk = (list: NoteShown[]) => {
    for (const n of list) {
      notes.push([n.mine, n.body]);
      walk(n.notes);
    }
  };
  walk(v.annotations);
  return JSON.stringify([atLine, v.paragraphs, notes]);
}

/** Inclusions' readings by their text (as Rust gave it), a few for one text if they're read differently. */
type Readings = Map<string, Included[]>;

const find = (readings: Readings | null, v: InclusionView, sig: string) => readings?.get(v.text)?.find((r) => r.sig === sig);

/** The versions made so far, of every Work: each has its own number. */
let versions = 0;

/** One version of a Work as a reader sees it, made when first asked. */
class WorkAsRead implements ReaderProse {
  readonly version = ++versions;
  /** The Inclusions shown, by character, each with its reading; once asked for. */
  private list: { at: number; reading: Included }[] | null = null;
  /** The readings this one's Inclusions use, once asked for; until then, the latest of the versions before. */
  private readings: Readings | null = null;
  private before: Readings | null;
  private total: Counts | null = null;
  private words: number | null = null;
  private spliced: Reader | null = null;

  constructor(
    private readonly own: () => Prose,
    private readonly doc: Text,
    readonly views: readonly InclusionView[],
    readonly atLine: boolean,
    previous: WorkAsRead | null,
  ) {
    this.before = previous ? previous.latest() : null;
  }

  /** The readings to take over: this one's, or the latest before it. */
  private latest(): Readings | null {
    return this.readings ?? this.before;
  }

  private shown(): { at: number; reading: Included }[] {
    if (this.list) return this.list;
    // Only what this version uses is kept, so what's kept never outgrows the Work.
    const readings: Readings = new Map();
    const list: { at: number; reading: Included }[] = [];
    for (const v of this.views) {
      if (v.missing) continue;
      const sig = sigOf(v, this.atLine);
      let reading = find(readings, v, sig);
      if (!reading) {
        reading = find(this.before, v, sig) ?? new Included(sig, v, this.atLine);
        readings.set(v.text, [...(readings.get(v.text) ?? []), reading]);
      }
      list.push({ at: v.at, reading });
    }
    this.readings = readings;
    this.before = null;
    return (this.list = list);
  }

  counts(from?: number, to?: number): Counts {
    const whole = from === undefined && to === undefined;
    if (whole && this.total) return this.total;
    const out = { ...this.own().counts(from, to) };
    const a = from ?? -Infinity;
    const b = to ?? Infinity;
    for (const { at, reading } of this.shown()) {
      if (at < a || at >= b) continue;
      const counts = reading.prose.counts();
      for (const k of COUNTS) out[k] += counts[k];
    }
    if (whole) this.total = out;
    return out;
  }

  get included(): number {
    return (this.words ??= this.shown().reduce((n, s) => n + s.reading.included, 0));
  }

  of(inclusionAt: number): IncludedProse | null {
    return this.shown().find((s) => s.at === inclusionAt)?.reading ?? null;
  }

  reader(): Reader {
    return (this.spliced ??= readerOfText(this.doc, this.views, this.atLine));
  }
}

const readerField = StateField.define<WorkAsRead>({
  create: (state) => new WorkAsRead(proseLater(state), state.doc, inclusionsOf(state), atEveryLine(state), null),
  update(value, tr) {
    const views = inclusionsOf(tr.state);
    const atLine = atEveryLine(tr.state);
    if (!tr.docChanged && views === value.views && atLine === value.atLine) return value;
    return new WorkAsRead(proseLater(tr.state), tr.state.doc, views, atLine, value);
  },
});

/** For a Work's editor, with `paragraphs()` and `inclusions()`: the Work as a reader sees it (`readerProseOf`). */
export function readerProse(): Extension {
  return readerField;
}

/** The Work in this editor as a reader sees it: the same for everyone asking in one version of it. Needs `readerProse()`. */
export const readerProseOf = (state: EditorState): ReaderProse => state.field(readerField);
