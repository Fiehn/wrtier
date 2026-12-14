import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
// @ts-expect-error type error without @types/node package
import process from "node:process";
const host = process.env.TAURI_DEV_HOST;

/** The in-memory backend (src/backend/memory.ts) and anything of its own beside it. */
const MEMORY = /\/src\/backend\/memory(\.ts$|\/)/;

/** Fails a build whose bundle holds any of the in-memory backend: the app's own builds never do. */
const noMemoryBackend = (): Plugin => ({
  name: "no-memory-backend",
  apply: "build",
  generateBundle(_, bundle) {
    for (const chunk of Object.values(bundle)) {
      const memory = chunk.type === "chunk" ? chunk.moduleIds.find((id) => MEMORY.test(id.replace(/\\/g, "/"))) : undefined;
      if (memory) this.error(`${chunk.fileName} holds the in-memory backend (${memory}): only the tests may use it.`);
    }
  },
});

/** The in-memory backend's start in e2e mode: before the app's own code, so that Tauri's stand-in
 *  internals are there for whatever reaches for them first. */
const E2E_START = "/src/backend/memory/e2e.ts";

/** In e2e mode, the page starts the in-memory backend before the app. */
const e2eStart = (): Plugin => ({
  name: "e2e-start",
  transformIndexHtml: () => [{ tag: "script", attrs: { type: "module", src: E2E_START }, injectTo: "head-prepend" }],
});

/** What answers the backend's commands (src/backend/index.ts), by Vite's mode: Tauri in the app,
 *  the in-memory Vault in the unit tests ("test") and Playwright's WebKit tests ("e2e"). */
const ADAPTERS: Record<string, string> = { test: "/src/backend/memory.ts", e2e: E2E_START };

// https://vite.dev/config/
export default defineConfig(({ mode }) => ({
  resolve: {
    alias: {
      "backend-adapter": ADAPTERS[mode] ?? "/src/backend/tauri.ts",
    },
  },
  plugins: mode === "test" ? [] : mode === "e2e" ? [e2eStart()] : [noMemoryBackend()],
  test: {
    setupFiles: ["src/backend/setup.ts"],
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
