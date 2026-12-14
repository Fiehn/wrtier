// The backend's own promises: a method per command, standing alone, in the order called.

import { describe, expect, expectTypeOf, it } from "vitest";
import { backend, type Methods } from "./index";
import { memory } from "./memory";
import type { Cmd } from "./table";
import type { Preamble } from "../bindings/Preamble";

const rain: Preamble = { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "line", raw: "" };

describe("the backend", () => {
  it("has methods that work on their own", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    const preambleOf = backend.get_preamble;
    expect((await preambleOf({ id: "Rain" })).preamble.title).toBe("Rain");
  });

  it("hands the commands on in the order they were called", async () => {
    memory.vault.texts.Rain = "";
    memory.vault.preambles.Rain = { preamble: rain, rawOther: null };
    await Promise.all([
      backend.set_preamble({ id: "Rain", preamble: rain }),
      backend.get_preamble({ id: "Rain" }),
      backend.set_preamble({ id: "Rain", preamble: { ...rain, title: "Snow" } }),
    ]);
    expect(memory.log.map((entry) => entry.cmd)).toEqual(["set_preamble", "get_preamble", "set_preamble"]);
  });

  it("calls a command that takes nothing with nothing", () => {
    expectTypeOf<Methods<{ ping: Cmd<void, string>; echo: Cmd<{ text: string }, string> }>>().toEqualTypeOf<{
      ping: () => Promise<string>;
      echo: (args: { text: string }) => Promise<string>;
    }>();
  });
});
