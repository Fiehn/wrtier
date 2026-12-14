// Where a Work's Paragraphs end and where its Gaps are (ADR 0024), the TypeScript side of
// paragraphs.rs: Paragraphs end at every line ending, or, as in Typst itself, only at a blank
// line, as the Work's Preamble says. Either way a Paragraph ends wherever Typst's syntax starts a
// new block, at every depth of markup (a Story element's and a Footnote's text too): at a
// paragraph break, at the end of a heading line, and at each list, numbered-list and term item;
// at every line ending, also at each line ending in markup that doesn't come right after Typst's
// line break (`\`). Line endings in code, strings, comments, raw text and maths end nothing. A Gap
// is a blank line between two lines of prose at the top level of the text (not inside brackets,
// emphasis or a list item), and exists only at every line ending.
//
// The rule's cases, shared with Rust, are tests/fixtures/paragraphs.txt. Also here: how text is
// written under each setting (converting text between them, the line ending a new Paragraph is
// written with). The passages a Work's text reads as are prose.ts's; the editor's part is
// paragraphview.ts.

import type { Paragraphs } from "./bindings/Paragraphs";

/** Where a Work's Paragraphs end, as its Preamble keeps it (preamble.rs `Paragraphs`). */
export type { Paragraphs };

/** Does a line ending right after `text` (a line, or the text up to the line ending) go on in the same Paragraph? Only after Typst's line break. */
export const continues = (text: string) => /(^|[^\\])\\[ \t]*$/.test(text);

