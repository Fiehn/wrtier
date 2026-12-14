// How the page starts in e2e mode: the WebKit tests' seeds fill the in-memory Vault before its
// first answer, and the modules still calling Tauri's `invoke` reach the same Vault (the shim).

import { describe, expect, it } from "vitest";
import { boot, type E2eWindow } from "./memory/boot";
import type { Vault } from "./memory";

type Internals = { invoke(cmd: string, args?: unknown): Promise<unknown> };
const internals = (page: E2eWindow) => page.__TAURI_INTERNALS__ as Internals;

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
    expect(await internals(page).invoke("work_text", { id: "Rain" })).toMatchObject({ text: "= One\nThe end.\n" });
  });

  it("hands Tauri's `invoke` to the in-memory backend: one log, one Vault", async () => {
    const page: E2eWindow = { __backendSeeds: [queued((vault) => { vault.texts.Rain = "Rain."; })] };
    const memory = boot(page);
    await internals(page).invoke("edit", { id: "Rain", ops: [{ op: "type", from: 5, to: 5, text: " Snow." }] });
    expect(memory.vault.texts.Rain).toBe("Rain. Snow.");
    expect(memory.calls("edit")).toEqual([{ id: "Rain", ops: [{ op: "type", from: 5, to: 5, text: " Snow." }] }]);
  });

  it("rejects a command no handler answers, naming it, and lists it", async () => {
    const page: E2eWindow = {};
    const memory = boot(page);
    await expect(internals(page).invoke("trash_work", { id: "Rain" })).rejects.toThrow("trash_work");
    await expect(internals(page).invoke("plugin:window|start_dragging")).rejects.toThrow("plugin:window|start_dragging");
    expect(memory.unimplemented).toEqual(["trash_work", "plugin:window|start_dragging"]);
  });

  it("hands what the in-memory backend emits to Tauri's `listen`, until it stops", async () => {
    const page: E2eWindow = {};
    const memory = boot(page);
    const tauri = page.__TAURI_INTERNALS__ as Internals & { transformCallback(fn: (event: unknown) => void): number };
    const seen: unknown[] = [];
    const handler = tauri.transformCallback((event) => seen.push(event));
    const eventId = await tauri.invoke("plugin:event|listen", { event: "work-status", target: { kind: "Any" }, handler });
    memory.vault.texts.Rain = "Rain.";
    const status = { id: "Rain", state: await memory.invoke("edit", { id: "Rain", ops: [] }) };
    memory.emit("work-status", status);
    memory.emit("library-changed");
    (page.__TAURI_EVENT_PLUGIN_INTERNALS__ as { unregisterListener(event: string, id: unknown): void }).unregisterListener("work-status", eventId);
    await tauri.invoke("plugin:event|unlisten", { event: "work-status", eventId });
    memory.emit("work-status", status);
    expect(seen).toEqual([{ event: "work-status", id: eventId, payload: status }]);
    expect(memory.unimplemented).toEqual([]);
  });

  it("leaves the window to the backend: Tauri's own window calls are unimplemented", async () => {
    const page: E2eWindow = {};
    const memory = boot(page);
    await expect(internals(page).invoke("plugin:window|is_decorated")).rejects.toThrow("plugin:window|is_decorated");
    expect(memory.unimplemented).toEqual(["plugin:window|is_decorated"]);
    memory.unimplemented = [];
  });
});
