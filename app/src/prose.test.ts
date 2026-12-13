// The rules for a Work's text as it reads, tested once, at the module's interface: Typst text and
// a Paragraph setting in; passages, Gaps, Words, where a capital is expected, sentences and
// counts out.

import { describe, expect, it } from "vitest";
import { BREAK, readProse, type Counts, type Prose } from "./prose";
import type { Paragraphs } from "./paragraphs";

/** A read text as the table writes it: `⌧` where nothing is read. */
const shown = (text: string) => text.split(BREAK).join("⌧");

/**
 * A Prose as the table writes it. Each passage: its kind, `gap` if a Gap comes before it, its
 * source text, and `→ n` for the passage that is its `next`. The Words, in reading order: `^` where
 * a capital is expected, and `[a]`, `[b]`… where a stretch starts or goes on (Words with the same
 * letter are in one stretch). The sentences, in reading order, as their source text. Each
 * passage's text as it reads, all of it and running (headings and Story elements skipped).
 */
function written(text: string, paragraphs: Paragraphs) {
  const prose: Prose = readProse(text, paragraphs);
  const passages = prose.passages();
  const names = new Map<number, string>();
  let stretch: number | null = null;
  const words: string[] = [];
  for (const w of prose.words()) {
    if (w.stretch !== stretch) {
      if (!names.has(w.stretch)) names.set(w.stretch, String.fromCharCode(97 + names.size));
      words.push(`[${names.get(w.stretch)}]`);
    }
    stretch = w.stretch;
    words.push((w.capitalExpected ? "^" : "") + w.text);
  }
  return {
    passages: passages.map((p) => {
      const next = p.next ? ` → ${passages.indexOf(p.next)}` : "";
      return `${p.kind}${p.gapBefore ? " gap" : ""} ${JSON.stringify(text.slice(p.from, p.to))}${next}`;
    }),
    words: words.join(" "),
    sentences: prose.sentences().map((s) => text.slice(s.from, s.to)),
    counts: prose.counts(),
    read: passages.map((p) => shown(p.read("all").text)),
    running: passages.map((p) => shown(p.read("running").text)),
  };
}

type Expected = { passages: string[]; words: string; sentences: string[]; counts?: Counts; read?: string[]; running?: string[] };
/** A row: the text, and what it reads as with Paragraphs ending at a blank line and at every line ending (`both`: the same). */
type Row = { text: string; blank?: Expected; line?: Expected; both?: Expected };