/** At every line ending: does the line ending at `at` in `source` end a Paragraph? It does unless its line goes on. (Looks only at its line.) */
export function endsParagraph(source: string, at: number): boolean {
  // As `continues`, looking back from the line ending without copying the line.
  let i = at - 1;
  while (i >= 0 && (source[i] === " " || source[i] === "\t")) i--;
  return !(source[i] === "\\" && source[i - 1] !== "\\");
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

// ---- Where Typst's syntax puts the line endings ----

/** A run of whitespace in markup holding a line ending (`text.slice(from, to)`), as Typst's parser places it. */
type Run = {
  from: number;
  to: number;
  /** Its first and last line endings, and how many it has. */
  first: number;
  last: number;
  newlines: number;
  /** Right after Typst's line break (`\`). */
  afterBreak: boolean;
  /**
   * In the text's own markup: not inside a content block (a Story element's or a Footnote's text)
   * or a list item. (Emphasis and a heading end at a blank line, so no Gap is ever inside one.)
   */
  top: boolean;
  /** A heading or a list, numbered-list or term item ends right before it or starts right after it. */
  block: boolean;
};

const ID_START = /[\p{ID_Start}_]/u;
const ID_CONTINUE = /[\p{ID_Continue}_-]/u;
/** Keywords that start a statement, which runs to the end of its line. */
const STATEMENTS = new Set(["let", "set", "show", "import", "include", "if", "for", "while", "context", "return", "break", "continue"]);
/** What an automatic link may hold, besides brackets. */
const LINK = /[0-9a-zA-Z!#$%&*+,\-./:;=?@_~']/;
/**
 * Where something other than plain text (or spaces between it) may start in markup, so a run of it
 * is skipped whole. A line ending is one.
 */
const MARKUP = /[\n\r/\\`#$[\]@]|https?:\/\//g;

/** Is a heading, list, numbered-list or term marker at `i` in `s`, if a line starts there? */
function markerAt(s: string, i: number): "heading" | "item" | null {
  let j = i;
  let kind: "heading" | "item";
  if (s[i] === "=") {
    while (s[j] === "=") j++;
    kind = "heading";
  } else if (s[i] === "-" || s[i] === "+" || s[i] === "/") {
    j = i + 1;
    kind = "item";
  } else if (/\d/.test(s[i] ?? "")) {
    while (/\d/.test(s[j] ?? "")) j++;
    if (s[j] !== ".") return null;
    j++;
    kind = "item";
  } else return null;
  // As Typst's lexer: followed by whitespace, the end, or a comment.
  const after = s[j];
  return after === undefined || /\s/.test(after) || (after === "/" && (s[j + 1] === "/" || s[j + 1] === "*")) ? kind : null;
}

/** Past the identifier at `i` in `s`, if there is one; else `i`. */
function identEnd(s: string, i: number): number {
  if (!ID_START.test(s[i] ?? "")) return i;
  let j = i + 1;
  while (j < s.length && ID_CONTINUE.test(s[j])) j++;
  return j;
}

/** Past `ticks` backticks in a row in `s` from `from`, if there are; else -1. */
function rawEnd(s: string, from: number, ticks: number): number {
  let found = 0;
  for (let j = from; j < s.length; j++) {
    if (s[j] !== "`") found = 0;
    else if (++found === ticks) return j + 1;
  }
  return -1;
}

/** Past the block comment at `i` in `s` (its `/*`), if it ends there; else -1. */
function blockCommentEnd(s: string, i: number): number {
  let depth = 1;
  let j = i + 2;
  while (j < s.length) {
    if (s[j] === "*" && s[j + 1] === "/") { j += 2; if (--depth === 0) return j; }
    else if (s[j] === "/" && s[j + 1] === "*") { j += 2; depth++; }
    else j++;
  }
  return -1;
}

/** Past the automatic link at `i` in `s`, whose brackets pair up inside it. */
function linkEnd(s: string, i: number): number {
  const open: string[] = [];
  let j = i;
  for (; j < s.length; j++) {
    const c = s[j];
    if (c === "[" || c === "(") open.push(c === "[" ? "]" : ")");
    else if (c === "]" || c === ")") {
      if (open.pop() !== c) break;
    } else if (!LINK.test(c)) break;
  }
  return j;
}

/**
 * Reads `text` as Typst's parser does, as far as where its line endings are: markup (at any
 * depth) or code, strings, comments, raw text and maths; and in markup, what's on each side of a
 * run of whitespace holding one. Malformed text is read as the parser reads it: an unclosed
 * comment, raw text, string or equation runs to the end.
 */
class Scanner {
  readonly runs: Run[] = [];
  /** Each heading line: from its `=`s to where it ends. */
  readonly headings: { from: number; to: number }[] = [];
  private readonly n: number;

  constructor(private readonly s: string) {
    this.n = s.length;
    this.markup(0, false);
  }

  /** The column of the place `at`: how many characters come before it on its line. */
  private column(at: number): number {
    return at - (this.s.lastIndexOf("\n", at - 1) + 1);
  }

  /** Past the comment at `i` (`//` or `/*`), if there is one; else `i`. */
  private comment(i: number): number {
    const s = this.s;
    if (s[i] !== "/") return i;
    if (s[i + 1] === "/") {
      const end = s.indexOf("\n", i);
      return end === -1 ? this.n : end;
    }
    if (s[i + 1] !== "*") return i;
    const end = blockCommentEnd(s, i);
    return end === -1 ? this.n : end;
  }

  /** Past the raw text at `i` (its first backtick). */
  private raw(i: number): number {
    const s = this.s;
    let k = 0;
    while (s[i + k] === "`") k++;
    if (k === 2) return i + 2;
    const end = rawEnd(s, i + k, k);
    return end === -1 ? this.n : end;
  }

  /** Past the string at `i` (its `"`). */
  private string(i: number): number {
    for (let j = i + 1; j < this.n; j++) {
      if (this.s[j] === "\\") j++;
      else if (this.s[j] === '"') return j + 1;
    }
    return this.n;
  }

  private ident(i: number): number {
    return identEnd(this.s, i);
  }

  /** Past a content block (`[`, at `i`): markup to its `]`. */
  private contentBlock(i: number): number {
    const end = this.markup(i + 1, true);
    return end < this.n ? end + 1 : end;
  }

  /** Past an equation's maths, from just after its opening `$`. */
  private math(i: number): number {
    const s = this.s;
    while (i < this.n) {
      const c = s[i];
      if (c === "$") return i + 1;
      if (c === "\\") i += 2;
      else if (c === '"') i = this.string(i);
      else if (c === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) i = this.comment(i);
      else if (c === "#") i = this.embedded(i + 1);
      else i++;
    }
    return this.n;
  }

  /**
   * Past code from `i`: to `closer` (and past it), or to a closing bracket that isn't its (not
   * past it); `closer` null: a statement, which also ends at a line ending or a `;`.
   */
  private code(i: number, closer: string | null): number {
    const s = this.s;
    while (i < this.n) {
      const c = s[i];
      if (c === closer) return i + 1;
      if (c === ")" || c === "}" || c === "]") return i;
      if (closer === null && (c === "\n" || c === ";")) return c === ";" ? i + 1 : i;
      if (c === '"') i = this.string(i);
      else if (c === "`") i = this.raw(i);
      else if (c === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) i = this.comment(i);
      else if (c === "(") i = this.code(i + 1, ")");
      else if (c === "{") i = this.code(i + 1, "}");
      else if (c === "[") i = this.contentBlock(i);
      else if (c === "$") i = this.math(i + 1);
      else i++;
    }
    return this.n;
  }

  /** Past the code expression embedded in markup or maths, from just after its `#`. */
  private embedded(i: number): number {
    const s = this.s;
    const c = s[i];
    let j: number;
    const name = this.ident(i);
    if (name > i) {
      if (STATEMENTS.has(s.slice(i, name))) return this.code(name, null);
      j = name;
    } else if (c === "(") j = this.code(i + 1, ")");
    else if (c === "{") j = this.code(i + 1, "}");
    else if (c === "[") j = this.contentBlock(i);
    else if (c === '"') j = this.string(i);
    else if (c === "$") j = this.math(i + 1);
    else if (c === "`") return this.raw(i);
    else if (c !== undefined && /\d/.test(c)) {
      j = i + 1;
      while (j < this.n && /[\p{L}\p{N}.%]/u.test(s[j])) j++;
    } else return i; // `#` on its own: markup again
    // Directly after it: arguments, content blocks, fields and methods.
    for (;;) {
      if (s[j] === "(") j = this.code(j + 1, ")");
      else if (s[j] === "[") j = this.contentBlock(j);
      else if (s[j] === "." && this.ident(j + 1) > j + 1) j = this.ident(j + 1);
      else break;
    }
    return s[j] === ";" ? j + 1 : j;
  }

  private marker(i: number): "heading" | "item" | null {
    return markerAt(this.s, i);
  }

  /**
   * Reads markup from `i`: the text's own (`inBlock` false), or a content block's, to its `]`.
   * Returns where it stops: at that `]`, or the end.
   */
  private markup(i: number, inBlock: boolean): number {
    const s = this.s;
    /** Plain brackets open in it, which are text. */
    let nesting = 0;
    /** The columns of the list, numbered-list and term items open in it, innermost last. */
    const items: number[] = [];
    /** Where the heading line it's in started, if it's in one. */
    let heading = -1;
    /** What came last: Typst's line break, a comment, or anything else. */
    let last: "break" | "comment" | "other" = "other";
    /** At the start of a line (or of the markup): a heading or an item can start here. */
    let atStart = true;
    const endHeading = (at: number) => {
      if (heading !== -1) this.headings.push({ from: heading, to: at });
      heading = -1;
    };
    while (i < this.n) {
      const c = s[i];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") {
        let j = i;
        let first = -1;
        let lastNewline = -1;
        let newlines = 0;
        for (; j < this.n && (s[j] === " " || s[j] === "\t" || s[j] === "\n" || s[j] === "\r"); j++) {
          if (s[j] !== "\n") continue;
          if (first === -1) first = j;
          lastNewline = j;
          newlines++;
        }
        if (newlines > 0) {
          // The spaces before it, if plain text was skipped up to its line ending.
          while (i > 0 && (s[i - 1] === " " || s[i - 1] === "\t")) i--;
          // A heading ends at its line's end; an item where the next line is no further in than its marker.
          let ended = heading !== -1;
          endHeading(i);
          let next = j;
          while (next < this.n && this.comment(next) > next) {
            next = this.comment(next);
            while (next < this.n && /\s/.test(s[next])) next++;
          }
          const column = this.column(next);
          while (items.length > 0 && column <= items[items.length - 1]) {
            items.pop();
            ended = true;
          }
          const starts = this.marker(j) !== null;
          this.runs.push({
            from: i, to: j, first, last: lastNewline, newlines,
            afterBreak: last === "break",
            top: !inBlock && items.length === 0,
            block: (ended && last !== "comment") || starts,
          });
          atStart = true;
        }
        i = j;
        continue;
      }
      if (c === "/" && (s[i + 1] === "/" || s[i + 1] === "*")) {
        i = this.comment(i);
        last = "comment";
        continue;
      }
      last = "other";
      if (atStart && heading === -1) {
        const marker = this.marker(i);
        if (marker === "heading") {
          heading = i;
          while (s[i] === "=") i++;
          atStart = false;
          continue;
        }
        if (marker === "item") {
          items.push(this.column(i));
          i += /\d/.test(c) ? s.indexOf(".", i) + 1 - i : 1;
          continue; // an item's text may start with an item of its own
        }
      }
      atStart = false;
      if (c === "\\") {
        const next = s[i + 1];
        if (next === undefined || /\s/.test(next)) {
          last = "break";
          i++;
        } else i += s.codePointAt(i + 1)! > 0xffff ? 3 : 2;
      } else if (c === "`") i = this.raw(i);
      else if (c === "#") i = this.embedded(i + 1);
      else if (c === "$") i = this.math(i + 1);
      else if (c === "[") {
        nesting++;
        i++;
      } else if (c === "]") {
        if (nesting > 0) nesting--;
        else if (inBlock) break;
        i++;
      } else if (c === "@" && ID_CONTINUE.test(s[i + 1] ?? "")) {
        i++;
        while (i < this.n && /[\p{L}\p{N}_\-:.]/u.test(s[i])) i++;
        if (s[i] === "[") i = this.contentBlock(i); // a reference's supplement
      } else if (c === "h" && (s.startsWith("ttp://", i + 1) || s.startsWith("ttps://", i + 1))) {
        i = linkEnd(s, i);
      } else {
        MARKUP.lastIndex = i + 1;
        i = MARKUP.exec(s)?.index ?? this.n;
      }
    }
    endHeading(i);
    return i;
  }
}

