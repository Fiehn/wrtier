// The specification of where Paragraphs end and where Gaps are, shared by every implementation of
// the rule, Rust and TypeScript: the cases in tests/fixtures/paragraphs.txt (its preamble describes
// the format). This reads them for the TypeScript tests, with the same format checks as the Rust
// reader (src/paragraphs/cases.rs). Only tests import it.

import file from "../../tests/fixtures/paragraphs.txt?raw";
import type { Paragraphs } from "./paragraphs";

/** Written right before a line ending that ends a Paragraph. */
export const END = "¶";
/** Written right before a line ending that is the first of a Gap's blank lines (and ends a Paragraph). */
export const GAP = "§";

/** One Paragraph setting's text of a case. */
export type Section = {
  paragraphs: Paragraphs;
  /** The text, with `END` or `GAP` right before each line ending that ends a Paragraph. */
  annotated: string;
  /** The text itself, without its markers. */
  text: string;
};

/** One case: what it shows, and its annotated text for one or both Paragraph settings. */
export type Case = { title: string; sections: Section[] };

/** Every case in the file. Throws, naming the case, if one is malformed. */
export function cases(): Case[] {
  try {
    return readCases(file);
  } catch (e) {
    throw new Error(`tests/fixtures/paragraphs.txt: ${(e as Error).message}`);
  }
}

/**
 * The cases in `file`, each checked to be well-formed: markers only right before the first line
 * ending of a run, and both sections the same text once they're taken out.
 */
export function readCases(file: string): Case[] {
  const lines = file.split("\n");
  const isHeader = (line: string) => line.startsWith("=== ");
  let at = lines.findIndex(isHeader);
  if (at === -1) throw new Error("no cases");
  const out: Case[] = [];
  while (at < lines.length) {
    const title = lines[at].slice("=== ".length).trim();
    const name = `=== ${title}`;
    const next = lines.findIndex((line, i) => i > at && isHeader(line));
    const end = next === -1 ? lines.length : next;
    const body = lines.slice(at + 1, end);
    // One blank line ends a case: the line ending before it and its own are separators.
    if (body.length === 0 || body[body.length - 1] !== "") {
      throw new Error(`${name}: a case ends with a blank line before the next case or the end of the file`);
    }
    let rest = body.slice(0, -1);
    if (rest.length === 0) throw new Error(`${name}: a case has a \`--- line\` or \`--- blank\` section`);
    const sections: Section[] = [];
    while (rest.length > 0) {
      const [first, ...after] = rest;
      const paragraphs = first === "--- line" ? "line" : first === "--- blank" ? "blank" : null;
      if (!paragraphs) throw new Error(`${name}: ${JSON.stringify(first)} is not \`--- line\` or \`--- blank\``);
      if (sections.some((s) => s.paragraphs === paragraphs)) throw new Error(`${name}: \`${first}\` twice`);
      const stop = after.findIndex((line) => line.startsWith("--- "));
      const annotated = after.slice(0, stop === -1 ? after.length : stop).join("\n");
      sections.push({ paragraphs, annotated, text: annotated.replace(/[¶§]/g, "") });
      rest = stop === -1 ? [] : after.slice(stop);
    }
    const why = malformed(sections);
    if (why) throw new Error(`${name}: ${why}`);
    out.push({ title, sections });
    at = end;
  }
  return out;
}

/** Why the sections of a case are malformed, if they are: a marker not right before the first line ending of a run, or texts that differ. */
function malformed(sections: Section[]): string | null {
  for (const { paragraphs, annotated } of sections) {
    for (const m of annotated.matchAll(/[¶§]/g)) {
      const before = annotated.slice(0, m.index);
      const line = JSON.stringify(before.slice(before.lastIndexOf("\n") + 1));
      if (annotated[m.index + 1] !== "\n") return `--- ${paragraphs}: ${m[0]} is not right before a line ending, after ${line}`;
      if (before.replace(/[ \t]+$/, "").endsWith("\n")) return `--- ${paragraphs}: ${m[0]} is not on the first line ending of its run, after ${line}`;
    }
  }
  if (sections.length === 2 && sections[0].text !== sections[1].text) {
    return `the sections are not the same text without their markers:\n${JSON.stringify(sections[0].text)}\n${JSON.stringify(sections[1].text)}`;
  }
  return null;
}

/** `text` with each of `marks` written right before the place it's at (a line ending, as a rule). */
export function annotate(text: string, marks: Iterable<readonly [number, string]>): string {
  let out = "";
  let from = 0;
  for (const [at, mark] of [...marks].sort((a, b) => a[0] - b[0])) {
    out += text.slice(from, at) + mark;
    from = at;
  }
  return out + text.slice(from);
}
