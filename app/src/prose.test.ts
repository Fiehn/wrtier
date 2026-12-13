// The rules for a Work's text as it reads, tested once, at the module's interface: Typst text and
// a Paragraph setting in; passages, Gaps, Words and where a capital is expected out.

import { describe, expect, it } from "vitest";
import { readProse, type Prose } from "./prose";
import type { Paragraphs } from "./paragraphs";

/**
 * A Prose as the table writes it. Each passage: its kind, `gap` if a Gap comes before it, its
 * source text, and `→ n` for the passage that is its `next`. The Words, in reading order: `^` where
 * a capital is expected, and `[a]`, `[b]`… where a stretch starts or goes on (Words with the same
 * letter are in one stretch).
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
  };
}

type Expected = { passages: string[]; words: string };
/** A row: the text, and what it reads as with Paragraphs ending at a blank line and at every line ending (`both`: the same). */
type Row = { text: string; blank?: Expected; line?: Expected; both?: Expected };

const TABLE: Record<string, Row> = {
  "Paragraphs end at a blank line, or at every line ending": {
    text: "One line\nand more.\n\n\n  Two.",
    blank: {
      passages: ['paragraph "One line\\nand more." → 1', 'paragraph "Two."'],
      words: "[a] ^One line and more ^Two",
    },
    line: {
      passages: ['paragraph "One line" → 1', 'paragraph "and more."', 'paragraph gap "Two."'],
      words: "[a] ^One line ^and more [b] ^Two",
    },
  },
  "A line ended with `\\` goes on in the same Paragraph": {
    text: "Roses are red,\\\nviolets blue.\nProse.",
    blank: { passages: ['paragraph "Roses are red,\\\\\\nviolets blue.\\nProse."'], words: "[a] ^Roses are red violets blue ^Prose" },
    line: { passages: ['paragraph "Roses are red,\\\\\\nviolets blue." → 1', 'paragraph "Prose."'], words: "[a] ^Roses are red violets blue ^Prose" },
  },
  "A heading is a passage of its own, whichever way Paragraphs end": {
    text: "= Chapter Won\nIt fell.\n\nMore.\n\n= Two",
    blank: {
      passages: ['heading "= Chapter Won" → 1', 'paragraph "It fell." → 2', 'paragraph "More." → 3', 'heading "= Two"'],
      words: "[a] ^Chapter Won [b] ^It fell ^More [c] ^Two",
    },
    line: {
      passages: ['heading "= Chapter Won" → 1', 'paragraph "It fell."', 'paragraph gap "More." → 3', 'heading "= Two"'],
      words: "[a] ^Chapter Won [b] ^It fell [c] ^More [d] ^Two",
    },
  },
  "Maths, raw text, labels, links and comments have no Words, and are no edge": {
    text: "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment\nhere.",
    blank: {
      passages: ['paragraph "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment\\nhere."'],
      words: "[a] ^The sum is at see and here",
    },
    line: {
      passages: ['paragraph "The sum $x + y$ is `raw code` at <lab> see https://example.com and @ref // a comment" → 1', 'paragraph "here."'],
      words: "[a] ^The sum is at see and ^here",
    },
  },
  "A Story element's text is read, without its code, with or without arguments; its edges are edges": {
    text: "Before #scene-break() after.\n\n#epigraph(from: \"Anan\")[Teh rain fell.]\n\nabc#letter[def]ghi",
    both: {
      passages: ['paragraph "Before #scene-break() after." → 1', 'paragraph "#epigraph(from: \\"Anan\\")[Teh rain fell.]" → 2', 'paragraph "abc#letter[def]ghi"'],
      words: "[a] ^Before [b] ^after [c] ^Teh rain fell [d] ^abc [e] ^def [f] ^ghi",
    },
  },
  "A Footnote's text is a passage of its own, after its Paragraph's, nested ones too": {
    text: "One#footnote[two #footnote[three]] four.\n\nFive.",
    blank: {
      passages: ['paragraph "One#footnote[two #footnote[three]] four." → 3', 'note "two #footnote[three]"', 'note "three"', 'paragraph "Five."'],
      words: "[a] ^One [b] four [c] ^two [d] ^three [b] ^Five",
    },
    line: {
      passages: ['paragraph "One#footnote[two #footnote[three]] four."', 'note "two #footnote[three]"', 'note "three"', 'paragraph gap "Five."'],
      words: "[a] ^One [b] four [c] ^two [d] ^three [e] ^Five",
    },
  },
  "The sentence around a Footnote reads as if it weren't there, but no Word runs across it": {
    text: '"Wait,"#footnote[A Danish idiom.] she said. A wrod#footnote[note]s here.',
    both: {
      passages: ['paragraph "\\"Wait,\\"#footnote[A Danish idiom.] she said. A wrod#footnote[note]s here."', 'note "A Danish idiom."', 'note "note"'],
      words: "[a] ^Wait [b] she said ^A wrod [c] s here [d] ^A Danish idiom [e] ^note",
    },
  },
  "A `[` in a comment or raw text doesn't hide a Gap": {
    text: "One. // a [ comment\nMore `[`.\n\nTwo.",
    blank: { passages: ['paragraph "One. // a [ comment\\nMore `[`." → 1', 'paragraph "Two."'], words: "[a] ^One ^More ^Two" },
    line: { passages: ['paragraph "One. // a [ comment" → 1', 'paragraph "More `[`."', 'paragraph gap "Two."'], words: "[a] ^One ^More [b] ^Two" },
  },
  "A blank line inside a Story element's or Footnote's text is no Gap": {
    text: "#epigraph[\nOne.\n\nTwo.\n]\n\nThree.",
    line: {
      passages: ['paragraph "#epigraph[" → 1', 'paragraph "One." → 2', 'paragraph "Two." → 3', 'paragraph "]" → 4', 'paragraph "Three."'],
      words: "[a] ^One ^Two [b] ^Three",
    },
  },
  "A capital is expected where a sentence or quoted speech starts, but not after a title or an initial": {
    text: 'She said, "Wait here." Then Mr. Kvothe and J. R. Tolkien left. “Hi,” Anna said.',
    both: {
      passages: ['paragraph "She said, \\"Wait here.\\" Then Mr. Kvothe and J. R. Tolkien left. “Hi,” Anna said."'],
      words: "[a] ^She said ^Wait here ^Then Mr Kvothe and J R Tolkien left ^Hi Anna said",
    },
  },
  "A capital is expected after a colon, a semicolon, an opening bracket or a dash": {
    text: "He paused---Then: Yes; So (Maybe [Sic] it was) -- Fine.",
    both: {
      passages: ['paragraph "He paused---Then: Yes; So (Maybe [Sic] it was) -- Fine."'],
      words: "[a] ^He paused ^Then ^Yes ^So ^Maybe ^Sic it was ^Fine",
    },
  },
  "A Word has its apostrophes inside it, straightened; hyphens split it; digits are in it": {
    text: "She didn’t see the half-elf's 'quoted' 3rd *brave* un#emph[beliv]able face.",
    both: {
      passages: ['paragraph "She didn’t see the half-elf\'s \'quoted\' 3rd *brave* un#emph[beliv]able face."'],
      words: "[a] ^She didn't see the half elf's ^quoted 3rd brave unbelivable face",
    },
  },
  "An Inclusion has no Words, and is an edge": {
    text: "One ￼ two.",
    both: { passages: ['paragraph "One ￼ two."'], words: "[a] ^One [b] ^two" },
  },
};

describe("a Work's text as it reads", () => {
  for (const [name, row] of Object.entries(TABLE)) {
    it(name, () => {
      const blank = row.blank ?? row.both;
      const line = row.line ?? row.both;
      if (blank) expect(written(row.text, "blank"), "blank").toEqual(blank);
      if (line) expect(written(row.text, "line"), "line").toEqual(line);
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
            p.words();
          }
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
