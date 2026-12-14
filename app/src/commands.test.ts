// The commands the interface sends (by name, or through the backend's table) must all be ones
// the app registers (lib.rs): a command renamed or removed on one side fails here, not only in
// the running app. The in-memory backend answers only table commands (its handlers are typed by
// the table), so it's covered too.

import { describe, expect, it } from "vitest";
import lib from "../src-tauri/src/lib.rs?raw";
import { commands } from "./backend/table";

const sources = import.meta.glob(["./*.ts", "!./*.test.ts"], { query: "?raw", import: "default", eager: true });

/** The commands lib.rs registers with `generate_handler!`. */
function registered(): Set<string> {
  const list = lib.match(/generate_handler!\[([\s\S]*?)\]/);
  if (!list) throw new Error("lib.rs has no generate_handler!");
  return new Set(list[1].split(",").map((name) => name.replace(/\/\/.*$/gm, "").trim()).filter(Boolean));
}

/** The commands the interface's own code invokes by name. */
function invoked(): Map<string, string> {
  const found = new Map<string, string>();
  for (const [file, text] of Object.entries(sources)) {
    for (const match of text.matchAll(/invoke(?:<[^(]*?>)?\(\s*"([a-z_]+)"/g)) found.set(match[1], file);
  }
  return found;
}

describe("commands", () => {
  it("are found", () => {
    expect(registered().size).toBeGreaterThan(100);
    // Every module has moved onto the backend: none invokes a command by name any more.
    expect(invoked().size).toBe(0);
    expect(Object.keys(commands).length).toBeGreaterThan(100);
  });

  it("the interface sends are all registered", () => {
    const known = registered();
    const unknown = [...invoked()].filter(([name]) => !known.has(name)).map(([name, file]) => `${name} (${file})`);
    expect(unknown).toEqual([]);
  });

  it("the backend's table names are all registered", () => {
    const known = registered();
    expect(Object.keys(commands).filter((name) => !known.has(name))).toEqual([]);
  });
});
