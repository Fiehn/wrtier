// The in-memory Vault the tests run the interface against, driven through the backend itself.

import { describe, expect, it } from "vitest";
import { backend, useBackend } from "./index";
import { createMemory, memory } from "./memory";
import type { Preamble } from "../bindings/Preamble";

const rain: Preamble = { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "line", raw: "" };

describe("the in-memory backend", () => {
  it("answers from its Vault", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    expect(await backend.get_preamble({ id: "Rain" })).toEqual({ preamble: rain, rawOther: null });
    expect(await backend.set_preamble({ id: "Rain", preamble: { ...rain, author: "Ann" } })).toBeNull();
    expect((await backend.get_preamble({ id: "Rain" })).preamble.author).toBe("Ann");
  });

  it("rejects with a message, as Rust does, for a Work that isn't there", async () => {
    await expect(backend.get_preamble({ id: "Snow" })).rejects.toBe('not a Work in this Vault: "Snow"');
  });

  it("rejects a command it has no handler for, naming it, and records it", async () => {
    const bare = createMemory({});
    useBackend(bare);
    const failed = backend.get_preamble({ id: "Rain" });
    await expect(failed).rejects.toThrow(Error);
    await expect(failed).rejects.toThrow("get_preamble");
    expect(bare.unimplemented).toEqual(["get_preamble"]);
  });

  it("logs every call, with deep copies of what was sent", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    const sent = { id: "Rain", preamble: { ...rain, looks: ["Paperback"] } };
    await backend.set_preamble(sent);
    sent.preamble.looks.push("Manuscript");
    expect(memory.log).toEqual([{ cmd: "set_preamble", args: { id: "Rain", preamble: rain } }]);
    const calls = memory.calls("set_preamble");
    expect(calls).toEqual([{ id: "Rain", preamble: rain }]);
    calls[0].preamble.looks.push("Manuscript");
    expect(memory.calls("set_preamble")[0].preamble.looks).toEqual(["Paperback"]);
    expect(memory.calls("get_preamble")).toEqual([]);
  });

  it("answers with copies, so changing an answer changes nothing in the Vault", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    (await backend.get_preamble({ id: "Rain" })).preamble.looks.push("Manuscript");
    expect(memory.vault.preambles.Rain.preamble.looks).toEqual(["Paperback"]);
  });

  it("takes a test's own handler for a command, typed by the table", async () => {
    memory.handle("get_preamble", ({ id }) => ({ preamble: { ...rain, title: id }, rawOther: "old" }));
    expect(await backend.get_preamble({ id: "Snow" })).toEqual({ preamble: { ...rain, title: "Snow" }, rawOther: "old" });
    memory.handle("set_preamble", () => Promise.reject("The language is a two- or three-letter code"));
    await expect(backend.set_preamble({ id: "Snow", preamble: rain })).rejects.toBe("The language is a two- or three-letter code");
    // @ts-expect-error get_preamble answers a PreambleView
    memory.handle("get_preamble", () => 42);
    // @ts-expect-error get_preamble takes an `id`
    memory.handle("get_preamble", ({ work }: { work: string }) => ({ preamble: { ...rain, title: work }, rawOther: null }));
  });

  it("starts again empty on reset, then seeded", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    await backend.get_preamble({ id: "Rain" });
    memory.reset();
    expect(memory.log).toEqual([]);
    expect(memory.vault.texts).toEqual({});
    expect(memory.vault.preambles).toEqual({});
    await expect(backend.get_preamble({ id: "Rain" })).rejects.toBe('not a Work in this Vault: "Rain"');
    memory.reset((vault) => { vault.texts.Snow = "= Snow\n"; });
    expect(Object.keys(memory.vault.texts)).toEqual(["Snow"]);
    expect((await backend.get_preamble({ id: "Snow" })).preamble.title).toBe("Snow");
  });

  it("keeps a Work's text up to date from the editor's ops", async () => {
    memory.vault.texts.Rain = "The rain had stopped.";
    const state = await backend.edit({ id: "Rain", ops: [{ op: "type", from: 8, to: 8, text: " never" }, { op: "delete", from: 0, to: 4 }] });
    expect(memory.vault.texts.Rain).toBe("rain never had stopped.");
    expect(state.len).toBe("rain never had stopped.".length);
    expect(memory.calls("edit")[0].ops.map((op) => op.op)).toEqual(["type", "delete"]);
  });

  it("drops an Inclusion whose character an op deletes, as Rust does, and keeps the others", async () => {
    memory.vault.texts.Rain = "Wet.";
    memory.vault.texts.Sun = "Dry.";
    memory.vault.texts.Book = "A\n￼\nB\n￼";
    memory.vault.included.Book = [{ work: "Rain", chapter: null }, { work: "Sun", chapter: null }];
    await backend.edit({ id: "Book", ops: [{ op: "delete", from: 1, to: 3 }] });
    const shown = await backend.get_inclusions({ id: "Book", held: [] });
    expect(shown.map((v) => [v.at, v.kind === "shown" ? v.text : null])).toEqual([[4, "Dry."]]);
  });

  it("sends an event to every handler listening, with what it carries, and none to a handler that stopped", () => {
    const seen: string[] = [];
    const stop = backend.on("update-progress", ({ done, total }) => seen.push(`a ${done}/${total}`));
    backend.on("update-progress", ({ done }) => seen.push(`b ${done}`));
    memory.emit("update-progress", { done: 1, total: 4 });
    stop();
    memory.emit("update-progress", { done: 4, total: 4 });
    expect(seen).toEqual(["a 1/4", "b 1", "b 4"]);
  });

  it("sends an event carrying nothing with nothing, only to its own handlers", () => {
    let themes = 0;
    backend.on("themes-changed", () => themes++);
    memory.emit("themes-changed");
    memory.emit("library-changed");
    expect(themes).toBe(1);
    // @ts-expect-error update-progress carries how far the download has got
    memory.emit("update-progress");
  });

  it("sends each handler its own copy of what an event carries", async () => {
    memory.vault.texts.Rain = "Rain.";
    const status = { id: "Rain", state: await backend.edit({ id: "Rain", ops: [] }) };
    const got: unknown[] = [];
    backend.on("work-status", (payload) => got.push(payload));
    memory.emit("work-status", status);
    expect(got[0]).toEqual(status);
    expect(got[0]).not.toBe(status);
  });
});