// ---- Line by line, for the editor ----
//
// The editor (paragraphview.ts) can't read the whole text on every keystroke, so it reads Typst's
// syntax as `Scanner` does, but one line at a time, carrying from each line to the next what the
// next one starts inside: code, a string, a block comment, raw text or maths, down to the markup
// they're in. Which content blocks (a Story element's or a Footnote's text) that markup is inside
// isn't carried: it comes from the brackets that count, kept apart, so opening one doesn't change
// what any later line starts inside. The two readings agree on every case in
// tests/fixtures/paragraphs.txt.

/** One thing a line can start inside, as the editor carries it from the line before. */
export type Frame =
  /** Markup, always the first: its open list, numbered-list and term items' columns, and whether a heading line is open in it. */
  | { readonly k: "markup"; readonly items: readonly number[]; readonly heading: boolean }
  /** Code, to its closing bracket; a statement's (`null`) to the line's end or a `;`. */
  | { readonly k: "code"; readonly closer: ")" | "}" | null }
  | { readonly k: "string" }
  | { readonly k: "raw"; readonly ticks: number }
  /** A block comment, nested `depth` deep; `atStart`: begun where a heading or an item could start. */
  | { readonly k: "comment"; readonly depth: number; readonly atStart: boolean }
  | { readonly k: "math" }
  /** Just after code embedded with `#`: its arguments, content blocks, fields or methods may follow. */
  | { readonly k: "after" };