const TABLE: Record<string, Row> = {
  "Paragraphs end at a blank line, or at every line ending; so does a sentence, finished or not": {
    text: "One line\nand more.\n\n\n  Two",
    blank: {
      passages: ['paragraph "One line\\nand more." → 1', 'paragraph "Two"'],
      words: "[a] ^One line and more ^Two",
      sentences: ["One line\nand more.", "Two"],
    },
    line: {
      passages: ['paragraph "One line" → 1', 'paragraph "and more."', 'paragraph gap "Two"'],
      words: "[a] ^One line ^and more [b] ^Two",
      sentences: ["One line", "and more.", "Two"],
    },
  },
  "A line ended with `\\` goes on in the same Paragraph": {
    text: "Roses are red,\\\nviolets blue.\nProse.",
    blank: {
      passages: ['paragraph "Roses are red,\\\\\\nviolets blue.\\nProse."'],
      words: "[a] ^Roses are red violets blue ^Prose",
      sentences: ["Roses are red,\\\nviolets blue.", "Prose."],
    },
    line: {
      passages: ['paragraph "Roses are red,\\\\\\nviolets blue." → 1', 'paragraph "Prose."'],
      words: "[a] ^Roses are red violets blue ^Prose",
      sentences: ["Roses are red,\\\nviolets blue.", "Prose."],
    },
  },
  "A heading is a passage of its own, whichever way Paragraphs end; it has Words but no sentences": {
    text: "= Chapter Won\nIt fell.\n\nMore.\n\n= Two",
    blank: {
      passages: ['heading "= Chapter Won" → 1', 'paragraph "It fell." → 2', 'paragraph "More." → 3', 'heading "= Two"'],
      words: "[a] ^Chapter Won [b] ^It fell ^More [c] ^Two",
      sentences: ["It fell.", "More."],
      // "Chapter Won" (11), "It fell." (8), "More." (5), "Two" (3)
      counts: { words: 6, sentences: 2, characters: 27, charactersNoSpaces: 25, footnoteWords: 0 },
      // Running, a heading is skipped whole; its Words are still Words.
      read: ["Chapter Won", "It fell.", "More.", "Two"],
      running: ["⌧", "It fell.", "More.", "⌧"],
    },
    line: {
      passages: ['heading "= Chapter Won" → 1', 'paragraph "It fell."', 'paragraph gap "More." → 3', 'heading "= Two"'],
      words: "[a] ^Chapter Won [b] ^It fell [c] ^More [d] ^Two",
      sentences: ["It fell.", "More."],
    },
  },
  "Maths, raw text, labels, links and comments have no Words, and are no edge": {
    text: "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment\nhere.",
    blank: {
      passages: ['paragraph "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment\\nhere."'],
      words: "[a] ^The sum is at see and here",
      sentences: ["The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment\nhere."],
      // "The sum  is  at  see  and  " (27, 11 spaces) and "here." (5)
      counts: { words: 7, sentences: 1, characters: 32, charactersNoSpaces: 21, footnoteWords: 0 },
    },
    line: {
      passages: ['paragraph "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment" → 1', 'paragraph "here."'],
      words: "[a] ^The sum is at see and ^here",
      sentences: ["The sum $x + y$ is `raw code` at <lab> see https://example.com and", "here."],
    },
  },
  "A Story element's text is read, without its code, with or without arguments; its edges are edges": {
    text: "Before #scene-break() after.\n\n#epigraph(from: \"Anan\")[Teh rain fell.]\n\nabc#letter[def]ghi",
    both: {
      passages: ['paragraph "Before #scene-break() after." → 1', 'paragraph "#epigraph(from: \\"Anan\\")[Teh rain fell.]" → 2', 'paragraph "abc#letter[def]ghi"'],
      words: "[a] ^Before [b] ^after [c] ^Teh rain fell [d] ^abc [e] ^def [f] ^ghi",
      sentences: ["Before #scene-break() after.", "Teh rain fell.", "abc#letter[def]ghi"],
      // "Before  after." (14), "Teh rain fell." (14), "abcdefghi" (9): the arguments aren't read.
      counts: { words: 8, sentences: 3, characters: 37, charactersNoSpaces: 33, footnoteWords: 0 },
      // Running, a Story element is skipped whole, its text too; its Words are still Words.
      read: ["Before ⌧ after.", "⌧Teh rain fell.⌧", "abc⌧def⌧ghi"],
      running: ["Before ⌧ after.", "⌧", "abc⌧ghi"],
    },
  },
  "A Footnote's text is a passage of its own, after its Paragraph's, nested ones too": {
    text: "One#footnote[two #footnote[three]] four.\n\nFive.",
    blank: {
      passages: ['paragraph "One#footnote[two #footnote[three]] four." → 3', 'note "two #footnote[three]"', 'note "three"', 'paragraph "Five."'],
      words: "[a] ^One [b] four [c] ^two [d] ^three [b] ^Five",
      sentences: ["One#footnote[two #footnote[three]] four.", "two", "three", "Five."],
      // "One four." (9), "two " (4), "three" (5), "Five." (5)
      counts: { words: 5, sentences: 4, characters: 23, charactersNoSpaces: 21, footnoteWords: 2 },
    },
    line: {
      passages: ['paragraph "One#footnote[two #footnote[three]] four."', 'note "two #footnote[three]"', 'note "three"', 'paragraph gap "Five."'],
      words: "[a] ^One [b] four [c] ^two [d] ^three [e] ^Five",
      sentences: ["One#footnote[two #footnote[three]] four.", "two", "three", "Five."],
    },
  },
  "The sentence around a Footnote reads as if it weren't there, but no Word runs across it": {
    text: '"Wait,"#footnote[A Danish idiom.] she said. A wrod#footnote[note]s here.',
    both: {
      passages: ['paragraph "\\"Wait,\\"#footnote[A Danish idiom.] she said. A wrod#footnote[note]s here."', 'note "A Danish idiom."', 'note "note"'],
      words: "[a] ^Wait [b] she said ^A wrod [c] s here [d] ^A Danish idiom [e] ^note",
      sentences: ['"Wait,"#footnote[A Danish idiom.] she said.', "A wrod#footnote[note]s here.", "A Danish idiom.", "note"],
      read: ['"Wait," she said. A wrods here.', "A Danish idiom.", "note"],
      running: ['"Wait," she said. A wrods here.', "A Danish idiom.", "note"],
    },
  },
  "A `[` in a comment or raw text doesn't hide a Gap": {
    text: "One. // a [ comment\nMore `[`.\n\nTwo.",
    blank: {
      passages: ['paragraph "One. // a [ comment\\nMore `[`." → 1', 'paragraph "Two."'],
      words: "[a] ^One ^More ^Two",
      sentences: ["One.", "More `[`.", "Two."],
    },
    line: {
      passages: ['paragraph "One. // a [ comment" → 1', 'paragraph "More `[`."', 'paragraph gap "Two."'],
      words: "[a] ^One ^More [b] ^Two",
      sentences: ["One.", "More `[`.", "Two."],
    },
  },
  "A blank line inside a Story element's or Footnote's text is no Gap": {
    text: "#epigraph[\nOne.\n\nTwo.\n]\n\nThree.",
    line: {
      passages: ['paragraph "#epigraph[" → 1', 'paragraph "One." → 2', 'paragraph "Two." → 3', 'paragraph "]" → 4', 'paragraph "Three."'],
      words: "[a] ^One ^Two [b] ^Three",
      sentences: ["One.", "Two.", "Three."],
    },
  },
  "A blank line inside a Footnote's text is no Gap either": {
    text: "One.#footnote[A.\n\nB.] Two.\n\nThree.",
    line: {
      // Cut by its Paragraph ends, the Footnote's brackets are read as code, as a Story element's are.
      passages: ['paragraph "One.#footnote[A." → 1', 'paragraph "B.] Two."', 'paragraph gap "Three."'],
      words: "[a] ^One [b] ^A ^B [c] ^Two [d] ^Three",
      sentences: ["One.", "A.", "B.] Two.", "Three."],
    },
  },
  "A blank line is a Gap only between two lines of prose": {
    text: "\n\n= Rain\n\nIt fell.\n\n#scene-break()\n\nIt rose.\n\n- a list\n\nVerse,\\\n\nProse.\n\n// a comment\n\n*Bold*, she said.\n\n[sic] it was.\n\n= Snow\n\n",
    line: {
      passages: [
        'heading "= Rain" → 1', 'paragraph "It fell." → 2', 'paragraph "#scene-break()" → 3', 'paragraph "It rose." → 4',
        'paragraph "- a list" → 5', 'paragraph "Verse,\\\\" → 6', 'paragraph "Prose." → 7', 'paragraph "// a comment" → 8',
        'paragraph "*Bold*, she said."', 'paragraph gap "[sic] it was." → 10', 'heading "= Snow"',
      ],
      words: "[a] ^Rain [b] ^It fell [c] ^It rose ^a list ^Verse ^Prose ^Bold she said [d] ^sic it was [e] ^Snow",
      sentences: ["It fell.", "It rose.", "a list", "Verse,", "Prose.", "Bold*, she said.", "[sic] it was."],
    },
  },
  "A capital is expected where a sentence or quoted speech starts, but not after a title or an initial": {
    text: 'She said, "Wait here." Then Mr. Kvothe and J. R. Tolkien left. “Hi,” Anna said.',
    both: {
      passages: ['paragraph "She said, \\"Wait here.\\" Then Mr. Kvothe and J. R. Tolkien left. “Hi,” Anna said."'],
      words: "[a] ^She said ^Wait here ^Then Mr Kvothe and J R Tolkien left ^Hi Anna said",
      sentences: ['She said, "Wait here."', "Then Mr. Kvothe and J. R. Tolkien left.", "“Hi,” Anna said."],
    },
  },
  "A sentence ends at . ! ? or … when the next one starts, never inside a word or a number": {
    text: "She left. He stayed! Why? Then… Nothing. It was late…and cold. The U.S.A. is big. It cost 3.50 kroner.",
    both: {
      passages: ['paragraph "She left. He stayed! Why? Then… Nothing. It was late…and cold. The U.S.A. is big. It cost 3.50 kroner."'],
      // A capital is expected after any end mark, a separate question from where a sentence ends.
      words: "[a] ^She left ^He stayed ^Why ^Then ^Nothing ^It was late ^and cold ^The U S A is big ^It cost 3 ^50 kroner",
      sentences: ["She left.", "He stayed!", "Why?", "Then…", "Nothing.", "It was late…and cold.", "The U.S.A. is big.", "It cost 3.50 kroner."],
    },
  },
  "Quoted speech keeps with what's said about it": {
    text: '“Go!” she said. “Now.” He went. "Stay," she said. "Stop." Then',
    both: {
      passages: ['paragraph "“Go!” she said. “Now.” He went. \\"Stay,\\" she said. \\"Stop.\\" Then"'],
      words: "[a] ^Go ^she said ^Now ^He went ^Stay she said ^Stop ^Then",
      sentences: ["“Go!” she said.", "“Now.”", "He went.", '"Stay," she said.', '"Stop."', "Then"],
    },
  },
  "A capital is expected after a colon, a semicolon, an opening bracket or a dash": {
    text: "He paused---Then: Yes; So (Maybe [Sic] it was) -- Fine.",
    both: {
      passages: ['paragraph "He paused---Then: Yes; So (Maybe [Sic] it was) -- Fine."'],
      words: "[a] ^He paused ^Then ^Yes ^So ^Maybe ^Sic it was ^Fine",
      sentences: ["He paused---Then: Yes; So (Maybe [Sic] it was) -- Fine."],
    },
  },
  "A Word has its apostrophes inside it, straightened; hyphens split it; digits are in it": {
    text: "She didn’t see the half-elf's 'quoted' 3rd *brave* un#emph[beliv]able face.",
    both: {
      passages: ['paragraph "She didn’t see the half-elf\'s \'quoted\' 3rd *brave* un#emph[beliv]able face."'],
      words: "[a] ^She didn't see the half elf's ^quoted 3rd brave unbelivable face",
      sentences: ["She didn’t see the half-elf's 'quoted' 3rd *brave* un#emph[beliv]able face."],
    },
  },
  "Characters are counted as they read: an escape as what it stands for, an emoji as one, never a line break": {
    text: "5 \\* 3 Smørrebrød 🙂\nnext",
    blank: {
      passages: ['paragraph "5 \\\\* 3 Smørrebrød 🙂\\nnext"'],
      words: "[a] ^5 3 Smørrebrød next",
      sentences: ["5 \\* 3 Smørrebrød 🙂\nnext"],
      // "5 * 3 Smørrebrød 🙂" (18) and "next" (4)
      counts: { words: 4, sentences: 1, characters: 22, charactersNoSpaces: 18, footnoteWords: 0 },
    },
  },
  "A vowel sign doesn't split a Word; a quote or a dash on its own is none": {
    text: "किताब ’ ' —",
    both: { passages: ["paragraph \"किताब ’ ' —\""], words: "[a] ^किताब", sentences: ["किताब ’ ' —"] },
  },
  "An Inclusion has no Words, and is an edge": {
    text: "One ￼ two.",
    both: { passages: ['paragraph "One ￼ two."'], words: "[a] ^One [b] ^two", sentences: ["One ￼ two."] },
  },
};

