// How the page starts in e2e mode: the WebKit tests' seeds fill the in-memory Vault before its
// first answer, and the page holds the backend for their `onBackend`.

import { describe, expect, it } from "vitest";
import { boot, type E2eWindow } from "./memory/boot";
import type { Vault } from "./memory";

/** A seed as `seed` (e2e/backend.ts) queues it: the function's source, and its argument. */
const queued = <A>(fn: (vault: Vault, arg: A) => void, arg?: A) => ({ fn: fn.toString(), arg });

describe("the page in e2e mode", () => {
  it("runs the seeds on the Vault, in order, before the first answer", async () => {
    const page: E2eWindow = {
      __backendSeeds: [
        queued((vault) => { vault.texts.Rain = "= One\n"; }),
        queued((vault, title: string) => { vault.texts.Rain += title; }, "The end.\n"),
      ],
    };
    const memory = boot(page);
    expect(page.__backend).toBe(memory);
    expect(await memory.invoke("work_text", { id: "Rain" })).toMatchObject({ text: "= One\nThe end.\n" });
  });
});