/** What a line starts inside, innermost last. */
export type LineState = readonly Frame[];

/** What the text's first line starts inside. */
export const TEXT_START: LineState = [{ k: "markup", items: [], heading: false }];

/** A bracket that counts, in a line (`at` from its start): a `[` in markup (text), a content block's `[`, or a `]` in markup, which closes the last one open. */
export type LineBracket = OpenBracket | { readonly at: number; readonly k: "close" };

/** A `[` that counts: text, or a content block's, with what it's inside, to go back to at its `]`. */
export type OpenBracket = { readonly at: number; readonly k: "text" } | { readonly at: number; readonly k: "block"; readonly inside: LineState };

/** One line as `readLine` read it. */
export type LineRead = {
  /** What it starts inside, and what the next line does. */
  start: LineState;
  end: LineState;
  /** Its brackets that count, in order. */
  brackets: LineBracket[];
  /** How many brackets open before it its `]`s close (or try to, if none is open), and those they close, last opened first. */
  reach: number;
  closed: OpenBracket[];
  /** Is its line ending in markup (not in code, a string, a block comment, raw text or maths)? */
  markup: boolean;
  /** There: does it come right after Typst's line break (`\`), or after a comment? */
  afterBreak: boolean;
  afterComment: boolean;
  /** Does a heading line end there? And the columns of the list items open at it. */
  heading: boolean;
  items: readonly number[];
};