describe("a Work's text as it reads", () => {
  for (const [name, row] of Object.entries(TABLE)) {
    it(name, () => {
      const blank = row.blank ?? row.both;
      const line = row.line ?? row.both;
      const as = (paragraphs: Paragraphs, expected: Expected) => {
        const { counts, read, running, ...rest } = written(row.text, paragraphs);
        const got = { ...rest, ...(expected.counts && { counts }), ...(expected.read && { read }), ...(expected.running && { running }) };
        expect(got, paragraphs).toEqual(expected);
      };
      if (blank) as("blank", blank);
      if (line) as("line", line);
    });
  }
});

describe("malformed Typst", () => {
  it("is read as the parser reads it, and never throws", () => {
    const texts = [
      "#footnote[never closed", "A#footnote[", "*unclosed _emph", "#epigraph(", "#epigraph(from: \"x)[a]", "$x + y",
      "```never closed", "/* never closed\n\nstill", "]]][[[", "= ", "=", "\\", "a\\", "#", "#(", "#{", "<", "@", "￼",
      "\n\n\n", "", "  ", "#footnote[a #footnote[b] c", "#letter[a\n\n]b]", "\"", "“", "Mr.", "J.",
    ];
    for (const text of texts) {
      for (const paragraphs of ["blank", "line"] as const) {
        expect(() => {
          const prose = readProse(text, paragraphs);
          for (const p of prose.passages()) {
            p.read().text;
            p.read("running").text;
            p.words();
            p.sentences();
          }
          prose.counts();
          prose.counts(1, 3);
          prose.sentences(0, 3);
          prose.words(0, 3);
          prose.wordAt(1);
        }, `${paragraphs}: ${JSON.stringify(text)}`).not.toThrow();
      }
    }
  });
});

