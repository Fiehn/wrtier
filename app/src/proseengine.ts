// Prose stats' engine (prosestats.ts), with what it has been told about the words: each passage's
// word types and each word's Word family (Harper's, English only), and each language's common
// words. It runs in a worker (prose.worker.ts), so working out a novel's stats never holds up the
// typing; if the worker can't start, prosemod.ts runs one on the page instead. Either way it asks
// for what it doesn't know through `ask` (prosemod.ts asks Rust), and keeps it for the rest of
// the run: a Work read again, or a paragraph typed in, asks only about what's new.
//
// It holds the latest version of a Work it read whole and the latest stretch (a Chapter, a
// selection), so the page sends a text only once per version (`Request`); a new version is read
// taking over the passages of the one before.
//
// Pure: no DOM and no Tauri, so it runs in a worker and in the tests.

import type { Reader } from "./inclusions";
import { namesOf, read as readText, statsOf, type Names, type StatsText, type Stats, type TagWord } from "./prosestats";

/**
 * What the stats are asked for: one version of a Work (for its names), the stretch they're of
 * (null: the whole Work), and the Work's settings. A text is sent only if the engine doesn't hold
 * it yet: the Work's reader text once per version (`ReaderProse.version`), the stretch's once per
 * version and range.
 */
export type Request = {
  version: number;
  /** The Work's reader text, if the engine doesn't hold this version. */
  whole?: Reader;
  /** The stretch, in editor positions, with its reader text if the engine doesn't hold it. */
  scope: { from: number; to: number; reader?: Reader } | null;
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
  /** The latest version of a Work read whole, and the latest stretch read. */
  private whole: { version: number; reading: StatsText } | null = null;
  private scope: { version: number; from: number; to: number; reading: StatsText } | null = null;
  private names: { reading: StatsText; english: boolean; names: Names } | null = null;

  /** `read`: how a text is read, taking over the passages of a reading before (prosestats.ts's; a test's may watch it). */
  constructor(private readonly read: (reader: Reader, previous?: StatsText) => StatsText = readText) {}

  /** Forgets the common words (a Dictionary was downloaded, updated or removed). */
  forgetCommon() {
    this.commons.clear();
  }

  /** The Work's reading in the version asked about: the one held, or its text, sent, read. */
  private wholeOf(req: Request): StatsText {
    if (this.whole?.version === req.version) return this.whole.reading;
    if (!req.whole) throw new Error(`The Prose stats were asked about a version of a Work they don't hold (${req.version}), without its text.`);
    // The passages the latest reading has are taken over, not read again.
    this.whole = { version: req.version, reading: this.read(req.whole, this.whole?.reading) };
    return this.whole.reading;
  }

  /** The stretch's reading: the one held, or its text, sent, read with the passages of the Work's. */
  private scopeOf(req: Request, whole: StatsText): StatsText {
    const s = req.scope!;
    const held = this.scope;
    if (held && held.version === req.version && held.from === s.from && held.to === s.to) return held.reading;
    if (!s.reader) throw new Error(`The Prose stats were asked about a stretch they don't hold (${s.from}–${s.to} of ${req.version}), without its text.`);
    this.scope = { version: req.version, from: s.from, to: s.to, reading: this.read(s.reader, whole) };
    return this.scope.reading;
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
    const whole = this.wholeOf(req);
    const reading = req.scope ? this.scopeOf(req, whole) : whole;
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

/** What the page sends the engine: a request (`id`: its run), an answer to what it asked, or that the common words are forgotten. */
export type ToEngine =
  | { kind: "stats"; id: number; request: Request }
  | { kind: "answer"; id: number; answer: Answer }
  | { kind: "forgetCommon" };

/** What the engine sends back: what it needs for run `run`, the stats of run `id`, or why there are none. */
export type FromEngine =
  | { kind: "need"; id: number; run: number; need: Need }
  | { kind: "stats"; id: number; stats: Stats }
  | { kind: "error"; id: number; error: string };

/**
 * An engine behind messages: the worker's side (prose.worker.ts), and the page's when the worker
 * can't start, so both hold what they were sent the same way. `post` sends a message back, with
 * the buffers to move rather than copy. Returns what takes the page's messages, in the order sent.
 */
export function serve(post: (m: FromEngine, transfer?: Transferable[]) => void, engine = new ProseEngine()): (m: ToEngine) => void {
  const waiting = new Map<number, (answer: Answer) => void>();
  let asked = 0;
  return (m) => {
    if (m.kind === "answer") {
      waiting.get(m.id)?.(m.answer);
      waiting.delete(m.id);
    } else if (m.kind === "forgetCommon") {
      engine.forgetCommon();
    } else if (m.kind === "stats") {
      const ask = (need: Need) =>
        new Promise<Answer>((resolve) => {
          const id = ++asked;
          waiting.set(id, resolve);
          post({ kind: "need", id, run: m.id, need });
        });
      engine.stats(m.request, ask).then(
        (stats) => {
          const p = stats.positions;
          post({ kind: "stats", id: m.id, stats }, [p.from.buffer, p.to.buffer, p.inc.buffer]);
        },
        (error) => post({ kind: "error", id: m.id, error: String(error) }),
      );
    }
  };
}