const MARKUP_START: Frame = TEXT_START[0];
const AFTER: Frame = { k: "after" };
const STRING: Frame = { k: "string" };
const MATH: Frame = { k: "math" };
const PAREN: Frame = { k: "code", closer: ")" };
const BRACE: Frame = { k: "code", closer: "}" };
const STATEMENT: Frame = { k: "code", closer: null };

/**
 * Where `line`'s content starts, past spaces, tabs and comments that end on it (`line.length` if
 * nothing else is on it): its column, which ends the list items no further in.
 */
export function contentStart(line: string): number {
  let i = 0;
  for (;;) {
    while (i < line.length && (line[i] === " " || line[i] === "\t" || line[i] === "\r")) i++;
    if (line.startsWith("//", i)) return line.length;
    if (!line.startsWith("/*", i)) return i;
    const end = blockCommentEnd(line, i);
    if (end === -1) return i;
    i = end;
  }
}

/** Does a heading, or a list, numbered-list or term item, start on `line`? */
export function startsBlock(line: string): boolean {
  let i = 0;
  while (i < line.length && (line[i] === " " || line[i] === "\t" || line[i] === "\r")) i++;
  return i < line.length && markerAt(line, i) !== null;
}

/** Is `line` blank, as Typst's syntax has it: only spaces and tabs? */
export const isBlankLine = (line: string) => /^[ \t\r]*$/.test(line);

const sameFrame = (a: Frame, b: Frame): boolean => {
  if (a === b) return true;
  switch (a.k) {
    case "markup":
      return b.k === "markup" && a.heading === b.heading && a.items.length === b.items.length && a.items.every((c, i) => c === b.items[i]);
    case "code": return b.k === "code" && a.closer === b.closer;
    case "raw": return b.k === "raw" && a.ticks === b.ticks;
    case "comment": return b.k === "comment" && a.depth === b.depth && a.atStart === b.atStart;
    default: return a.k === b.k;
  }
};

/** Do two lines start inside the same things? */
export const sameLineState = (a: LineState, b: LineState): boolean =>
  a === b || (a.length === b.length && a.every((f, i) => sameFrame(f, b[i])));

/** Are two brackets the same, as far as what they close and open goes (not where they are)? */
export const sameBracket = (a: LineBracket, b: LineBracket): boolean =>
  a.k === b.k && (a.k !== "block" || (b.k === "block" && sameLineState(a.inside, b.inside)));

/**
 * Reads one line of the text, `s`, as `Scanner` reads the text, starting inside `start`. `open`
 * holds the brackets open before it, the last opened last; it is left holding those open after it.
 */
