// Vitest's setup (vite.config.ts): every test starts with a fresh in-memory Vault behind the
// backend, and fails if it asked for a command the in-memory backend has no handler for.

import { afterEach, beforeEach, expect } from "vitest";
import { useBackend } from "./index";
import { freshMemory, memory } from "./memory";

beforeEach(() => {
  useBackend(freshMemory());
});

afterEach(() => {
  expect(memory.unimplemented, "commands the in-memory backend has no handler for").toEqual([]);
});
