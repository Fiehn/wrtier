// Prose stats' engine (prosestats.ts), with what it has been told about the words: each passage's
// word types and each word's Word family (Harper's, English only), and each language's common
// words. It runs in a worker (prose.worker.ts), so working out a novel's stats never holds up the
// typing; if the worker can't start, prosemod.ts runs one on the page instead. Either way it asks
// for what it doesn't know through `ask` (prosemod.ts asks Rust), and keeps it for the rest of
// the run: a Work read again, or a paragraph typed in, asks only about what's new.
//
// Pure: no DOM and no Tauri, so it runs in a worker and in the tests.

import type { Reader } from "./inclusions";
import { namesOf, read, statsOf, type Names, type StatsText, type Stats, type TagWord } from "./prosestats";

/** What the stats are asked for: the whole Work (for its names), the stretch they're of (null: the whole Work), and the Work's settings. */
export type Request = {
  whole: Reader;
  scope: Reader | null;
  language: string;
  hidden: string[];
  window: number;
  showCommon: boolean;
  /** Only the Echoes are wanted (the Marks). */
  echoesOnly?: boolean;
};

/** What isn't known yet: these words' families and these passages' word types (English), or the common words of a language. */
export type Need = { words: string[]; passages: string[]; common: string | null };

/** The answer, in the same order; `common` null if the language has no list. */
export type Answer = { families: string[]; tags: TagWord[][]; common?: string[] | null };

export type Ask = (need: Need) => Promise<Answer>;

/** Is the Work in English, of any region (or in Typst's default, which is)? (dialoguemod.ts, which a worker doesn't load) */
export const isEnglishLanguage = (language: string) => ["", "en"].includes(language.trim().split("-")[0].toLowerCase());

/** How many passages' types are kept before only those of the Work being read are. */
const KEEP = 20000;

export class ProseEngine {
  private tags = new Map<string, TagWord[]>();
  private families = new Map<string, string>();
  private commons = new Map<string, Set<string> | null>();
  /** The last few texts read, and the names of the last Work read whole. */
  private readings: { reader: Reader; reading: StatsText }[] = [];
  private names: { reading: StatsText; english: boolean; names: Names } | null = null;

  /** Forgets the common words (a Dictionary was downloaded, updated or removed). */
  forgetCommon() {
    this.commons.clear();
  }

  /** A text read, or the same reading as last time if it hasn't changed. */
  private statsTextOf(reader: Reader): StatsText {
    const same = this.readings.find((r) => r.reader.text === reader.text && r.reader.paragraphs === reader.paragraphs
      && JSON.stringify(r.reader.pieces) === JSON.stringify(reader.pieces));
    if (same) return same.reading;
    // The passages the last reading has are taken over, not read again.
    const reading = read(reader, this.readings[this.readings.length - 1]?.reading);
    this.readings = [...this.readings.slice(-3), { reader, reading }];
    return reading;
  }

  private namesOf(whole: StatsText, english: boolean): Names {
    if (this.names?.reading !== whole || this.names.english !== english) this.names = { reading: whole, english, names: namesOf(whole, english) };
    return this.names.names;
  }

  /** What `reading` needs that isn't known, in `language`. */
  private need(reading: StatsText, language: string): Need {
    if (!isEnglishLanguage(language)) return { words: [], passages: [], common: this.commons.has(language) ? null : language };
    return {
      words: [...new Set(reading.tokens.map((t) => t.key))].filter((w) => !this.families.has(w)),
      passages: [...new Set(reading.passages)].filter((t) => !this.tags.has(t)),
      common: null,
    };
  }

  async stats(req: Request, ask: Ask): Promise<Stats> {
    const english = isEnglishLanguage(req.language);
    const whole = this.statsTextOf(req.whole);
    const reading = req.scope ? this.statsTextOf(req.scope) : whole;
    const need = this.need(reading, req.language);
    if (need.words.length || need.passages.length || need.common !== null) {
      const answer = await ask(need);
      need.words.forEach((w, i) => this.families.set(w, answer.families[i] ?? w));
      need.passages.forEach((t, i) => this.tags.set(t, answer.tags[i] ?? []));
      if (need.common !== null) this.commons.set(need.common, answer.common ? new Set(answer.common.map((w) => w.toLowerCase())) : null);
    }
    if (this.tags.size > KEEP) {
      const keep = new Set([...whole.passages, ...reading.passages]);
      for (const t of [...this.tags.keys()]) if (!keep.has(t)) this.tags.delete(t);
    }
    return statsOf(reading, {
      english,
      families: this.families,
      tags: (t) => this.tags.get(t),
      commonList: english ? null : this.commons.get(req.language) ?? null,
      names: this.namesOf(whole, english),
      hidden: new Set(req.hidden),
      window: req.window,
      showCommon: req.showCommon,
      echoesOnly: req.echoesOnly,
    });
  }
}