export function readLine(s: string, start: LineState, open: OpenBracket[]): LineRead {
  const n = s.length;
  let stack: Frame[] = start.slice();
  const brackets: LineBracket[] = [];
  const closed: OpenBracket[] = [];
  let reach = 0;
  /** How many of the brackets open before the line are still open. */
  let before = open.length;
  // (Set by the readers below, so not narrowed to its first value.)
  let last = "other" as "break" | "comment" | "other";
  /** A heading or an item could start here. */
  let atStart = false;
  const markupFrame = () => stack[0] as Extract<Frame, { k: "markup" }>;

  const openBlock = (i: number) => {
    const b: OpenBracket = { at: i, k: "block", inside: stack.slice() };
    brackets.push(b);
    open.push(b);
    stack = [MARKUP_START];
    atStart = true;
    last = "other";
  };

  const close = (i: number) => {
    brackets.push({ at: i, k: "close" });
    const reachesBack = open.length === before;
    if (reachesBack) reach++;
    const b = open.pop();
    if (!b) return;
    if (reachesBack) {
      before--;
      closed.push(b);
    }
    if (b.k === "block") {
      stack = b.inside.slice();
      atStart = false;
      last = "other";
    }
  };

  const openRaw = (i: number): number => {
    let k = 0;
    while (s[i + k] === "`") k++;
    if (k === 2) return i + 2;
    const end = rawEnd(s, i + k, k);
    if (end !== -1) return end;
    stack.push({ k: "raw", ticks: k });
    return n;
  };

  /** Just after a `#`, in markup or maths. */
  const embedded = (i: number): number => {
    const c = s[i];
    const name = identEnd(s, i);
    if (name > i) {
      stack.push(STATEMENTS.has(s.slice(i, name)) ? STATEMENT : AFTER);
      return name;
    }
    switch (c) {
      case "(": stack.push(AFTER, PAREN); return i + 1;
      case "{": stack.push(AFTER, BRACE); return i + 1;
      case "[": stack.push(AFTER); openBlock(i); return i + 1;
      case '"': stack.push(AFTER, STRING); return i + 1;
      case "$": stack.push(AFTER, MATH); return i + 1;
      case "`": return openRaw(i);
    }
    if (c !== undefined && /\d/.test(c)) {
      let j = i + 1;
      while (j < n && /[\p{L}\p{N}.%]/u.test(s[j])) j++;
      stack.push(AFTER);
      return j;
    }
    return i; // `#` on its own: markup again
  };

  const markup = (i: number): number => {
    const c = s[i];
    if (c === " " || c === "\t" || c === "\r") return i + 1;
    if (c === "/" && s[i + 1] === "/") {
      last = "comment";
      return n;
    }
    if (c === "/" && s[i + 1] === "*") {
      stack.push({ k: "comment", depth: 1, atStart });
      return i + 2;
    }
    last = "other";
    const m = markupFrame();
    if (atStart && !m.heading) {
      const marker = markerAt(s, i);
      if (marker === "heading") {
        stack[0] = { ...m, heading: true };
        while (s[i] === "=") i++;
        atStart = false;
        return i;
      }
      if (marker === "item") {
        stack[0] = { ...m, items: [...m.items, i] };
        return /\d/.test(c) ? s.indexOf(".", i) + 1 : i + 1; // an item's text may start with an item of its own
      }
    }
    atStart = false;
    switch (c) {
      case "\\": {
        const next = s[i + 1];
        if (next !== undefined && !/\s/.test(next)) return i + (s.codePointAt(i + 1)! > 0xffff ? 3 : 2);
        last = "break";
        return i + 1;
      }
      case "`": return openRaw(i);
      case "#": return embedded(i + 1);
      case "$": stack.push(MATH); return i + 1;
      case "[": {
        const b: OpenBracket = { at: i, k: "text" };
        brackets.push(b);
        open.push(b);
        return i + 1;
      }
      case "]": close(i); return i + 1;
      case "@": {
        if (!ID_CONTINUE.test(s[i + 1] ?? "")) return i + 1;
        let j = i + 1;
        while (j < n && /[\p{L}\p{N}_\-:.]/u.test(s[j])) j++;
        if (s[j] !== "[") return j;
        openBlock(j); // a reference's supplement
        return j + 1;
      }
    }
    if (c === "h" && (s.startsWith("ttp://", i + 1) || s.startsWith("ttps://", i + 1))) return linkEnd(s, i);
    MARKUP.lastIndex = i + 1;
    return MARKUP.exec(s)?.index ?? n;
  };

  const code = (i: number, closer: ")" | "}" | null): number => {
    const c = s[i];
    if (c === closer) {
      stack.pop();
      return i + 1;
    }
    if (c === ")" || c === "}" || c === "]") {
      stack.pop(); // not its own: whatever it's inside reads it
      return i;
    }
    if (closer === null && c === ";") {
      stack.pop();
      return i + 1;
    }
    switch (c) {
      case '"': stack.push(STRING); return i + 1;
      case "`": return openRaw(i);
      case "(": stack.push(PAREN); return i + 1;
      case "{": stack.push(BRACE); return i + 1;
      case "[": openBlock(i); return i + 1;
      case "$": stack.push(MATH); return i + 1;
      case "/":
        if (s[i + 1] === "/") return n;
        if (s[i + 1] === "*") {
          stack.push({ k: "comment", depth: 1, atStart: false });
          return i + 2;
        }
    }
    return i + 1;
  };

  const math = (i: number): number => {
    const c = s[i];
    switch (c) {
      case "$": stack.pop(); return i + 1;
      case "\\": return i + 2;
      case '"': stack.push(STRING); return i + 1;
      case "#": return embedded(i + 1);
      case "/":
        if (s[i + 1] === "/") return n;
        if (s[i + 1] === "*") {
          stack.push({ k: "comment", depth: 1, atStart: false });
          return i + 2;
        }
    }
    return i + 1;
  };

  const after = (i: number): number => {
    const c = s[i];
    if (c === "(") {
      stack.push(PAREN);
      return i + 1;
    }
    if (c === "[") {
      openBlock(i);
      return i + 1;
    }
    if (c === "." && identEnd(s, i + 1) > i + 1) return identEnd(s, i + 1);
    stack.pop();
    return c === ";" ? i + 1 : i;
  };

  const comment = (i: number, f: Extract<Frame, { k: "comment" }>): number => {
    let depth = f.depth;
    let j = i;
    while (j < n) {
      if (s[j] === "*" && s[j + 1] === "/") {
        j += 2;
        if (--depth > 0) continue;
        stack.pop();
        if (stack.length === 1) {
          atStart = f.atStart;
          last = "comment";
        }
        return j;
      }
      if (s[j] === "/" && s[j + 1] === "*") {
        j += 2;
        depth++;
      } else j++;
    }
    stack[stack.length - 1] = { ...f, depth };
    return n;
  };

  const string = (i: number): number => {
    for (let j = i; j < n; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === '"') {
        stack.pop();
        return j + 1;
      }
    }
    return n;
  };

  if (stack.length === 1) {
    // In markup: Typst ends the list items this line's content is no further in than.
    atStart = true;
    const column = contentStart(s);
    const m = markupFrame();
    let k = m.items.length;
    if (column < n) while (k > 0 && column <= m.items[k - 1]) k--;
    if (k < m.items.length) stack[0] = { ...m, items: m.items.slice(0, k) };
  }

  let i = 0;
  while (i < n) {
    const f = stack[stack.length - 1];
    switch (f.k) {
      case "markup": i = markup(i); break;
      case "code": i = code(i, f.closer); break;
      case "string": i = string(i); break;
      case "raw": {
        const end = rawEnd(s, i, f.ticks);
        if (end !== -1) stack.pop();
        i = end === -1 ? n : end;
        break;
      }
      case "comment": i = comment(i, f); break;
      case "math": i = math(i); break;
      case "after": i = after(i); break;
    }
  }

  // The line ending ends a statement, and whatever might have followed embedded code.
  for (let f = stack[stack.length - 1]; f.k === "after" || (f.k === "code" && f.closer === null); f = stack[stack.length - 1]) stack.pop();
  const inMarkup = stack.length === 1;
  const m = markupFrame();
  return {
    start,
    end: inMarkup && m.heading ? [{ ...m, heading: false }] : stack,
    brackets,
    reach,
    closed,
    markup: inMarkup,
    afterBreak: inMarkup && last === "break",
    afterComment: inMarkup && last === "comment",
    heading: inMarkup && m.heading,
    items: m.items,
  };
}

