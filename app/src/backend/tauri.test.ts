// The Tauri adapter, with Tauri's own library imitated (the only test that does).

import { beforeEach, describe, expect, it, vi } from "vitest";

const { invoke } = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { backend, useBackend } from "./index";
import { tauri } from "./tauri";
import type { PreambleView } from "../bindings/PreambleView";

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

  it("rejects with Rust's message, unchanged", async () => {
    invoke.mockRejectedValue("The language is a two- or three-letter code");
    await expect(backend.set_preamble({ id: "Rain", preamble: view.preamble })).rejects.toBe("The language is a two- or three-letter code");
  });
});