describe("a Word", () => {
  it("keeps its place in the source, markup inside it included, and in its passage as it reads", () => {
    const text = "It was un#emph[beliv]able, *relly*.\n\nA note#footnote[mispeled].";
    const prose = readProse(text, "blank");
    const w = prose.words().find((x) => x.text === "unbelivable")!;
    expect(text.slice(w.from, w.to)).toBe("un#emph[beliv]able");
    expect(w.passage.read().text.slice(w.at, w.end)).toBe("unbelivable");
    const note = prose.words().find((x) => x.text === "mispeled")!;
    expect(note.passage.kind).toBe("note");
    expect(text.slice(note.from, note.to)).toBe("mispeled");
    expect(note.passage.read().text.slice(note.at, note.end)).toBe("mispeled");
  });

  it("is found by any place in it, in a Footnote too, and nowhere else", () => {
    const text = "A wrod#footnote[a mispeled note]s here.";
    const prose = readProse(text, "blank");
    expect(prose.wordAt(text.indexOf("rod"))?.text).toBe("wrod");
    expect(prose.wordAt(text.indexOf("speled"))?.text).toBe("mispeled");
    expect(prose.wordAt(text.indexOf("s here"))?.text).toBe("s");
    expect(prose.wordAt(text.indexOf("#footnote"))).toBeNull();
    expect(prose.wordAt(1)).toBeNull(); // a space
  });
});