// ---- Where Paragraphs end ----

/** A line ending that ends a Paragraph (`at`), and whether it is the first of a Gap's blank lines. */
export type ParagraphEnd = { at: number; gap: boolean };

/** Where `text`'s Paragraphs end, and its heading lines, as Typst's syntax has them. */
export type Blocks = {
  /** The first line ending of each run of them that ends a Paragraph, in order. */
  ends: ParagraphEnd[];
  /** Each heading line, from its `=`s to its end, in order. */
  headings: { from: number; to: number }[];
};

/** The line that ends where `at` is. */
const lineBefore = (text: string, at: number) => text.slice(text.lastIndexOf("\n", at - 1) + 1, at);

/** The line that starts where `at` is. */
function lineAfter(text: string, at: number): string {
  const end = text.indexOf("\n", at);
  return text.slice(at, end === -1 ? text.length : end);
}

/** Does `run` end a Paragraph, with Paragraphs ending at every line ending (`atLine`) or only at a blank line? */
const ends = (run: Run, atLine: boolean) => run.newlines > 1 || run.block || (atLine && !run.afterBreak);

/** Where `text`'s Paragraphs end and where its Gaps are, its Paragraphs ending as `paragraphs` says. */
export function blocksOf(text: string, paragraphs: Paragraphs): Blocks {
  const atLine = paragraphs === "line";
  const scanned = new Scanner(text);
  const out: ParagraphEnd[] = [];
  for (const run of scanned.runs) {
    if (!ends(run, atLine)) continue;
    const gap = atLine && run.top && !run.afterBreak && run.newlines > 1
      && isProse(lineBefore(text, run.from)) && isProse(lineAfter(text, run.to));
    out.push({ at: run.first, gap });
  }
  return { ends: out, headings: scanned.headings.sort((a, b) => a.from - b.from) };
}

