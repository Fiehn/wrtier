// The Tauri adapter, with Tauri's own library imitated (the only test that does).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Envelope = { event: string; id: number; payload: unknown };
const { invoke, listen, getCurrentWindow, current } = vi.hoisted(() => {
  const current = { toggleMaximize: vi.fn(), isDecorated: vi.fn(), onResized: vi.fn() };
  return {
    invoke: vi.fn(),
    // Tauri's `listen`: resolves with how to stop, once Rust has the subscription.
    listen: vi.fn((_event: string, _handler: (event: Envelope) => void) => Promise.resolve(() => {})),
    getCurrentWindow: vi.fn(() => current),
    current,
  };
});
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen }));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow }));

import { backend, useBackend } from "./index";
import { tauri } from "./tauri";
import { events } from "./table";
import type { PreambleView } from "../bindings/PreambleView";

/** What Tauri's `listen` was given at start-up, before any test. */
const subscribed = listen.mock.calls.map(([event, handler]) => ({ event, handler }));

/** Rust sending `event` with `payload`, as Tauri hands it to the page. */
function send(event: string, payload: unknown) {
  for (const s of subscribed.filter((s) => s.event === event)) s.handler({ event, id: 7, payload });
}

const view: PreambleView = {
  preamble: { looks: ["Paperback"], styles: [], elements: [], title: "Rain", author: "", language: "en", paragraphs: "line", raw: "" },
  rawOther: null,
};

describe("the Tauri adapter", () => {
  beforeEach(() => {
    invoke.mockReset();
    useBackend(tauri);
  });

  it("sends a command by its Rust name, with its arguments, and answers with Rust's answer", async () => {
    invoke.mockResolvedValue(view);
    expect(await backend.get_preamble({ id: "Rain" })).toEqual(view);
    expect(invoke).toHaveBeenCalledWith("get_preamble", { id: "Rain" });
  });

  it("sends an Image's picture as the request's raw bytes, with the Work and the file's name in its headers", async () => {
    invoke.mockResolvedValue({ hash: "h", name: "Café map.png", kind: "PNG", size: 3, clash: null, otherName: "Café map 2.png", same: false });
    const bytes = new Uint8Array([137, 80, 78]);
    await backend.keep_image_bytes({ work: "Short stories/Rain", name: "Café map.png", bytes });
    // URI-encoded, as a header can only carry ASCII (lib.rs decodes them).
    expect(invoke).toHaveBeenCalledWith("keep_image_bytes", bytes, { headers: { work: "Short%20stories%2FRain", name: "Caf%C3%A9%20map.png" } });
  });

  it("rejects with Rust's message, unchanged", async () => {
    invoke.mockRejectedValue("The language is a two- or three-letter code");
    await expect(backend.set_preamble({ id: "Rain", preamble: view.preamble })).rejects.toBe("The language is a two- or three-letter code");
  });
});

describe("the Tauri adapter's events", () => {
  beforeEach(() => useBackend(tauri));

  it("subscribes to every event in the table once, at start-up", () => {
    expect(subscribed.map((s) => s.event).sort()).toEqual(Object.keys(events).sort());
  });

  it("gives each handler what the event carries, not Tauri's envelope, until it stops", () => {
    const seen: unknown[] = [];
    const stop = backend.on("update-progress", (progress) => seen.push(progress));
    send("update-progress", { done: 1, total: 4 });
    stop();
    send("update-progress", { done: 4, total: 4 });
    expect(seen).toEqual([{ done: 1, total: 4 }]);
  });

  it("never misses an event sent while a command started after `on` runs", async () => {
    invoke.mockImplementation(async () => {
      send("update-progress", { done: 0, total: 2 }); // at once, before Rust answers
      send("update-progress", { done: 2, total: 2 });
      return { kind: "restarting" };
    });
    const seen: unknown[] = [];
    backend.on("update-progress", ({ done }) => seen.push(done));
    await backend.install_update({ version: "0.2.0" });
    expect(seen).toEqual([0, 2]);
  });
});

describe("the Tauri adapter's window", () => {
  beforeEach(() => useBackend(tauri));
  afterEach(() => {
    delete (globalThis as { WrtierAndroid?: unknown }).WrtierAndroid;
  });

  it("is Tauri's current window", async () => {
    current.isDecorated.mockResolvedValue(false);
    expect(await backend.window.isDecorated()).toBe(false);
    await backend.window.toggleMaximize();
    expect(current.toggleMaximize).toHaveBeenCalledOnce();
  });

  it("rejects every call on Android, which has no window", async () => {
    (globalThis as { WrtierAndroid?: unknown }).WrtierAndroid = {};
    await expect(backend.window.isDecorated()).rejects.toBe("There's no window here.");
    await expect(backend.window.onResized(() => {})).rejects.toBe("There's no window here.");
    expect(current.onResized).not.toHaveBeenCalled();
  });
});