describe("the in-memory window", () => {
  it("has the system's frame, unmaximized, until a test says otherwise", async () => {
    expect(await backend.window.isDecorated()).toBe(true);
    expect(await backend.window.isMaximized()).toBe(false);
    memory.vault.window!.decorated = false;
    expect(await backend.window.isDecorated()).toBe(false);
  });

  it("maximizes and restores, telling those listening for a resize", async () => {
    let resized = 0;
    const stop = await backend.window.onResized(() => resized++);
    await backend.window.toggleMaximize();
    expect(await backend.window.isMaximized()).toBe(true);
    await backend.window.toggleMaximize();
    expect(await backend.window.isMaximized()).toBe(false);
    stop();
    await backend.window.toggleMaximize();
    expect(resized).toBe(2);
  });

  it("keeps its title, and what was done to it", async () => {
    await backend.window.setTitle("Rain – Writing – wrtier");
    await backend.window.minimize();
    await backend.window.startDragging();
    await backend.window.startDragging();
    await backend.window.close();
    expect(memory.vault.window).toMatchObject({ title: "Rain – Writing – wrtier", minimized: true, drags: 2, closed: true });
  });

  it("rejects every call where there's no window (Android)", async () => {
    memory.vault.window = null;
    await expect(backend.window.isDecorated()).rejects.toBe("There's no window here.");
    await expect(backend.window.setTitle("Rain")).rejects.toBe("There's no window here.");
    await expect(backend.window.onResized(() => {})).rejects.toBe("There's no window here.");
  });
});