// ---- Writing a Paragraph setting ----

/**
 * Text whose Paragraphs end one way (`fromLine`: at every line ending), written so they end the
 * other way (`toLine`), with the same Paragraphs: an Inclusion's text read in a Work whose
 * setting differs from the included Work's. Only line endings in markup change: a line ending
 * that ends a Paragraph only at every line ending gets a blank line; going the other way, a blank
 * line becomes one line ending (so it's no Gap) and a line ending that ends nothing a space. A
 * line that goes on (`\`) goes on either way.
 */
export function asParagraphs(text: string, fromLine: boolean, toLine: boolean): string {
  if (fromLine === toLine) return text;
  let out = "";
  let at = 0;
  for (const run of new Scanner(text).runs) {
    let written: string | null = null;
    if (fromLine) {
      if (ends(run, true) && !ends(run, false)) written = text.slice(run.from, run.first) + "\n" + text.slice(run.first, run.to);
    } else if (run.afterBreak) {
      // It goes on, or a blank line ends it: either way, as it is.
    } else if (run.newlines > 1) {
      written = text.slice(run.from, run.first + 1) + text.slice(run.last + 1, run.to);
    } else if (!ends(run, false)) {
      written = " ";
    }
    if (written === null) continue;
    out += text.slice(at, run.from) + written;
    at = run.to;
  }
  return out + text.slice(at);
}

/** The line ending that ends a Paragraph, as an edit should write it (a new speaker's Paragraph, say). */
export const paragraphBreak = (atLine: boolean) => (atLine ? "\n" : "\n\n");