describe("a range of the source", () => {
  const text = "One two.#footnote[Three four.]\n\nFive $x$ six.";
  const prose = readProse(text, "blank");

  it("has the passages overlapping it, in reading order", () => {
    const keys = (from: number, to: number) => prose.passages(from, to).map((p) => p.key);
    expect(keys(text.indexOf("Three"), text.indexOf("Three") + 1)).toEqual(["One two.#footnote[Three four.]", "Three four."]);
    expect(keys(text.indexOf("Five"), text.length)).toEqual(["Five $x$ six."]);
    expect(keys(0, text.length)).toHaveLength(3);
  });

  it("has the Words starting in it, even where its edges fall inside markup or a Footnote", () => {
    const words = (from: number, to: number) => prose.words(from, to).map((w) => w.text);
    expect(words(text.indexOf("wo."), text.indexOf("four"))).toEqual(["Three"]);
    expect(words(text.indexOf("#footnote"), text.length)).toEqual(["Three", "four", "Five", "six"]);
    expect(words(text.indexOf("$"), text.indexOf("$") + 2)).toEqual([]);
  });

  it("counts what starts in it, even where its edges fall inside markup or a Footnote", () => {
    // From inside `#footnote[`: "Three four." (its sentence too) and "Five  six.", as they read in place.
    expect(prose.counts(text.indexOf("#footnote") + 3, text.length)).toEqual({ words: 4, sentences: 2, characters: 21, charactersNoSpaces: 18, footnoteWords: 2 });
    // From inside `$x$`: " six.", and no sentence starts there.
    expect(prose.counts(text.indexOf("$") + 1, text.length)).toEqual({ words: 1, sentences: 0, characters: 5, charactersNoSpaces: 4, footnoteWords: 0 });
    // Ending inside a Footnote: "wo." and "Three ".
    expect(prose.counts(text.indexOf("wo."), text.indexOf("four"))).toEqual({ words: 1, sentences: 1, characters: 9, charactersNoSpaces: 8, footnoteWords: 1 });
    expect(prose.sentences(text.indexOf("wo."), text.indexOf("four")).map((s) => text.slice(s.from, s.to))).toEqual(["Three four."]);
  });

  it("adds up with the rest: cut anywhere, the two sides count the whole", () => {
    const all = prose.counts();
    expect(all).toEqual({ words: 6, sentences: 3, characters: 29, charactersNoSpaces: 25, footnoteWords: 2 });
    for (let at = 0; at <= text.length; at++) {
      const [a, b] = [prose.counts(0, at), prose.counts(at, text.length)];
      for (const key of Object.keys(all) as (keyof typeof all)[]) expect(a[key] + b[key], `${key} cut at ${at}`).toBe(all[key]);
    }
  });
});

