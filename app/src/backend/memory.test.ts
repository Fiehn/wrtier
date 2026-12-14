// The in-memory Vault the tests run the interface against, driven through the backend itself.

import { describe, expect, it } from "vitest";
import { backend, useBackend } from "./index";
import { createMemory, memory } from "./memory";
import type { Preamble } from "../bindings/Preamble";

const rain: Preamble = { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "line", raw: "" };

describe("the in-memory backend", () => {
  it("answers from its Vault", async () => {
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
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    await backend.get_preamble({ id: "Rain" });
    memory.reset();
    expect(memory.log).toEqual([]);
    expect(memory.vault).toEqual({ preambles: {} });
    memory.reset((vault) => { vault.preambles.Snow = { preamble: rain, rawOther: null }; });
    expect(Object.keys(memory.vault.preambles)).toEqual(["Snow"]);
  });
});
