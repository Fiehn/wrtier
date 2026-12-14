// The backend is the only way the interface reaches the Rust side:
// - its table names exactly the commands the app registers (lib.rs), so a command renamed,
//   added or removed on one side fails here, not only in the running app;
// - nothing but the Tauri adapter (./tauri.ts) imports Tauri's JavaScript library (or a Tauri
//   plugin's), or reaches for Tauri's internals on the window. The adapter's own test
//   (./tauri.test.ts) is the one other file allowed: it imitates the library with `vi.mock`, and
//   no other test may.

import { describe, expect, it } from "vitest";
import lib from "../../src-tauri/src/lib.rs?raw";
import { commands } from "./table";

/** Every TypeScript and JavaScript file of the app's own: the interface, its tests, the WebKit tests and the configs. */
const sources = import.meta.glob(["/src/**/*.{ts,js}", "/e2e/**/*.ts", "/*.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

/** The files allowed to touch Tauri itself: the adapter, and its own test. */
const ADAPTER = ["/src/backend/tauri.ts", "/src/backend/tauri.test.ts"];

/** A module of Tauri's (its library, or a plugin's), as imported, re-exported, imported later or mocked. */
const TAURI_IMPORT = /(?:\bfrom|\bimport|\bimport\s*\(|\bmock\s*\(|\brequire\s*\()\s*["']@tauri-apps\/[^"']+["']/;
/** Tauri's internals on the window: its IPC's, its event plugin's, or its global API. */
const TAURI_INTERNALS = /\b__TAURI(?:_\w*)?__/;

/** The files in `files` (path → source) that touch Tauri outside the adapter. */
function touchingTauri(files: Record<string, string>): string[] {
  return Object.entries(files)
    .filter(([path, text]) => !ADAPTER.includes(path) && (TAURI_IMPORT.test(text) || TAURI_INTERNALS.test(text)))
    .map(([path]) => path);
}

/** The commands lib.rs registers with `generate_handler!`. */
function registered(): string[] {
  const list = lib.match(/generate_handler!\[([\s\S]*?)\]/);
  if (!list) throw new Error("lib.rs has no generate_handler!");
  return list[1].split(",").map((name) => name.replace(/\/\/.*$/gm, "").trim()).filter(Boolean);
}

describe("the backend's table", () => {
  it("names every command lib.rs registers, and only those", () => {
    const rust = registered();
    const table = Object.keys(commands);
    expect(rust.length).toBeGreaterThan(100);
    expect(table.filter((name) => !rust.includes(name)), "in the table, not registered in lib.rs").toEqual([]);
    expect(rust.filter((name) => !(name in commands)), "registered in lib.rs, not in the table").toEqual([]);
  });
});

describe("Tauri", () => {
  it("is touched by nothing but the Tauri adapter", () => {
    expect(Object.keys(sources)).toContain("/src/backend/tauri.ts");
    expect(Object.keys(sources).length).toBeGreaterThan(50);
    expect(touchingTauri(sources)).toEqual([]);
  });

  it("is found wherever a module imports, mocks or reaches into it", () => {
    // Built from parts, so that this file doesn't touch Tauri itself.
    const tauri = "@tauri-apps/";
    const api = tauri + "api";
    const internals = "__TAURI_" + "INTERNALS__";
    const sample = {
      "/src/backend/tauri.ts": `import { invoke } from "${api}/core";`,
      "/src/backend/tauri.test.ts": `vi.mock("${api}/core", () => ({ invoke }));`,
      "/src/imports.ts": `import { invoke } from "${api}/core";`,
      "/src/types.ts": `import type { Event } from '${api}/event';`,
      "/src/whole.ts": `import * as tauri from "${api}";`,
      "/src/reexports.ts": `export { listen } from "${api}/event";`,
      "/src/later.ts": `const { getCurrentWindow } = await import("${api}/window");`,
      "/src/mocks.test.ts": `vi.mock("${api}/event", () => ({ listen }));`,
      "/src/internals.ts": `(window as any).${internals}.invoke("edit", {});`,
      "/src/mentions.ts": `// Only the adapter imports \`${api}\`; this module calls \`backend\`.\nimport { backend } from "./backend";`,
      "/src/plugin.ts": `import { open } from "${tauri}plugin-dialog";`,
    };
    expect(touchingTauri(sample)).toEqual([
      "/src/imports.ts",
      "/src/types.ts",
      "/src/whole.ts",
      "/src/reexports.ts",
      "/src/later.ts",
      "/src/mocks.test.ts",
      "/src/internals.ts",
      "/src/plugin.ts",
    ]);
  });
});