describe("a sentence", () => {
  it("holds its Words, in its passage; a heading's Words are in none", () => {
    const text = "= Rain\nIt fell. She ran.#footnote[Fast.]";
    const prose = readProse(text, "blank");
    const [title, ...rest] = prose.words();
    expect(title.sentence).toBeNull();
    expect(prose.passages()[0].sentences()).toEqual([]);
    for (const w of rest) {
      expect(w.sentence?.words).toContain(w);
      expect(w.sentence?.passage).toBe(w.passage);
      expect(w.passage.read().text.slice(w.sentence!.at, w.sentence!.end)).toContain(w.text);
    }
    expect(prose.passages()[1].sentences().map((s) => s.words.map((w) => w.text))).toEqual([["It", "fell"], ["She", "ran"]]);
    expect(prose.passages()[2].sentences().map((s) => text.slice(s.from, s.to))).toEqual(["Fast."]);
  });
});

describe("text as it reads", () => {
  const text = '"Hi." she said, *very* softly.';
  const read = readProse(text, "blank").passages()[0].read();

  it("maps a stretch of it back to the source, markup inside included", () => {
    const at = read.text.indexOf("very");
    expect(read.source(at, at + 4)).toEqual({ from: text.indexOf("very"), to: text.indexOf("very") + 4 });
    // Across the markup's edges, the markup goes with it.
    expect(read.source(at - 1, at + 5)).toEqual({ from: text.indexOf(" *very* "), to: text.indexOf(" *very* ") + 8 });
    // An insertion point: before the character there, or after the last one.
    expect(read.source(at, at)).toEqual({ from: text.indexOf("very"), to: text.indexOf("very") });
    expect(read.source(read.text.length, read.text.length)).toEqual({ from: text.length, to: text.length });
  });

  it("makes a Suggestion: the edits to the source, and a label of the text around them as it reads", () => {
    const at = read.text.indexOf(".");
    expect(read.suggestion([{ at, to: at + 1, insert: "," }])).toEqual({
      label: '"Hi," she said, very…',
      edits: [{ from: text.indexOf("."), to: text.indexOf(".") + 1, insert: "," }],
    });
    const v = read.text.indexOf("very");
    expect(read.suggestion([{ at: v, to: v + 4, insert: "", shows: "∅" }]).label).toBe('"Hi." she said, ∅ softly.');
  });

  it("throws RangeError for places outside it", () => {
    const n = read.text.length;
    expect(() => read.source(-1, 2)).toThrow(RangeError);
    expect(() => read.source(0, n + 1)).toThrow(RangeError);
    expect(() => read.source(3, 2)).toThrow(RangeError);
    expect(() => read.suggestion([{ at: n, to: n + 2, insert: "x" }])).toThrow(RangeError);
  });
});

/**
 * Each passage's running read on one line, as Harper is sent it, with Paragraphs ending at a blank
 * line: `·` for a stand-in space (where something not read sat between two words).
 */
const ON_ONE_LINE: Record<string, { text: string; lines: string[] }> = {
  "Line endings and tabs are spaces; markup is seen through": {
    text: "She saw *a* apple\nand\ta pear.",
    lines: ["She saw a apple and a pear."],
  },
  "Something not read between two words is a stand-in space": {
    text: "one#v(1em)two",
    lines: ["one·two"],
  },
  "Something not read beside a space or a mark leaves nothing, and never two spaces": {
    text: "and a pear/* note */.\nThen `code` left $x$ $y$ now.",
    lines: ["and a pear. Then left now."],
  },
  "A run of things not read is one stand-in space": {
    text: "one$x$`y`#v(1em)two",
    lines: ["one·two"],
  },
  "A Footnote's text is a line of its own; the sentence around it reads as if it weren't there": {
    text: "He ran.#footnote[Truly fast.] Then left.",
    lines: ["He ran. Then left.", "Truly fast."],
  },
  "Headings and Story elements, their text too, aren't sent": {
    text: "= Title\n\n#epigraph[Quoted.] She ran.\n\nabc#letter[def]ghi",
    lines: ["", " She ran.", "abc·ghi"],
  },
};

describe("a passage on one line, as Harper is sent it", () => {
  for (const [name, row] of Object.entries(ON_ONE_LINE)) {
    it(name, () => {
      const passages = readProse(row.text, "blank").passages();
      const lines = passages.map((p) => p.read("running").line());
      expect(lines.map((l) => [...l.text].map((c, i) => (l.toRead[i] < 0 ? "·" : c)).join(""))).toEqual(row.lines);
      // Each character maps back to the one it stands for in the text as it reads (a space for any blank), a stand-in space to -1.
      passages.forEach((p, n) => {
        const { text } = p.read("running");
        const l = lines[n];
        expect(l.toRead).toHaveLength(l.text.length);
        for (let i = 0; i < l.text.length; i++) {
          const at = l.toRead[i];
          if (at < 0) expect(l.text[i]).toBe(" ");
          else expect(l.text[i]).toBe(/\s/.test(text[at]) ? " " : text[at]);
        }
      });
    });
  }

  it("is the same object each time it's asked for", () => {
    const read = readProse("one#v(1em)two", "blank").passages()[0].read("running");
    expect(read.line()).toBe(read.line());
  });
});
